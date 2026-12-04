#!/usr/bin/env bash
# Test: WAKER_MAX_ACTIVE env var overrides the default cap

set -euo pipefail

TEST_DIR=$(mktemp -d)
trap 'rm -rf "$TEST_DIR"' EXIT

SEATS="$TEST_DIR/seats"
BUDGET="$TEST_DIR/.budget"
mkdir -p "$SEATS" "$BUDGET" "$SEATS/.nudge" "$SEATS/.screen"

cat > "$SEATS/order" <<'EOF'
seat-a
seat-b
seat-c
seat-d
EOF

for seat in seat-a seat-b seat-c seat-d; do
    cat > "$SEATS/$seat.json" <<EOF
{"seat":"$seat","kind":"lead","repo":"/tmp","label":"test","priority":1,"pace_max":0.9,
 "env":[],"start":"echo started"}
EOF
done

cat > "$BUDGET/meter.json" <<'EOF'
{"cur_util": 0.5, "cur_pace": 0.5, "5h": {"util": 0.5}, "updated": "2026-11-20T00:00:00Z"}
EOF

cat > "$TEST_DIR/mock_bd" <<'EOF'
#!/usr/bin/env bash
echo '[{"id": "test-123"}]'
EOF
chmod +x "$TEST_DIR/mock_bd"

cat > "$TEST_DIR/mock_alive" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$TEST_DIR/mock_alive"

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

# Test with WAKER_MAX_ACTIVE=2
OUTPUT=$(WAKER_SEATS="$SEATS" \
WAKER_BUDGET="$BUDGET" \
WAKER_CLAUDE_SLOTS=10 \
WAKER_MAX_ACTIVE=2 \
WAKER_METER_CMD="$TEST_DIR/meter_cmd $BUDGET" \
WAKER_READY_CMD="$TEST_DIR/mock_bd" \
WAKER_ALIVE_CMD="$TEST_DIR/mock_alive" \
WAKER_PRIO_CMD="echo 1" \
WAKER_SESSION_CMD="$TEST_DIR/session_cmd $BUDGET" \
WAKER_NUDGE_CMD="true" \
"$WAKER_BIN" --dry-run 2>&1 | grep "seat=")

echo "Output:"
echo "$OUTPUT"

START_COUNT=$(echo "$OUTPUT" | grep -c "would-start" || true)
NO_SLOT_COUNT=$(echo "$OUTPUT" | grep -c "no-slot" || true)

echo "Would-start count: $START_COUNT"
echo "No-slot count: $NO_SLOT_COUNT"

if [ "$START_COUNT" -eq 2 ] && [ "$NO_SLOT_COUNT" -eq 2 ]; then
    echo "PASS: WAKER_MAX_ACTIVE=2 override works"
    exit 0
else
    echo "FAIL: Expected 2 would-start and 2 no-slot, got $START_COUNT and $NO_SLOT_COUNT"
    exit 1
fi