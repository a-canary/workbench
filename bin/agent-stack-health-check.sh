#!/usr/bin/env bash
# agent-stack-health-check.sh — periodic health check of the agent stack
# Checks: seat status, blocked beads, herdr server errors, pi warnings, stuck sessions
# Usage: agent-stack-health-check.sh [--verbose]
set -uo pipefail

VERBOSE=0
if [[ "${1:-}" == "--verbose" || "${1:-}" == "-v" ]]; then VERBOSE=1; fi

ISSUES=0
report_ok() { echo "  ✓ $1"; }
report_issue() { echo "  ✗ $1"; ISSUES=$((ISSUES + 1)); }
report_section() { echo ""; echo "=== $1 ==="; }

report_section "Seat Status (herdr workspaces)"
ws_json=$(herdr workspace list 2>/dev/null)
if [[ -z "$ws_json" ]]; then
    report_issue "Cannot reach herdr workspace list"
else
    # a parse failure or zero seats is an issue, never a quiet OK
    if ! seats=$(echo "$ws_json" | jq -ce '.result.workspaces[]' 2>&1) || [[ -z "$seats" ]]; then
        report_issue "herdr workspace list is unreadable or lists no seats"
        seats=""
    fi
    while IFS= read -r line; do
        [[ -n "$line" ]] || continue
        label=$(echo "$line" | jq -r '.label')
        status=$(echo "$line" | jq -r '.agent_status')
        case "$status" in
            idle|working|done) report_ok "$label: $status" ;;
            *) report_issue "$label: $status (unexpected)" ;;
        esac
    done <<< "$seats"
fi

report_section "Blocked Beads"
if ! blocked=$(cd ~/repos && bd list --status blocked --limit 20 2>&1); then
    report_issue "bd list --status blocked failed: ${blocked%%$'\n'*}"
elif [[ -z "$blocked" || "$blocked" == "No issues found." ]]; then  # bd's own "none" answer
    report_ok "No blocked beads"
else
    count=$(echo "$blocked" | grep -c '^●' || true)
    if [[ $count -gt 0 ]]; then
        report_issue "$count blocked beads:"
        echo "$blocked" | grep '^●' | head -10 | sed 's/^/    /'
    else  # never a quiet OK: output we cannot read is an issue, not "none"
        report_issue "bd list --status blocked: unrecognised output: ${blocked%%$'\n'*}"
    fi
fi

report_section "In-Progress Beads (agents-stack)"
if ! inprog=$(cd ~/repos && bd list --status in_progress --limit 10 2>&1); then
    report_issue "bd list --status in_progress failed: ${inprog%%$'\n'*}"
elif [[ -n "$inprog" ]]; then
    count=$(echo "$inprog" | grep -c '^◐' || true)
    if [[ $count -gt 0 ]]; then
        echo "  $count in progress:"
        echo "$inprog" | grep '^◐' | head -10 | sed 's/^/    /'
    fi
fi

report_section "Herdr Server Errors (last 1000 lines)"
log_file=~/.config/herdr/herdr-server.log
if [[ -f "$log_file" ]]; then
    errors=$(tail -1000 "$log_file" | grep -iE 'ERROR|FATAL|CRITICAL|panic' | tail -20)
    if [[ -n "$errors" ]]; then
        count=$(echo "$errors" | wc -l)
        report_issue "$count recent server errors:"
        echo "$errors" | head -5 | sed 's/^/    /'
        if [[ $VERBOSE -eq 1 ]]; then
            echo "$errors" | sed 's/^/    /'
        fi
    else
        report_ok "No recent server errors"
    fi
else
    report_issue "Herdr server log not found: $log_file"
fi

report_section "Herdr Client Warnings (last 500 lines)"
client_log=~/.config/herdr/herdr-client.log
if [[ -f "$client_log" ]]; then
    warnings=$(tail -500 "$client_log" | grep -iE 'WARNING|WARN|ERROR' | tail -20)
    if [[ -n "$warnings" ]]; then
        count=$(echo "$warnings" | wc -l)
        report_issue "$count recent client warnings/errors:"
        echo "$warnings" | head -5 | sed 's/^/    /'
        if [[ $VERBOSE -eq 1 ]]; then
            echo "$warnings" | sed 's/^/    /'
        fi
    else
        report_ok "No recent client warnings"
    fi
else
    report_issue "Herdr client log not found: $client_log"
fi

report_section "Background Task Status"
bg_tasks=$(ls ~/.pi/tasks/ 2>/dev/null | grep -v '^\.' | head -5)
if [[ -n "$bg_tasks" ]]; then
    count=$(echo "$bg_tasks" | wc -l)
    echo "  $count recent background task dirs (oldest shown)"
    # Check for tasks that have been running too long (> 2 hours)
    for task_dir in ~/.pi/tasks/*/; do
        [[ -d "$task_dir" ]] || continue
        task_name=$(basename "$task_dir")
        if [[ -f "$task_dir/state.json" ]]; then
            state=$(jq -r '.state // "unknown"' "$task_dir/state.json" 2>/dev/null)
            if [[ "$state" == "running" ]]; then
                # Check age
                age_min=$(( ( $(date +%s) - $(stat -c %Y "$task_dir/state.json" 2>/dev/null || echo $(date +%s)) ) / 60 ))
                if [[ $age_min -gt 120 ]]; then
                    report_issue "Task $task_name has been running for ${age_min} minutes (possible stuck task)"
                fi
            fi
        fi
    done
fi

echo ""
if [[ $ISSUES -eq 0 ]]; then
    echo "=== HEALTH: OK ==="
    exit 0
else
    echo "=== HEALTH: $ISSUES issue(s) found ==="
    exit 1
fi
