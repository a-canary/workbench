/**
 * changes-hook: pi twin of the Claude UserPromptSubmit hook ~/vault/director/scripts/changes-hook.sh.
 * On each user input, shows the agent the stack-change entries logged since it last looked (operator 2026-11-18).
 * Thin adapter: the script owns the logic and the per-session state; this only calls it and relays its context.
 * Fail-open: any error means no context.
 * Install (operator): cp ~/vault/director/scripts/changes-hook.pi.ts ~/.pi/agent/extensions/changes-hook.ts, then add
 * "~/.pi/agent/extensions/changes-hook.ts" to .extensions in ~/.pi/agent/settings.json. Undo: remove both.
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { execFileSync } from "node:child_process";

const SCRIPT = `${process.env.HOME}/vault/director/scripts/changes-hook.sh`;

export default function (pi: ExtensionAPI) {
  pi.on("input", async (event, ctx) => {
    if (!event.text || event.source === "extension") return { action: "continue" };
    try {
      const sid = process.env["PI_SESSION_ID"] || `pi-${process.pid}`;
      const out = execFileSync("bash", [SCRIPT], {
        input: JSON.stringify({ session_id: sid, hook_event_name: "UserPromptSubmit" }),
        timeout: 5000,
        encoding: "utf8",
      });
      const context = out ? JSON.parse(out)?.hookSpecificOutput?.additionalContext : "";
      if (typeof context === "string" && context.length > 0) {
        pi.sendMessage({ customType: "stack-changes", content: context, display: false });
      }
    } catch { /* fail-open */ }
    return { action: "continue" };
  });
}
