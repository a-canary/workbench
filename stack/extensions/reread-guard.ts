/**
 * reread-guard: pi twin of the Claude PreToolUse:Read hook ~/.claude/hooks/reread-guard.sh.
 * Blocks redundant full re-reads of files already seen this session.
 * Fail-open: any error allows the read.
 * Override: REREAD_GUARD=off disables.
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

const readFiles = new Set<string>();

export default function (pi: ExtensionAPI) {
  if (process.env.REREAD_GUARD === "off") return;

  pi.on("session_start", async () => {
    readFiles.clear();
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.tool !== "read") return;

    const target = event.args?.path ?? "";
    if (!target) return;

    // Allow ranged reads (offset or limit)
    if (event.args?.offset || event.args?.limit) {
      readFiles.add(target);
      return;
    }

    // Full read of an already-seen file: block
    if (readFiles.has(target)) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `✋ Reread blocked: ${target} already read this session.\nUse offset/limit, grep, or the content already in context.`,
          "error"
        );
      }
      event.cancelled = true;
      return;
    }

    // New file: track it
    readFiles.add(target);
  });
}
