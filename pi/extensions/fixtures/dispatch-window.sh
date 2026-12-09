#!/bin/bash
# Test fixture: a copy of ~/vault/director/scripts/dispatch-window.sh (repos-wfr6e), whose header has the full why.
# Sandboxed test runs cannot see the vault. Re-copy this file when the window changes there.
# Exit 0 = dispatch allowed. Exit 1 = inside the window (05:15Z-07:05Z, Mon-Fri).
set -u

start=0515            # window opens 05:15Z
end=0705              # window closes 07:05Z

wd=$(date -u +%u)     # 1=Mon .. 7=Sun
hm=$(date -u +%H%M)

if [ "$wd" -ge 1 ] && [ "$wd" -le 5 ] && [ "$hm" -ge "$start" ] && [ "$hm" -lt "$end" ]; then
    [ "${1:-}" = "--quiet" ] || cat >&2 <<EOF
DISPATCH BLOCKED: $(date -u +%FT%TZ) is inside the trading-cycle lane window (${start}-${end}Z, Mon-Fri).
The v100 lane is drained for the trading cycle (lane-window-hold.sh, repos-pr9hd) and a pi batch
would ride the queue lane through it, starving the cycle's own model calls (2026-11-19 06:20Z).
Do not start a bench/batch dispatch now. Do other work and dispatch after ${end}Z, or bound the
batch's timeout so it ends before the next ${start}Z. Source: repos-wfr6e, repos-pr9hd.
EOF
    exit 1
fi

exit 0
