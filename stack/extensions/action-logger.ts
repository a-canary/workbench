/**
 * action-logger.ts — pi extension that logs every state-changing action with
 * its undo, and aggregates into a changelog per repo/environment.
 *
 * Implements bead repos-iduk7.9: "Workers log every action with its undo;
 * changelog per repo and per environment."
 *
 * Actions logged:
 *   - bash commands that change state (write, rm, mv, chmod, systemctl, crontab, etc.)
 *   - write tool calls
 *   - edit tool calls
 *   - service/cron/job management commands
 *
 * Changelog format: appends to ~/vault/director/changes/YYYY-Www.md (ISO week)
 * with seat, timestamp, action, and undo.
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const SEAT = process.env["WAKER_SEAT"] || process.env["SEAT"] || "unknown";
const CHANGES_DIR = join(process.env["HOME"] || "", "vault", "director", "changes");

// State-changing bash command patterns
const STATE_CHANGING_PATTERNS = [
  /\b(write|rm|mv|cp|chmod|chown|mkdir|rmdir|touch|ln)\b/,
  /\b(systemctl|service)\s+(restart|start|stop|enable|disable)/,
  /\bcrontab\b/,
  /\bgit\s+(commit|push|merge|rebase|reset|checkout)\b/,
  /\b(pip|pip3|apt|apt-get|npm|bun)\s+(install|remove|upgrade)/,
  /\b(kubectl|docker|podman)\s+(exec|restart|stop|start|rm|create|build)/,
  /\b(bd|beads)\s+(create|update|close|reopen)\b/,
  /\b(cron|at)\b/,
];

function isStateChanging(command: string): boolean {
  return STATE_CHANGING_PATTERNS.some((p) => p.test(command));
}

function getChangesFile(): string {
  const now = new Date();
  // ISO week number
  const target = new Date(now.valueOf());
  target.setHours(0, 0, 0, 0);
  target.setDate(target.getDate() + 4 - ((target.getDay() + 3) % 7));
  const yearStart = new Date(target.getFullYear(), 0, 1);
  const weekNo = Math.ceil((((target.valueOf() - yearStart.valueOf()) / 86400000) + 1) / 7);
  const year = target.getFullYear();
  return join(CHANGES_DIR, `${year}-W${String(weekNo).padStart(2, "0")}.md`);
}

function logAction(action: string, details: string, undo: string, repo?: string): void {
  try {
    if (!existsSync(CHANGES_DIR)) return;
    const file = getChangesFile();
    const timestamp = new Date().toISOString().slice(0, 16).replace("T", " ");
    const repoTag = repo ? ` [${repo}]` : "";
    const line = `- ${timestamp}Z ${SEAT}: ${action}${repoTag} — ${details}. Undo: ${undo}\n`;
    appendFileSync(file, line);
  } catch { /* fail-open — never break the agent for logging */ }
}

function detectRepo(path?: string, cwd?: string): string | undefined {
  // Try to detect repo from path or cwd
  const searchPath = path || cwd || process.cwd();
  const match = searchPath.match(/\/repos\/([^\/]+)/);
  if (match) return match[1];
  return undefined;
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event, ctx) => {
    if (!event.toolName || event.status === "refused") return { action: "continue" };

    // Log bash commands that change state
    if (event.toolName === "bash" && event.args && event.args.command) {
      const command = event.args.command;
      if (isStateChanging(command)) {
        const cmdShort = command.length > 80 ? command.slice(0, 77) + "..." : command;
        const repo = detectRepo(undefined, process.cwd());
        logAction("bash", cmdShort, "manual review of changes", repo);
      }
    }

    // Log file writes
    if (event.toolName === "write" && event.args && event.args.path) {
      const repo = detectRepo(event.args.path);
      logAction("write", `file ${event.args.path}`, `restore from git or backup`, repo);
    }

    // Log file edits
    if (event.toolName === "edit" && event.args && event.args.path) {
      const repo = detectRepo(event.args.path);
      logAction("edit", `file ${event.args.path}`, `git checkout -- ${event.args.path}`, repo);
    }

    return { action: "continue" };
  });
}
