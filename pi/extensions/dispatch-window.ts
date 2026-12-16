// repos-452wl: block bg_pi_task / bg_run / bg_delegate during the trading-cycle
// lane window. The actual window logic is in ~/vault/director/scripts/dispatch-window.sh.
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { windowBlock } from "./lib/dispatch-window-check.ts";

export default function (pi: ExtensionAPI) {
  // read per call: the test points DISPATCH_WINDOW_SCRIPT at a fixture
  const script = () => process.env.DISPATCH_WINDOW_SCRIPT ?? `${process.env.HOME}/vault/director/scripts/dispatch-window.sh`;
  pi.on("tool_call", async (event, ctx) => {
    const r = windowBlock(event.toolName, { script: script(), env: process.env });
    if (!r) return;
    if (ctx.hasUI) ctx.ui.notify(r, "error");
    return { block: true, reason: r };
  });
}
