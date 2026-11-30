// repos-452wl: block bg_pi_task / bg_run / bg_delegate during the trading-cycle
// lane window. The actual window logic is in ~/vault/director/scripts/dispatch-window.sh.
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { windowBlock } from "./dispatch-window-check.ts";

const SCRIPT = `${process.env.HOME}/vault/director/scripts/dispatch-window.sh`;

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    const tool = (event as any).toolName ?? (event as any).tool;
    const r = windowBlock(String(tool), { script: SCRIPT, env: process.env });
    if (!r) return;
    if (ctx.hasUI) ctx.ui.notify(r, "error");
    (event as any).cancelled = true;
    return { block: true, reason: r };
  });
}
