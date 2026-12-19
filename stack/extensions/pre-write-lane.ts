/**
 * pre-write-lane: pi twin of the Claude PreToolUse hook ~/studios/workbench/repos/workbench/director/hooks/pre-write-lane.sh.
 * Routes write targets through the ONE shared policy check (~/studios/workbench/repos/workbench/director/src/policy/check.ts).
 * Fail-open: if the check script can't run, allow (matches Claude hook behavior).
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

// repos-nlwx0: the ~/repos/workbench bridge was removed 2026-12-15 and this silently failed open.
const CHECK_SCRIPT = `${process.env.HOME}/studios/workbench/repos/workbench/director/src/policy/check.ts`;
let warnedMissing = false;

function runCheck(path: string): { ok: boolean; reason?: string } {
  try {
    if (!existsSync(CHECK_SCRIPT)) {
      // fail-open, but say so once instead of going quietly ungated again
      if (!warnedMissing) console.error(`pre-write-lane: ${CHECK_SCRIPT} missing, write-lane gate is OFF`);
      warnedMissing = true;
      return { ok: true };
    }
    // check.ts exits 0 for OK, 1 for blocked; prints "LANE_BLOCKED <path>: <reason>" on block
    let errOut = "";
    const args: string[] = [CHECK_SCRIPT];
    // Seat-aware ownership check (repos-ztdrt): pass WAKER_SEAT if set.
    const seat = process.env.WAKER_SEAT;
    if (seat) {
      args.push("--seat", seat);
    }
    args.push(path);
    try {
      execFileSync("bun", args, {
        timeout: 5000,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      return { ok: true };
    } catch (e: any) {
      errOut = e.stderr || "";
      const match = errOut.match(/LANE_BLOCKED\s+\S+:\s+(.*)/);
      return { ok: false, reason: match ? match[1].trim() : "write-lane policy" };
    }
  } catch {
    return { ok: true }; // fail-open
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (event.tool !== "edit" && event.tool !== "write" && event.tool !== "bash") return;

    const target = event.args?.path ?? event.args?.file ?? "";
    if (!target) return;

    const verdict = runCheck(target);
    if (!verdict.ok) {
      if (ctx.hasUI) {
        ctx.ui.notify(`✋ Write-lane block: ${target}\n${verdict.reason}`, "error");
      }
      event.cancelled = true;
    }
  });
}
