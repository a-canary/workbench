#!/usr/bin/env bash
# RED test: seat with ready bead should NOT be budget-stopped when meter.json is stale or missing

set -euo pipefail

TEST_DIR=$(mktemp -d)
trap 'rm -rf "$TEST_DIR"' EXIT

SEATS="$TEST_DIR/seats"
BUDGET="$TEST_DIR/.budget"
mkdir -p "$SEATS" "$BUDGET" "$SEATS/.nudge" "$SEATS/.screen"

cat > "$SEATS/test-lead.json" <<'EOF'
{"seat":"test-lead","kind":"lead","repo":"/tmp","label":"test","priority":1,"pace_max":0.9,
 "env":[],"start":"echo started"}
EOF

cat > "$BUDGET/meter.json" <<'EOF'
{"cur_util": 1.0, "cur_pace": 1.0, "5h": {"util": 0.5}, "updated": "2026-11-20T00:00:00Z"}
EOF

# Mock bd ready - waker calls: <cmd> <repo> <label>
cat > "$TEST_DIR/mock_bd" <<'EOF'
#!/usr/bin/env bash
# waker calls: WAKER_READY_CMD <repo> <label>
# We just return a bead regardless of args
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

OUTPUT=$(WAKER_SEATS="$SEATS" \
WAKER_BUDGET="$BUDGET" \
WAKER_CLAUDE_SLOTS=2 \
WAKER_METER_CMD="$TEST_DIR/meter_cmd $BUDGET" \
WAKER_READY_CMD="$TEST_DIR/mock_bd" \
WAKER_ALIVE_CMD="$TEST_DIR/mock_alive" \
WAKER_PRIO_CMD="echo 1" \
WAKER_SESSION_CMD="$TEST_DIR/session_cmd $BUDGET" \
WAKER_NUDGE_CMD="true" \
"$WAKER_BIN" --dry-run 2>&1 | grep "seat=test-lead")

echo "Output: $OUTPUT"

if echo "$OUTPUT" | grep -q "budget-stop"; then
    echo "FAIL: budget-stop still triggers with stale meter.json"
    exit 1
elif echo "$OUTPUT" | grep -q "would-start"; then
    echo "PASS: seat starts without budget-stop"
    exit 0
else
    echo "UNEXPECTED: $OUTPUT"
    exit 2
fi