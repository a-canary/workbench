/**
 * anti-sycophancy-inject: pi twin of the Claude UserPromptSubmit hook ~/.claude/hooks/anti-sycophancy-inject.sh.
 * On each user input, injects a short anti-sycophancy reminder.
 * Fail-open: any error means no context.
 * Override: ANTI_SYC=off skips.
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

const REMINDER = "[anti-sycophancy] Reply directly. No validation openers, no hedging filler, no closing flattery. Disagree explicitly when warranted.";

export default function (pi: ExtensionAPI) {
  if (process.env.ANTI_SYC === "off") return;

  pi.on("input", async (event, ctx) => {
    if (!event.text || event.source === "extension") return { action: "continue" };
    try {
      pi.sendMessage({ customType: "anti-sycophancy", content: REMINDER, display: false });
    } catch { /* fail-open */ }
    return { action: "continue" };
  });
}
