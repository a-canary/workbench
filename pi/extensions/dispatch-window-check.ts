// repos-452wl: pure-node dispatch window guard logic (no pi imports).
// The window rules live in ~/vault/director/scripts/dispatch-window.sh so
// the cron, the script and this guard always agree.

import { existsSync } from "fs";
import { spawnSync } from "child_process";

export const DISPATCH_TOOLS = new Set(["bg_pi_task", "bg_run", "bg_delegate"]);

export function windowBlock(
  tool: string,
  o: { script: string; env: NodeJS.ProcessEnv }
): string | null {
  if (!DISPATCH_TOOLS.has(tool)) return null;
  if (o.env.LANE_WINDOW_OVERRIDE) return null;
  if (!existsSync(o.script)) return null;

  const r = spawnSync("bash", [o.script], {
    env: o.env,
    encoding: "utf8",
    timeout: 5000,
  });

  // status 1 means the guard says "blocked now"; anything else (0, null,
  // error, timeout) means "allow" — the check must never stop all work.
  if (r.status !== 1) return null;

  let msg = (r.stderr ?? "").trim();
  if (!msg.toLowerCase().includes("trading-cycle lane window")) {
    msg = `${msg ? msg + "\n" : ""}Blocked by the trading-cycle lane window (repos-452wl).`;
  }
  return `${msg}\nThe window closes at 0705Z. The operator can set LANE_WINDOW_OVERRIDE=1 to dispatch anyway.`;
}
