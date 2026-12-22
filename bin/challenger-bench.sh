#!/usr/bin/env bash
# challenger-bench.sh -- in-gpu-job challenger bench on ai-trainer-box (box2).
# Submitted ONLY through the gpu-jobs queue by bin/model-scan vramladder; never run
# on home-lab-1 (model downloads happen only inside gpu-jobs on the GPU boxes).
#
#   gpujob submit ... --cmd ".../bin/challenger-bench.sh -- <model_id> <quant> <hf_repo> <gate_tps> <size_gb>"
#
# The planner (bin/model-scan) validates every string against strict regexes before
# submitting; this script re-checks them (trust boundary) before anything reaches
# hf download or llama-server. Downloads the quant's GGUF files by exact match
# (never a label substring glob), benches on :8093 (plain http, bench only -- never
# laneproxy), writes exactly one verdict (promote|note) to results/model-scan/verdicts/,
# and always deletes the download afterwards. A promote verdict is a FILE, not a
# switch: moving the serving champion stays the operator's RUNBOOK model swap.
# Inconclusive (download/serve/bench failure) is recorded as `note`.
set -uo pipefail

# hostname guard: this script downloads models and must never run on home-lab-1
if [ "$(hostname)" = "home-lab-1" ]; then
  echo "challenger-bench: refusing to run on home-lab-1 (GPU-box-only script)" >&2
  exit 3
fi

[ "${1:-}" = "--" ] && shift  # planner passes '--' before positional args
MODEL_ID=${1:?usage: challenger-bench.sh -- <model_id> <quant> <hf_repo> <gate_tps> <size_gb>}
QUANT=${2:?}
REPO=${3:?}
GATE=${4:?}
SIZE_GB=${5:?}

# trust boundary: re-validate planner-supplied strings (same regexes as the planner)
[[ "$MODEL_ID" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "challenger-bench: bad model_id" >&2; exit 2; }
[[ "$QUANT" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo "challenger-bench: bad quant" >&2; exit 2; }
[[ "$REPO" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || { echo "challenger-bench: bad repo" >&2; exit 2; }
case "$GATE" in ''|*[!0-9.]*) echo "challenger-bench: bad gate" >&2; exit 2;; esac
case "$SIZE_GB" in ''|*[!0-9.]*) echo "challenger-bench: bad size_gb" >&2; exit 2;; esac

DATE=$(date -u +%F)
# SLUG is collision-free: readable prefix + hash of the full key
KEY="$MODEL_ID|$QUANT|$REPO"
SLUG=$(printf '%s' "$KEY" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9-' | cut -c1-24)-$(printf '%s' "$KEY" | sha256sum | cut -c1-8)
# env overrides exist so bin/challenger-bench-test can run the gates in a sandbox
REPORT=${CHALLENGER_REPORT:-/mnt/fast/studios/workbench/repos/workbench/results/model-scan}
VERDICTS=$REPORT/verdicts
LOGD=${CHALLENGER_LOGD:-/home/aaron/gpujob-logs}
MODELS=${CHALLENGER_MODELS_DIR:-/home/aaron/models/challengers}
PORT=8093
PIDFILE=$LOGD/challenger-$SLUG.pid
mkdir -p "$VERDICTS" "$LOGD" "$MODELS"

write_verdict() {  # write_verdict <verdict> <tps|-> <reason>
  python3 - "$1" "$MODEL_ID" "$QUANT" "$REPO" "$2" "$GATE" "$3" "$VERDICTS/$DATE-$SLUG.json" <<'PY'
import json, sys, time
v, model, quant, repo, tps, gate, reason, out = sys.argv[1:9]
json.dump({"model_id": model, "quant": quant, "repo": repo, "gpu_id": "tesla-v100-32gb",
           "gate_tps": float(gate),
           "decode_tps_median": (float(tps) if tps != "-" else None),
           "verdict": v, "reason": reason, "harness": "challenger-bench short x5",
           "champion": "qwen4-35b-a3b",
           "promotion": "operator RUNBOOK model swap (inference/RUNBOOK.md); this job never switches the serving champion",
           "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, open(out, "w"), indent=1)
PY
}

fail_note() { write_verdict note - "$1"; echo "challenger-bench: $1" >&2; exit "${2:-4}"; }

# 1. download -- only inside a gpu-job, on the GPU box (hard rule: never home-lab-1).
#    Append (not prepend) so a test PATH stub still wins; box2's hf lives in .local/bin.
export PATH="$PATH:/home/aaron/.local/bin"
DL="$MODELS/$SLUG"
mkdir -p "$DL"
# cleanup is installed BEFORE the download loop: a partial download dir is removed
# on any exit path (mid-way hf failure included), not just after the bench
cleanup() {
  kill "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null || true
  rm -f "$PIDFILE"
  rm -rf "$DL"  # never leave multi-GB quant files sitting on the box
}
trap cleanup EXIT

# exact quant file match: list the repo, keep .gguf files whose name carries the quant
# label as a WHOLE TOKEN bounded by start/end of the filename stem, '.', or '-'
# (or a shard suffix -0000N-of-0000M). '_' and alphanumerics do NOT delimit a
# quant: Q6_K must not match Q6_K_L or UD-Q6_K_XL, Q4_0 must not match Q4_0_4_4.
# Never a "*LABEL*" substring glob.
FILES=$(python3 - "$REPO" "$QUANT" <<'PY'
import re, sys
from huggingface_hub import list_repo_files
repo, quant = sys.argv[1], sys.argv[2]
pat = re.compile(r"(?:^|(?<=[.-]))" + re.escape(quant) + r"(?:$|(?=[.-]))")
for f in sorted(list_repo_files(repo)):
    if f.endswith(".gguf") and pat.search(f.rsplit("/", 1)[-1][:-len(".gguf")]):
        print(f)
PY
)
[ -n "$FILES" ] || fail_note "no GGUF file matched quant $QUANT in $REPO"

# size ceiling that fits the target disk: refuse before downloading, not after
NEED_KB=$(( $(printf '%.0f' "$SIZE_GB") * 1048576 + 2097152 ))  # model + 2 GiB headroom
AVAIL_KB=$(df -Pk "$DL" 2>/dev/null | awk 'NR==2{print $4}')
if [ -z "$AVAIL_KB" ] || [ "$AVAIL_KB" -lt "$NEED_KB" ]; then
  fail_note "insufficient disk: need ~${SIZE_GB}GB+2GiB headroom, have $(( ${AVAIL_KB:-0} / 1048576 ))GB free"
fi

while IFS= read -r f; do
  [ -n "$f" ] || continue
  # '--local-dir' first, then '--' before the filename: a path starting with '-'
  # is never parsed as an option
  hf download "$REPO" --local-dir "$DL" -- "$f" >/dev/null 2>&1 \
    || fail_note "hf download failed for $REPO $f"
done <<< "$FILES"
GGUF=$(find "$DL" -name '*.gguf' | sort | head -1)
[ -n "$GGUF" ] || fail_note "no GGUF matched quant $QUANT in $REPO"

# 2. serve (bench-only port; the serving lane owns :8092 and laneproxy)
if [ -n "${LLAMA_SERVER_BIN:-}" ]; then
  LLAMA=$LLAMA_SERVER_BIN
else
  LLAMA=$(command -v llama-server 2>/dev/null || true)
  if [ -z "$LLAMA" ]; then
    LLAMA=/home/aaron/llama-master-sm70/llama-server
    [ -x "$LLAMA" ] || LLAMA=/home/aaron/llama-glimmer-sm70/llama-server
  fi
fi
[ -x "$LLAMA" ] || fail_note "no llama-server build on box2"
"$LLAMA" -m "$GGUF" -c 16384 --parallel 1 -ngl 999 -fa on \
  --alias "$MODEL_ID" --port $PORT --no-webui --metrics \
  > "$LOGD/challenger-$SLUG.log" 2>&1 &
echo $! > "$PIDFILE"
ok=0
for i in $(seq 90); do  # 7.5 min load ceiling
  if curl -s -m3 -o /dev/null -f "http://127.0.0.1:$PORT/health"; then ok=1; break; fi
  sleep 5
done
[ "$ok" = 1 ] || { tail -5 "$LOGD/challenger-$SLUG.log" >&2; fail_note "server not healthy in 7.5 min"; }
kill -0 "$(cat "$PIDFILE")" 2>/dev/null || fail_note "server process died during load"
# the served alias must be the model we meant to bench (a stale server on the port
# would otherwise bench the wrong model)
ALIAS=$(curl -s -m5 "http://127.0.0.1:$PORT/v1/models" 2>/dev/null | python3 -c '
import json, sys
try:
    print((json.load(sys.stdin).get("data") or [{}])[0].get("id", ""))
except Exception:
    print("")')
[ "$ALIAS" = "$MODEL_ID" ] || fail_note "served alias '$ALIAS' != model '$MODEL_ID'"

# 3. bench: fixed short-prompt battery, decode tok/s from the SSE stream
TPS=$(python3 - "$PORT" "$MODEL_ID" <<'PY'
import json, sys, time, urllib.request
port, model = sys.argv[1], sys.argv[2]
PROMPTS = [
    "Explain in two sentences what a GPU shader is.",
    "Write a bash one-liner that lists files by size.",
    "Summarize the plot of Romeo and Juliet in three sentences.",
    "What is the difference between a list and a tuple in Python?",
    "Draft a two-line apology email for a missed meeting.",
]
def decode_tps(prompt):
    body = json.dumps({"model": model, "max_tokens": 128, "temperature": 0,
                       "stream": True,
                       "messages": [{"role": "user", "content": prompt}]}).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions",
                                 data=body, headers={"Content-Type": "application/json"})
    t_first = t_last = None
    n = 0
    with urllib.request.urlopen(req, timeout=300) as r:
        for raw in r:
            line = raw.decode().strip()
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if payload == "[DONE]":
                break
            try:
                chunk = json.loads(payload)
            except Exception:
                continue
            for ch in chunk.get("choices", []):
                delta = (ch.get("delta") or {}).get("content")
                if delta:
                    n += 1
                    now = time.time()
                    t_first = t_first or now
                    t_last = now
    if n < 2 or not t_first or not t_last or t_last <= t_first:
        return None
    return (n - 1) / (t_last - t_first)
vals = [v for v in (decode_tps(p) for p in PROMPTS) if v]
if not vals:
    print("")
    sys.exit(0)
vals.sort()
print(f"{vals[len(vals) // 2]:.1f}")
PY
)
[ -n "$TPS" ] || fail_note "bench produced no decode measurement"

# 4. verdict vs the pre-registered gate
python3 - "$TPS" "$GATE" "$MODEL_ID" "$QUANT" "$REPO" "$VERDICTS/$DATE-$SLUG.json" <<'PY'
import json, sys, time
tps, gate, model, quant, repo, out = (float(sys.argv[1]), float(sys.argv[2]),
                                      sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6])
verdict = "promote" if tps >= gate else "note"
json.dump({"model_id": model, "quant": quant, "repo": repo, "gpu_id": "tesla-v100-32gb",
           "gate_tps": gate, "decode_tps_median": tps, "verdict": verdict,
           "reason": f"decode {tps} tok/s vs gate {gate} tok/s",
           "harness": "challenger-bench short x5", "champion": "qwen4-35b-a3b",
           "promotion": "operator RUNBOOK model swap (inference/RUNBOOK.md); this job never switches the serving champion",
           "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, open(out, "w"), indent=1)
print(f"challenger-bench: {verdict} {model} {quant} {tps} tok/s (gate {gate})")
PY