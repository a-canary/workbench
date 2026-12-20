#!/bin/bash
# check-package.sh — the stack installs and loads as ONE pi package entry.
#
# (1) stack/package.json is valid JSON, every path its "pi" key lists exists,
#     and every tool a folded role named still appears in the role that replaced it.
# (2) pi runs against an isolated agent dir built from stack/settings.example.json
#     (cloud model, print mode) and every stack extension loads.
#
# The example points at the canonical checkout; this check swaps that one entry for
# this worktree's stack/ so it is runnable before the merge.
#
#   stack/check-package.sh                    # default model
#   PI_STACK_CHECK_MODEL=... stack/check-package.sh
set -uo pipefail

here=$(cd "$(dirname "$0")" && pwd)
agent_dir_src=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}
model=${PI_STACK_CHECK_MODEL:-ollama-cloud/deepseek-v4.1-flash}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

echo "== (1) manifest: $here/package.json"
python3 - "$here/package.json" <<'PY' || exit 1
import json, sys, os
p = sys.argv[1]
root = os.path.dirname(os.path.abspath(p))
d = json.load(open(p))                      # throws on invalid JSON
pi = d.get("pi")
assert isinstance(pi, dict), 'package.json has no "pi" object'
missing = []
for field in ("extensions", "roles"):
    paths = pi.get(field) or []
    assert paths, f'pi.{field} is empty'
    for rel in paths:
        if not os.path.exists(os.path.join(root, rel)):
            missing.append(f"pi.{field}: {rel}")
    print(f"  pi.{field}: {len(paths)} path(s) ok" if not missing else f"  pi.{field}: missing")
if missing:
    print("MISSING:\n  " + "\n  ".join(missing))
    sys.exit(1)
print(f"  valid JSON, {d.get('name')} {d.get('version')}")
PY

echo "== (1b) role fold: no tool lost (wb-dp8 option A)"
python3 - "$here" <<'PY' || exit 1
import os, re, sys
here = sys.argv[1]
fold = {('./roles/director.md', './roles/driver.md', './roles/overseer.md'): './roles/lead.md',
        ('./roles/hitl-assistant.md',): './roles/assistant.md'}

def tools(rel):
    head = open(os.path.join(here, rel)).read().split('---')[1]
    m = re.search(r'^tools:(.*)$', head, re.M)
    return [t.strip() for t in m.group(1).split(',')] if m else []

lost = 0
for sources, target in fold.items():
    have = tools(target)
    for src in sources:
        if not os.path.exists(os.path.join(here, src)):   # retired by the operator
            continue
        missing = [t for t in tools(src) if t not in have]
        print(f"  {src.split('/')[-1]} -> {target.split('/')[-1]}: "
              + ('all tools kept' if not missing else 'LOST ' + ', '.join(missing)))
        lost += len(missing)
if lost:
    sys.exit(1)
PY

echo "== (2) load: pi --agent-dir <tmp> -p --model $model"
python3 - "$here/settings.example.json" "$tmp/settings.json" "$here" <<'PY' || exit 1
import json, sys
src, dst, stack = sys.argv[1:4]
s = json.load(open(src))
# swap the canonical-checkout entry for this worktree's stack/
s["packages"] = [p for p in s["packages"] if not p.rstrip("/").endswith("/stack")] + [stack]
json.dump(s, open(dst, "w"), indent=2)
PY
# credentials stay in the real agent dir; symlinks only, never copied or printed
ln -sfn "$agent_dir_src/auth.json" "$tmp/auth.json"
ln -sfn "$agent_dir_src/models.json" "$tmp/models.json"

out=$tmp/out.txt err=$tmp/err.txt
timeout 300 pi --agent-dir "$tmp" -p --no-session --model "$model" \
  "Reply with exactly: STACK_OK" >"$out" 2>"$err"
rc=$?

if [ "$rc" -ne 0 ]; then
  echo "FAIL: pi exited $rc"
  grep -v EBADENGINE "$err" | tail -20
  exit 1
fi
if grep -q "Failed to load extension" "$err"; then
  echo "FAIL: an extension failed to load"
  grep "Failed to load extension" "$err"
  exit 1
fi
if ! grep -q "STACK_OK" "$out"; then
  echo "FAIL: pi produced no model reply (expected STACK_OK)"
  tail -5 "$out"
  exit 1
fi

echo "  pi started, $model replied, no extension load errors"
echo "OK: stack installs and loads as one pi package entry"
