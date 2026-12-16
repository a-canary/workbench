import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BIN = join(import.meta.dir, "vast-reap.ts");

// Stub vastai: `show instances --raw` prints $STUB_JSON (exit $STUB_EXIT);
// `destroy ...` appends argv to $STUB_CALLS. VASTAI_BIN points here.
const STUB = `#!/bin/sh
if [ "$1" = "destroy" ]; then echo "$@" >> "$STUB_CALLS"; echo "nope" >&2; exit "\${STUB_DESTROY_EXIT:-0}"; fi
cat "$STUB_JSON"
exit "\${STUB_EXIT:-0}"
`;

let dir: string;
let state: string;

function run(
  instances: unknown,
  opts: { exit?: number; raw?: string; args?: string[]; destroyExit?: number; env?: Record<string, string> } = {},
) {
  const json = join(dir, "instances.json");
  writeFileSync(json, opts.raw ?? JSON.stringify(instances));
  return spawnSync("bun", [BIN, ...(opts.args ?? [])], {
    encoding: "utf8",
    env: {
      ...process.env,
      VASTAI_BIN: join(dir, "vastai"),
      VAULT_DIR: dir,
      STUB_JSON: json,
      STUB_EXIT: String(opts.exit ?? 0),
      STUB_CALLS: join(dir, "calls.log"),
      STUB_DESTROY_EXIT: String(opts.destroyExit ?? 0),
      REAP_IDLE_MIN: "30",
      REAP_TICK_MIN: "10",
      ...opts.env,
    },
  });
}

const readState = () => {
  const { seen: _seen, ...clocks } = JSON.parse(readFileSync(state, "utf8")) as Record<string, number>;
  return clocks;
};
const seedIdle = (ids: string[], minsAgo: number) => {
  mkdirSync(join(dir, "vast"), { recursive: true });
  const t = Date.now() - minsAgo * 60_000;
  const clocks = Object.fromEntries(ids.map((i) => [i.includes(":") ? i : `${i}:idle`, t]));
  writeFileSync(state, JSON.stringify({ ...clocks, seen: Date.now() - 60_000 })); // watched without a gap
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vast-reap-test-"));
  writeFileSync(join(dir, "vastai"), STUB);
  chmodSync(join(dir, "vastai"), 0o755);
  state = join(dir, "vast", "reap-state.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("vast-reap", () => {
  it("fails loud (exit 1) on CLI failure and on unparseable JSON — never 'no instances'", () => {
    const a = run([], { exit: 3 });
    expect(a.status).toBe(1);
    expect(a.stderr).toContain("exit 3");
    const b = run(null, { raw: "<html>proxy error</html>" });
    expect(b.status).toBe(1);
    expect(b.stderr).toContain("unparseable");
    const c = run({ instances: [] });
    expect(c.status).toBe(1);
    expect(c.stderr).toContain("array");
  });

  it("busy instance resets its idle clock; unknown gpu_util is not idle", () => {
    seedIdle(["1", "2"], 60);
    const r = run([
      { id: 1, actual_status: "running", gpu_util: "87.5", dph_total: 0.4 },
      { id: 2, actual_status: "running", gpu_util: null, dph_total: 0.4 },
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("WOULD DESTROY");
    expect(readState()).toEqual({});
  });

  it("gpu_util that is not a finite number is not idle (repos-a5tzm: Number() reads false/[]/' ' as 0)", () => {
    seedIdle(["11", "12", "13", "14", "15"], 120);
    const r = run([
      { id: 11, actual_status: "running", gpu_util: false, dph_total: 0.3 },
      { id: 12, actual_status: "running", gpu_util: [], dph_total: 0.3 },
      { id: 13, actual_status: "running", gpu_util: " ", dph_total: 0.3 },
      { id: 14, actual_status: "running", gpu_util: "0x0", dph_total: 0.3 },
      { id: 15, actual_status: "running", gpu_util: -1, dph_total: 0.3 }, // a "no data" sentinel, not a percent
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("WOULD DESTROY");
    expect(readState()).toEqual({});
  });

  it("skips instances whose label contains 'keep'", () => {
    seedIdle(["7"], 120);
    const r = run([{ id: 7, label: "bench-KEEP-warm", actual_status: "running", gpu_util: 0, dph_total: 0.3 }]);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("WOULD DESTROY");
    expect(r.stdout).toContain("keep=1");
  });

  it("loading/created/missing status is not idle (a slow image pull is never reaped)", () => {
    seedIdle(["3", "4"], 120);
    const r = run([
      { id: 3, actual_status: "loading", gpu_util: 0 },
      { id: 4, actual_status: null, gpu_util: 0 },
    ], { args: ["--apply"] });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("busy=2");
    expect(existsSync(join(dir, "calls.log"))).toBe(false);
    expect(readState()).toEqual({});
  });

  it("--apply destroys idle past the window, never a stopped box; a failed destroy exits 1", () => {
    seedIdle(["5", "6:stuck"], 45);
    const insts = [
      { id: 5, actual_status: "running", gpu_util: 1, dph_total: 0.25 },
      { id: 6, actual_status: "stopped", gpu_util: null, dph_total: 0.02 },
    ];
    const r = run(insts, { args: ["--apply"] });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("DESTROYED 5 idle(running)");
    expect(r.stdout).toContain("STOPPED 6 stuck(stopped)");
    expect(readFileSync(join(dir, "calls.log"), "utf8").trim()).toBe("destroy instance 5");
    expect(Object.keys(readState())).toEqual(["6:stuck"]);
    seedIdle(["5"], 45);
    const f = run([insts[0]], { args: ["--apply"], destroyExit: 2 });
    expect(f.status).toBe(1);
    expect(f.stdout).toContain("DESTROY FAILED 5 exit 2: nope");
    expect(Object.keys(readState())).toEqual(["5:idle"]);
  });

  it("a box restarted after being stuck starts a fresh idle clock (never destroyed on its first idle tick)", () => {
    // the stuck clock as the old per-id state held it ("9") and as the per-kind state holds it ("9:stuck")
    mkdirSync(join(dir, "vast"), { recursive: true });
    const t0 = Date.now() - 300 * 60_000;
    writeFileSync(state, JSON.stringify({ "9": t0, "9:stuck": t0, seen: Date.now() - 60_000 }));
    const r = run([{ id: 9, actual_status: "running", gpu_util: 0, dph_total: 0.3 }], { args: ["--apply"] });
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("DESTROY");
    expect(existsSync(join(dir, "calls.log"))).toBe(false);
    expect(Object.keys(readState())).toEqual(["9:idle"]);
  });

  it("a gap in observation restarts the idle clock: missed ticks, or a failed listing", () => {
    const inst = [{ id: 5, actual_status: "running", gpu_util: 0, dph_total: 0.3 }];
    // missed ticks: the last good listing is 25m old (> 2 ticks of 10m), so the 45m clock is not trusted
    mkdirSync(join(dir, "vast"), { recursive: true });
    writeFileSync(state, JSON.stringify({ "5:idle": Date.now() - 45 * 60_000, seen: Date.now() - 25 * 60_000 }));
    const a = run(inst, { args: ["--apply"] });
    expect(a.status).toBe(0);
    expect(a.stdout).not.toContain("DESTROY");
    expect(Date.now() - readState()["5:idle"]).toBeLessThan(60_000);
    // a failed listing between two good ticks: the next good tick starts over
    seedIdle(["5"], 45);
    expect(run([], { exit: 3 }).status).toBe(1);
    const b = run(inst, { args: ["--apply"] });
    expect(b.status).toBe(0);
    expect(b.stdout).not.toContain("DESTROY");
    expect(existsSync(join(dir, "calls.log"))).toBe(false);
    // watched without a gap: the same clock is trusted
    seedIdle(["5"], 45);
    expect(run(inst, { args: ["--apply"] }).stdout).toContain("DESTROYED 5 idle(running)");
  });

  it("a non-integer id never reaches destroy; a non-string label does not throw", () => {
    seedIdle(["5 --all"], 45);
    const r = run([
      { id: "5 --all", actual_status: "running", gpu_util: 0, dph_total: 0.3 },
      { id: 7, label: 42, actual_status: "running", gpu_util: 90, dph_total: 0.3 },
    ], { args: ["--apply"] });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("SKIP bad id");
    expect(existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8") : "").not.toContain("destroy");
  });

  it("wrong-shape or future state restarts clocks, never destroys", () => {
    const inst = [{ id: 5, actual_status: "running", gpu_util: 0, dph_total: 0.3 }];
    const seen = Date.now() - 60_000; // a fresh "seen", so the bad clocks reach the per-clock guard
    for (const bad of [
      "[1,2]",
      "null",
      JSON.stringify({ "5:idle": "x", seen }),
      JSON.stringify({ "5:idle": Date.now() + 3_600_000, seen }),
      JSON.stringify({ "5:idle": null, seen }),
    ]) {
      mkdirSync(join(dir, "vast"), { recursive: true });
      writeFileSync(state, bad);
      const r = run(inst, { args: ["--apply"] });
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain("DESTROY");
    }
    expect(existsSync(join(dir, "calls.log"))).toBe(false);
  });

  it("a bad window or tick refuses (exit 1) before any destroy", () => {
    const inst = [{ id: 5, actual_status: "running", gpu_util: 0, dph_total: 0.3 }];
    const bad: Record<string, string>[] = [
      { REAP_IDLE_MIN: "" }, { REAP_IDLE_MIN: "0" }, { REAP_IDLE_MIN: "abc" }, { REAP_IDLE_MIN: "-5" },
      { REAP_TICK_MIN: "" }, { REAP_TICK_MIN: "0" }, { REAP_TICK_MIN: "abc" },
      { REAP_TICK_MIN: "10000" }, { REAP_TICK_MIN: "16" }, // 2*tick > the 30m window
    ];
    for (const env of bad) {
      seedIdle(["5"], 45);
      const r = run(inst, { args: ["--apply"], env });
      expect([JSON.stringify(env), r.status]).toEqual([JSON.stringify(env), 1]);
      expect(r.stdout).not.toContain("DESTROY");
    }
    expect(existsSync(join(dir, "calls.log"))).toBe(false);
    seedIdle(["5"], 45); // the boundary 2*tick == window is allowed
    expect(run(inst, { args: ["--apply"], env: { REAP_TICK_MIN: "15" } }).stdout).toContain("DESTROYED 5");
  });

  it("idle/stuck past window → WOULD DESTROY in dry-run, no destroy call; absent ids pruned", () => {
    seedIdle(["5", "6:stuck", "99"], 45);
    const r = run([
      { id: 5, actual_status: "running", gpu_util: 1, dph_total: 0.25 },
      { id: 6, actual_status: "exited", gpu_util: null, dph_total: 0.02 },
      { id: 8, actual_status: "running", gpu_util: 0, dph_total: 0.25 }, // newly idle: inside window
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("WOULD DESTROY 5 idle(running) 45m $0.250/hr");
    expect(r.stdout).toContain("STOPPED 6 stuck(exited)");
    expect(r.stdout).not.toContain("WOULD DESTROY 8");
    expect(existsSync(join(dir, "calls.log"))).toBe(false);
    expect(Object.keys(readState()).sort()).toEqual(["5:idle", "6:stuck", "8:idle"]);
    expect(readFileSync(join(dir, "vast", "reap.log"), "utf8")).toContain("tick dry-run n=3");
  });
});
