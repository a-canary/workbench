// repos-452wl: cancel bg_pi_task / bg_run / bg_delegate inside the trading lane window (repos-wfr6e).
// The window logic stays in ~/vault/director/scripts/dispatch-window.sh so the cron, the script and this guard agree.
// Claude-Edit: a
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { windowBlock, DISPATCH_TOOLS } from "./lib/dispatch-window-check.ts";

// a fake `date` first on PATH makes the real script see a chosen UTC time
function fakeDate(u: string, hm: string, iso: string): string {
  const d = mkdtempSync(join(tmpdir(), "dw-date-"));
  writeFileSync(join(d, "date"), `#!/bin/sh\ncase "$*" in *%u*) echo ${u};; *%H%M*) echo ${hm};; *) echo ${iso};; esac\n`);
  chmodSync(join(d, "date"), 0o755);
  return d;
}
// ponytail: fixtures/ holds a copy of the vault script, since sandboxed runs cannot see the vault; re-copy when the window changes
const script = join(import.meta.dir, "fixtures/dispatch-window.sh");
const env = (dir: string, extra: Record<string, string> = {}) => ({ ...process.env, PATH: `${dir}:${process.env.PATH}`, ...extra });
const inside = fakeDate("3", "0600", "2026-12-02T06:00:00Z");   // Wednesday 06:00Z
const after = fakeDate("3", "0705", "2026-12-02T07:05:00Z");    // the window closes at 07:05Z
const weekend = fakeDate("6", "0600", "2026-12-05T06:00:00Z");  // Saturday

test("the three dispatch tools are guarded, nothing else", () => {
  expect([...DISPATCH_TOOLS].sort()).toEqual(["bg_delegate", "bg_pi_task", "bg_run"]);
  expect(windowBlock("bash", { script, env: env(inside) })).toBeNull();
  expect(windowBlock("read", { script, env: env(inside) })).toBeNull();
});

test("inside the window a dispatch is cancelled with a reason that says why and when to retry", () => {
  for (const t of DISPATCH_TOOLS) {
    const r = windowBlock(t, { script, env: env(inside) });
    expect(r).not.toBeNull();
    expect(r!).toContain("trading-cycle lane window");
    expect(r!).toContain("0705");
    expect(r!).toContain("LANE_WINDOW_OVERRIDE");
  }
});

test("outside the window, and on weekends, a dispatch passes", () => {
  expect(windowBlock("bg_pi_task", { script, env: env(after) })).toBeNull();
  expect(windowBlock("bg_pi_task", { script, env: env(weekend) })).toBeNull();
});

test("the operator's LANE_WINDOW_OVERRIDE lets a dispatch through inside the window", () => {
  expect(windowBlock("bg_run", { script, env: env(inside, { LANE_WINDOW_OVERRIDE: "1" }) })).toBeNull();
});

test("a missing script means the rule was stood down: allow, never crash", () => {
  expect(windowBlock("bg_run", { script: "/nonexistent/dispatch-window.sh", env: env(inside) })).toBeNull();
});

test("a script that blocks without the expected words still yields a reason naming the window", () => {
  const d = mkdtempSync(join(tmpdir(), "dw-odd-"));
  writeFileSync(join(d, "w.sh"), "#!/bin/sh\nexit 1\n");
  const r = windowBlock("bg_run", { script: join(d, "w.sh"), env: env(inside) });
  expect(r).toContain("trading-cycle lane window");
  expect(r).toContain("LANE_WINDOW_OVERRIDE");
});

test("the extension wires the guard into pi's tool_call event (event.toolName, { block, reason })", async () => {
  const handlers: Record<string, Function> = {};
  const pi = { on: (name: string, fn: Function) => { handlers[name] = fn; } };
  const saved = { ...process.env };
  Object.assign(process.env, { DISPATCH_WINDOW_SCRIPT: script, PATH: `${inside}:${process.env.PATH}` });
  delete process.env.LANE_WINDOW_OVERRIDE;
  try {
    (await import("./dispatch-window.ts")).default(pi as any);
    const ctx = { hasUI: false, ui: { notify() {} } };
    const blocked = await handlers.tool_call({ toolName: "bg_pi_task", input: {} }, ctx);
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("0705");
    expect(await handlers.tool_call({ toolName: "bash", input: {} }, ctx)).toBeUndefined();
  } finally {
    process.env = saved;
  }
});
