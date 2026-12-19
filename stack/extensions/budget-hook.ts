/**
 * budget-hook: pi twin of the Claude UserPromptSubmit/PostToolUse hook ~/vault/director/scripts/budget-hook.sh.
 * On each user input, injects the live Claude budget status into the session at most once per 5 min.
 * Thin adapter: the script owns the logic and per-session state; this only calls it and relays its context.
 * Fail-open: any error means no context.
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { execFileSync } from "node:child_process";

const SCRIPT = `${process.env.HOME}/vault/director/scripts/budget-hook.sh`;

export default function (pi: ExtensionAPI) {
  pi.on("input", async (event, ctx) => {
    if (!event.text || event.source === "extension") return { action: "continue" };
    try {
      const sid = process.env["PI_SESSION_ID"] || `pi-${process.pid}`;
      const out = execFileSync("bash", [SCRIPT], {
        input: JSON.stringify({ session_id: sid, hook_event_name: "UserPromptSubmit" }),
        timeout: 10000,
        encoding: "utf8",
      });
      const context = out ? JSON.parse(out)?.hookSpecificOutput?.additionalContext : "";
      if (typeof context === "string" && context.length > 0) {
        pi.sendMessage({ customType: "claude-budget", content: context, display: false });
      }
    } catch { /* fail-open */ }
    return { action: "continue" };
  });
}
