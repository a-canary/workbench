#!/usr/bin/env bash
# challenger-bench.sh -- in-gpu-job challenger bench on ai-trainer-box (box2).
# Submitted ONLY through the gpu-jobs queue by bin/model-scan vramladder; never run
# on home-lab-1 (model downloads happen only inside gpu-jobs on the GPU boxes).
#
#   gpujob submit --recipe <dir>   # dir holds recipe.sh + a copy of this script
#
# recipe.sh (built by bin/model-scan) runs this script from the job's work folder,
# so no path on the submitting host is assumed. The planner validates every string
# against strict regexes before submitting; this script re-checks them (trust
# boundary) before anything reaches hf download or llama-server. Downloads the
# quant's GGUF files by exact match (never a label substring glob), benches on
# :8093 (plain http, bench only -- never laneproxy), writes exactly one verdict
# (promote|note) into the current (work) folder -- gpu-results copies it home to
# results/<job-id>/, and --collect reads it from there -- and always deletes the
# download afterwards. Downloads go under $GPU_CACHE when set (recipe.sh sets
# CHALLENGER_MODELS_DIR). A promote verdict is a FILE, not a switch: moving the
# serving champion stays the operator's RUNBOOK model swap.
# Inconclusive (download/serve/bench failure) is recorded as `note`; a missing
# shared library is an infra fault instead: no verdict, exit 69.
set -uo pipefail
trap '' XFSZ  # a file-size limit must surface as a write error, not SIGKILL
               # mid-verdict (the verdict `with open` blocks rely on it)

# hostname guard: this script downloads models and must never run on home-lab-1
if [ "$(hostname)" = "home-lab-1" ]; then
  echo "challenger-bench: refusing to run on home-lab-1 (GPU-box-only script)" >&2
  exit 3
fi

[ "${1:-}" = "--" ] && shift  # planner passes '--' before positional args
MODEL_ID=${1:?usage: challenger-bench.sh -- <model_id> <quant> <hf_repo> <gate_tps> <size_gb> <file>}
QUANT=${2:?}
REPO=${3:?}
GATE=${4:?}
SIZE_GB=${5:?}
FILE=${6:?}

# trust boundary: re-validate planner-supplied strings (same regexes as the planner)
[[ "$MODEL_ID" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "challenger-bench: bad model_id" >&2; exit 2; }
[[ "$QUANT" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo "challenger-bench: bad quant" >&2; exit 2; }
[[ "$REPO" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || { echo "challenger-bench: bad repo" >&2; exit 2; }
[[ "$FILE" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo "challenger-bench: bad file" >&2; exit 2; }
case "$FILE" in *'..'*) echo "challenger-bench: bad file" >&2; exit 2;; esac  # no path traversal
case "$GATE" in ''|*[!0-9.]*) echo "challenger-bench: bad gate" >&2; exit 2;; esac
case "$SIZE_GB" in ''|*[!0-9.]*) echo "challenger-bench: bad size_gb" >&2; exit 2;; esac

DATE=$(date -u +%F)
# SLUG is collision-free: readable prefix + hash of the full key
KEY="$MODEL_ID|$QUANT|$REPO"
SLUG=$(printf '%s' "$KEY" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9-' | cut -c1-24)-$(printf '%s' "$KEY" | sha256sum | cut -c1-8)
# env overrides exist so bin/challenger-bench-test can run the gates in a sandbox
# Verdict goes in the current (work) folder, never a shared REPORT_DIR: the
# trainer has no /mnt/fast, and gpu-results only copies the work folder home.
VERDICTS=${CHALLENGER_VERDICTS_DIR:-.}
LOGD=${CHALLENGER_LOGD:-/home/aaron/gpujob-logs}
# Only $GPU_CACHE is evicted on the trainer; fall back to the home path for
# standalone runs/tests when neither env var is set.
if [ -n "${CHALLENGER_MODELS_DIR:-}" ]; then
  MODELS=$CHALLENGER_MODELS_DIR
elif [ -n "${GPU_CACHE:-}" ]; then
  MODELS="$GPU_CACHE/workbench/challengers"
else
  MODELS=/home/aaron/models/challengers
fi
PORT=8093
PIDFILE=$LOGD/challenger-$SLUG.pid
mkdir -p "$VERDICTS" "$LOGD" "$MODELS"

write_verdict() {  # write_verdict <verdict> <tps|-> <reason>
  python3 - "$1" "$MODEL_ID" "$QUANT" "$REPO" "$2" "$GATE" "$3" "$VERDICTS/$DATE-$SLUG.json" <<'PY'
import json, sys, time
v, model, quant, repo, tps, gate, reason, out = sys.argv[1:9]
# `with` so a flush/close failure raises here (non-zero exit) instead of being
# swallowed by GC as "Exception ignored" (defend r11 block 1); temp + rename so
# a failed write never leaves a partial verdict file on disk
import os
with open(out + ".tmp", "w") as f:
    json.dump({"model_id": model, "quant": quant, "repo": repo, "gpu_id": "tesla-v100-32gb",
               "gate_tps": float(gate),
               "decode_tps_median": (float(tps) if tps != "-" else None),
               "verdict": v, "reason": reason, "harness": "challenger-bench short x5",
               "champion": "qwen4-35b-a3b",
               "promotion": "operator RUNBOOK model swap (inference/RUNBOOK.md); this job never switches the serving champion",
               "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, f, indent=1)
os.replace(out + ".tmp", out)
PY
}

fail_note() { write_verdict note - "$1"; echo "challenger-bench: $1" >&2; exit "${2:-4}"; }

# 1. download -- only inside a gpu-job, on the GPU box (hard rule: never home-lab-1).
#    Append (not prepend) so a test PATH stub still wins; box2's hf lives in .local/bin.
export PATH="$PATH:/home/aaron/.local/bin"
DL="$MODELS/$SLUG"
HF_ERR=""   # set in the download loop; cleanup() removes it on every exit path
LIST_ERR=""  # set for the file-listing call; same cleanup
mkdir -p "$DL"
# cleanup is installed BEFORE the download loop: a partial download dir is removed
# on any exit path (mid-way hf failure included), not just after the bench
cleanup() {
  # Prefer the in-memory SERVER_PID: it is unambiguously this run's server,
  # even if the pidfile write failed. Only when no server was launched in
  # this run fall back to the pidfile, guarded by identity -- a stale pid
  # from a SIGKILLed/OOM-killed run may have been recycled by an unrelated
  # process, and a foreign llama-server must survive (defend r12).
  if [ -n "${SERVER_PID:-}" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
  else
    pid=$(cat "$PIDFILE" 2>/dev/null || true)
    if [ -n "$pid" ] && [ -r "/proc/$pid/cmdline" ]; then
      cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
      case "$cmd" in
        *"--port $PORT"*|*"$DL"*) kill "$pid" 2>/dev/null || true ;;
      esac
    fi
  fi
  rm -f "$PIDFILE" "${HF_ERR:-}" "${LIST_ERR:-}" "${ALIAS_ERR:-}" "${ALIAS_BODY:-}"
  rm -rf "$DL"  # never leave multi-GB quant files sitting on the box
}
trap cleanup EXIT
# a killed job (gpujob preemption, OOM, operator kill) must still file a
# verdict instead of dying verdict-less (defend r8 block 1a). fail_note exits,
# so the EXIT trap still cleans up the download dir.
on_signal() { fail_note "killed: $1" 143; }
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT

# exact quant file set: download ONLY the planner's chosen file (+ its shards in the
# same -NNNNN-of-MMMMM series). Using the exact file -- not a quant-label glob --
# kills the lookalike problem at the root: mmproj-*, UD-<other-quant>, and case
# variants are never matched, because we match the file the planner selected and its
# shard siblings by stem+shard-count, case-insensitively.
# a listing failure (offline hub, missing repo) must NOT be misreported as
# "planner file not found" -- check the python exit status (defend r7 block 2)
LIST_ERR="$LOGD/hf-list-err-$SLUG"
FILES=$(python3 - "$REPO" "$FILE" 2>"$LIST_ERR" <<'PY'
import re, sys
from huggingface_hub import list_repo_files
repo, want = sys.argv[1], sys.argv[2]
files = sorted(list_repo_files(repo))
if want in files:  # exact-case match wins (defend r6: a case-only variant must
    target = want  # never shadow the file the planner actually selected)
else:
    low = {f.lower(): f for f in files}
    if want.lower() not in low:  # the planner's file is not in the repo: nothing
        sys.exit(0)             # to download
    target = low[want.lower()]
m = re.search(r"-(\d{5})-of-(\d{5})\.gguf$", target)
if m:  # sharded: match every file with the same stem and shard count
    stem = target[:m.start()]
    for f in files:
        mm = re.search(r"-(\d{5})-of-(\d{5})\.gguf$", f)
        if mm and f[:mm.start()] == stem and mm.group(2) == m.group(2):
            print(f)
else:  # unsharded: the exact file only
    print(target)
PY
) || fail_note "hf file listing failed for $REPO: $(tail -c 600 "$LIST_ERR" | tr '\n' ' ')"
rm -f "$LIST_ERR"; LIST_ERR=""
[ -n "$FILES" ] || fail_note "planner file '$FILE' not found in $REPO"

# size ceiling that fits the target disk: refuse before downloading, not after.
# df failing is its OWN reason -- not misreported as "insufficient disk".
NEED_KB=$(( $(printf '%.0f' "$SIZE_GB") * 1048576 + 2097152 ))  # model + 2 GiB headroom
DF_OUT=$(df -Pk "$DL" 2>/dev/null); DF_RC=$?
if [ "$DF_RC" -ne 0 ]; then
  fail_note "df failed (rc=$DF_RC) checking free space on $DL"
fi
AVAIL_KB=$(printf '%s\n' "$DF_OUT" | awk 'NR==2{print $4}')
# non-numeric Available (e.g. "N/A") must fail CLOSED as df failure: the old
# `[ -z ... ] || [ ... -lt ... ]` errored on non-numeric input (rc 2) and fell
# through, downloading anyway (defend r8 block 6)
case "$AVAIL_KB" in ''|*[!0-9]*) fail_note "df failed: non-numeric Available '$AVAIL_KB' on $DL" ;; esac
if [ "$AVAIL_KB" -lt "$NEED_KB" ]; then
  fail_note "insufficient disk: need ~${SIZE_GB}GB+2GiB headroom, have $(( ${AVAIL_KB:-0} / 1048576 ))GB free"
fi

while IFS= read -r f; do
  [ -n "$f" ] || continue
  # '--local-dir' first, then '--' before the filename: a path starting with '-'
  # is never parsed as an option. Capture hf's error: a swallowed failure is
  # reported under the wrong reason (defend r5 dependency-failures block).
  # Fixed path (not mktemp) so cleanup() can always remove it on the failure path.
  HF_ERR="$LOGD/hf-err-$SLUG"
  hf download "$REPO" --local-dir "$DL" -- "$f" >/dev/null 2>"$HF_ERR" \
    || fail_note "hf download failed for $REPO $f: $(tail -c 600 "$HF_ERR" | tr '\n' ' ')"
  rm -f "$HF_ERR"
done <<< "$FILES"
# shard completeness: a -NNNNN-of-MMMMM series must land with all M shards,
# else the bench would serve a truncated model and report a bogus number
# (defend r8 block 5). Count from the first selected file, not the planner's
# $FILE (case-insensitive match may pick a differently-cased repo name).
GGUF=$(find "$DL" -name '*.gguf' | sort | head -1)
[ -n "$GGUF" ] || fail_note "no GGUF matched quant $QUANT in $REPO"
FIRST=$(printf '%s\n' "$FILES" | head -1)
SHARD_M=$(printf '%s' "$FIRST" | sed -n 's/.*-of-\([0-9][0-9]*\)\.gguf$/\1/p')
[ -n "$SHARD_M" ] && SHARD_M=$((10#$SHARD_M))  # 00003 -> 3 (leading zeros)
if [ -n "$SHARD_M" ]; then
  SHARD_CNT=$(find "$DL" -name '*.gguf' | grep -Ec -- "-of-0*$SHARD_M\.gguf$" || true)  # 0* absorbs zero-padding (00003)
  [ "$SHARD_CNT" = "$SHARD_M" ] || fail_note "incomplete shard set: got $SHARD_CNT of $SHARD_M shards for $FIRST"
fi

# 2. serve (bench-only port; the serving lane owns :8092 and laneproxy)
if [ -n "${LLAMA_SERVER_BIN:-}" ]; then
  LLAMA=$LLAMA_SERVER_BIN
else
  LLAMA=$(command -v llama-server 2>/dev/null || true)
  if [ -z "$LLAMA" ]; then
    LLAMA=${LLAMA_MASTER_BIN:-/home/aaron/llama-master-sm70/llama-server}
    [ -x "$LLAMA" ] || LLAMA=${LLAMA_GLIMMER_BIN:-/home/aaron/llama-glimmer-sm70/llama-server}
  fi
fi
[ -x "$LLAMA" ] || fail_note "llama-server not found"
# the prebuilt llama.cpp dirs keep their .so files beside the binary
LD_LIBRARY_PATH="$(dirname "$LLAMA")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
"$LLAMA" -m "$GGUF" -c 16384 --parallel 1 -ngl 999 -fa on \
  --alias "$MODEL_ID" --port $PORT --no-webui --metrics \
  > "$LOGD/challenger-$SLUG.log" 2>&1 &
SERVER_PID=$!
echo "$SERVER_PID" > "$PIDFILE" || fail_note "pidfile write failed"
# a missing shared library is the box's fault, not the model's: no verdict, exit 69
# (model-scan --collect then retries the model on the next plan)
# The log also echoes untrusted GGUF metadata, so only exit 127 plus the dynamic
# loader's own line (at line start, naming this binary) counts.
died() {
  local rc log="$LOGD/challenger-$SLUG.log"
  wait "$SERVER_PID"; rc=$?
  tail -5 "$log" >&2
  if [ "$rc" = 127 ] && P="$LLAMA: error while loading shared libraries: " \
       awk 'index($0, ENVIRON["P"]) == 1 {f=1} END {exit !f}' "$log"; then
    echo "challenger-bench: infra fault: llama-server is missing a shared library" >&2
    exit 69
  fi
  fail_note "server process died during load"
}
ok=0
HEALTH_TRIES=${CHALLENGER_HEALTH_TRIES:-90}   # env overrides so tests do not pay 7.5 min
HEALTH_WAIT=${CHALLENGER_HEALTH_SLEEP:-5}
for i in $(seq "$HEALTH_TRIES"); do  # 7.5 min load ceiling
  # liveness first: a server that dies immediately must be reported as died,
  # not waited on for 7.5 min and called "not healthy" (defend r6)
  kill -0 "$SERVER_PID" 2>/dev/null || died
  if curl -s -m3 -o /dev/null -f "http://127.0.0.1:$PORT/health"; then ok=1; break; fi
  sleep "$HEALTH_WAIT"
done
[ "$ok" = 1 ] || { kill -0 "$SERVER_PID" 2>/dev/null || died; tail -5 "$LOGD/challenger-$SLUG.log" >&2; fail_note "server not healthy in 7.5 min"; }
# still alive after health? (it may die between the probe and the alias check)
kill -0 "$SERVER_PID" 2>/dev/null || died
# the served alias must be the model we meant to bench (a stale server on the port
# would otherwise bench the wrong model)
ALIAS_BODY="$LOGD/alias-$SLUG.json"; ALIAS_ERR="$LOGD/alias-err-$SLUG"
if ! curl -sS -m5 -f "http://127.0.0.1:$PORT/v1/models" -o "$ALIAS_BODY" 2>"$ALIAS_ERR"; then
  fail_note "model list check failed: $(tail -c 600 "$ALIAS_ERR" | tr '\n' ' ')"
fi
ALIAS=$(python3 -c '
import json, sys
try:
    print((json.load(open(sys.argv[1])).get("data") or [{}])[0].get("id", ""))
except Exception:
    sys.exit(1)
' "$ALIAS_BODY"); ALIAS_RC=$?
[ "$ALIAS_RC" -eq 0 ] || fail_note "model list check failed: $(tail -c 600 "$ALIAS_BODY" | tr '\n' ' ')"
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
                d = ch.get("delta") or {}
                # count BOTH content and reasoning_content: some llama-server builds
                # route thinking tokens to delta.reasoning_content, so a reasoning
                # model would otherwise yield zero measured deltas (defend r5 note)
                delta = d.get("content") or d.get("reasoning_content")
                if delta:
                    n += 1
                    now = time.time()
                    t_first = t_first or now
                    t_last = now
    if n < 2 or not t_first or not t_last or t_last <= t_first:
        return None
    return (n - 1) / (t_last - t_first)
# one prompt erroring (HTTP 500, timeout) must not abort the whole battery;
# report each failure (index + error) on stderr and count successes (defend r10)
vals = []
n_ok = 0
for i, p in enumerate(PROMPTS):
    try:
        v = decode_tps(p)
    except Exception as e:
        print(f"prompt {i} failed: {e}", file=sys.stderr)
        v = None
    if v:
        vals.append(v)
        n_ok += 1
if not vals:
    print("")
    sys.exit(0)
vals.sort()
print(f"{vals[len(vals) // 2]:.1f}\t{n_ok}/{len(PROMPTS)}")
PY
)
BENCH_OUT=$TPS
TPS=${BENCH_OUT%%$'\t'*}
PROMPTS_OK=${BENCH_OUT##*$'\t'}
[ -n "$TPS" ] || fail_note "bench produced no decode measurement"

# 4. verdict vs the pre-registered gate
python3 - "$TPS" "$GATE" "$MODEL_ID" "$QUANT" "$REPO" "$PROMPTS_OK" "$VERDICTS/$DATE-$SLUG.json" <<'PY'
import json, sys, time
tps, gate, model, quant, repo, prompts_ok, out = (float(sys.argv[1]), float(sys.argv[2]),
                                                  sys.argv[3], sys.argv[4], sys.argv[5],
                                                  sys.argv[6], sys.argv[7])
try:
    n_ok, n_tot = (int(x) for x in prompts_ok.split("/"))
except Exception:
    n_ok, n_tot = 0, 0
if n_tot and n_ok * 2 < n_tot:  # fewer than half the prompts measured: unreliable
    verdict, reason = "note", f"decode measurement unreliable: {prompts_ok} prompts ok"
else:
    verdict = "promote" if tps >= gate else "note"
    reason = f"decode {tps} tok/s vs gate {gate} tok/s"
# temp + rename: a failed write never leaves a partial verdict on disk
import os
with open(out + ".tmp", "w") as f:
    json.dump({"model_id": model, "quant": quant, "repo": repo, "gpu_id": "tesla-v100-32gb",
               "gate_tps": gate, "decode_tps_median": tps, "verdict": verdict,
               "prompts_ok": prompts_ok, "reason": reason,
               "harness": "challenger-bench short x5", "champion": "qwen4-35b-a3b",
               "promotion": "operator RUNBOOK model swap (inference/RUNBOOK.md); this job never switches the serving champion",
               "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, f, indent=1)
os.replace(out + ".tmp", out)
print(f"challenger-bench: {verdict} {model} {quant} {tps} tok/s (gate {gate})")
PY