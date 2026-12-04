#!/usr/bin/env bash
# RED test: MAX_ACTIVE cap must count already-running seats from previous ticks
# With 3 seats already running and a 4th with a ready bead, the 4th must be blocked

set -euo pipefail

TEST_DIR=$(mktemp -d)
trap 'rm -rf "$TEST_DIR"' EXIT

SEATS="$TEST_DIR/seats"
BUDGET="$TEST_DIR/.budget"
mkdir -p "$SEATS" "$BUDGET" "$SEATS/.nudge" "$SEATS/.screen" "$SEATS/.idle"

cat > "$SEATS/order" <<'EOF'
seat-a
seat-b
seat-c
seat-d
EOF

# 4 seats: a, b, c, d (all Claude seats for simplicity)
for seat in seat-a seat-b seat-c seat-d; do
    cat > "$SEATS/$seat.json" <<EOF
{"seat":"$seat","kind":"lead","repo":"/tmp","label":"test","priority":1,"pace_max":0.9,
 "env":[],"start":"echo started"}
EOF
done

cat > "$BUDGET/meter.json" <<'EOF'
{"cur_util": 0.5, "cur_pace": 0.5, "5h": {"util": 0.5}, "updated": "2026-11-20T00:00:00Z"}
EOF

# Mock bd ready - returns bead for all seats
cat > "$TEST_DIR/mock_bd" <<'EOF'
#!/usr/bin/env bash
echo '[{"id": "test-123"}]'
EOF
chmod +x "$TEST_DIR/mock_bd"

# Mock alive: seat-a, seat-b, seat-c are ALIVE (running from previous tick)
# seat-d is DEAD (should start if cap allows)
cat > "$TEST_DIR/mock_alive" <<'EOF'
#!/usr/bin/env bash
case "$1" in
    seat-a|seat-b|seat-c) exit 0 ;;
    seat-d) exit 1 ;;
    *) exit 1 ;;
esac
EOF
chmod +x "$TEST_DIR/mock_alive"

# Mock idle: running seats are NOT idle (so they won't be nudged, just counted as running)
cat > "$TEST_DIR/mock_idle" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$TEST_DIR/mock_idle"

cat > "$TEST_DIR/meter_cmd" <<'EOF'
#!/usr/bin/env bash
jq -r '"\(.cur_util) \(.cur_pace)"' "$1/meter.json"
EOF
chmod +x "$TEST_DIR/meter_cmd"

cat > "$TEST_DIR/session_cmd" <<'EOF'
#!/usr/bin/env bash
jq -r '.5h.util' "$1/meter.json"
EOF
chmod +x "$TEST_DIR/session_cmd"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WAKER_BIN="$REPO_ROOT/bin/waker"

# Run waker - seat-a,b,c are running (alive), seat-d is dead with ready bead
# MAX_ACTIVE=3 should block seat-d because 3 seats already running
OUTPUT=$(WAKER_SEATS="$SEATS" \
WAKER_BUDGET="$BUDGET" \
WAKER_CLAUDE_SLOTS=10 \
WAKER_MAX_ACTIVE=3 \
WAKER_METER_CMD="$TEST_DIR/meter_cmd $BUDGET" \
WAKER_READY_CMD="$TEST_DIR/mock_bd" \
WAKER_ALIVE_CMD="$TEST_DIR/mock_alive" \
WAKER_IDLE_CMD="$TEST_DIR/mock_idle" \
WAKER_PRIO_CMD="echo 1" \
WAKER_SESSION_CMD="$TEST_DIR/session_cmd $BUDGET" \
WAKER_NUDGE_CMD="true" \
"$WAKER_BIN" --dry-run 2>&1 | grep "seat=")

echo "Output:"
echo "$OUTPUT"

# Check: seat-a,b,c should be "running" (alive), seat-d should be "no-slot (max-active 3 reached)"
RUNNING_COUNT=$(echo "$OUTPUT" | grep -c "running" || true)
NO_SLOT_COUNT=$(echo "$OUTPUT" | grep -c "max-active 3 reached" || true)

echo "Running count: $RUNNING_COUNT"
echo "Max-active blocked count: $NO_SLOT_COUNT"

if [ "$RUNNING_COUNT" -eq 3 ] && [ "$NO_SLOT_COUNT" -eq 1 ]; then
    echo "PASS: Existing running seats counted toward MAX_ACTIVE cap"
    exit 0
else
    echo "FAIL: Expected 3 running and 1 max-active blocked, got $RUNNING_COUNT running and $NO_SLOT_COUNT blocked"
    exit 1
fi