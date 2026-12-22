#!/usr/bin/env bash
# challenger-bench.sh -- in-gpu-job challenger bench on ai-trainer-box (box2).
# Submitted ONLY through the gpu-jobs queue by bin/model-scan vramladder; never run
# on home-lab-1 (model downloads happen only inside gpu-jobs on the GPU boxes).
#
#   gpujob submit --name nightly-challenger-X --host trainer --lane bench \
#     --timeout-min 120 --mem-gib G --cmd ".../bin/challenger-bench.sh <model_id> <quant> <hf_repo> <gate_tps>"
#
# Downloads the quant's GGUF, serves it on :8093 (plain http, bench only -- never
# laneproxy), benches a fixed short-prompt battery, and writes exactly one verdict
# (promote|note) with the numbers to results/model-scan/verdicts/. A promote verdict
# is a FILE, not a switch: moving the serving champion stays the operator's RUNBOOK
# model swap. Inconclusive (download/serve/bench failure) is recorded as `note`.
set -uo pipefail
MODEL_ID=${1:?usage: challenger-bench.sh <model_id> <quant_label> <hf_repo> <gate_tps>}
QUANT=${2:?}
REPO=${3:?}
GATE=${4:?}
SLUG=$(echo "$MODEL_ID-$QUANT" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9-' | cut -c1-40)
DATE=$(date -u +%F)
REPORT=/mnt/fast/studios/workbench/repos/workbench/results/model-scan
VERDICTS=$REPORT/verdicts
LOGD=/home/aaron/gpujob-logs
PORT=8093
PIDFILE=$LOGD/challenger-$SLUG.pid
mkdir -p "$VERDICTS" "$LOGD"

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

# 1. download -- only inside a gpu-job, on the GPU box (hard rule: never home-lab-1)
export PATH="/home/aaron/.local/bin:$PATH"
DL=/home/aaron/models/challengers/$SLUG
mkdir -p "$DL"
hf download "$REPO" --include "*${QUANT}*" --local-dir "$DL" >/dev/null 2>&1 \
  || fail_note "hf download failed for $REPO *${QUANT}*"
GGUF=$(find "$DL" -name '*.gguf' | sort | head -1)
[ -n "$GGUF" ] || fail_note "no GGUF matched quant $QUANT in $REPO"

# 2. serve (bench-only port; the serving lane owns :8092 and laneproxy)
LLAMA=/home/aaron/llama-master-sm70/llama-server
[ -x "$LLAMA" ] || LLAMA=/home/aaron/llama-glimmer-sm70/llama-server
[ -x "$LLAMA" ] || fail_note "no llama-server build on box2"
"$LLAMA" -m "$GGUF" -c 16384 --parallel 1 -ngl 999 -fa on \
  --alias "$MODEL_ID" --port $PORT --no-webui --metrics \
  > "$LOGD/challenger-$SLUG.log" 2>&1 &
echo $! > "$PIDFILE"
cleanup() { kill "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null || true; rm -f "$PIDFILE"; }
trap cleanup EXIT
ok=0
for i in $(seq 90); do  # 7.5 min load ceiling
  if curl -s -m3 -o /dev/null -f "http://127.0.0.1:$PORT/health"; then ok=1; break; fi
  sleep 5
done
[ "$ok" = 1 ] || { tail -5 "$LOGD/challenger-$SLUG.log" >&2; fail_note "server not healthy in 7.5 min"; }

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