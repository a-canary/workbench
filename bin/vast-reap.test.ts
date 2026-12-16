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

function run(instances: unknown, opts: { exit?: number; raw?: string; args?: string[]; destroyExit?: number } = {}) {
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
    },
  });
}

const readState = () => JSON.parse(readFileSync(state, "utf8")) as Record<string, number>;
const seedIdle = (ids: string[], minsAgo: number) => {
  mkdirSync(join(dir, "vast"), { recursive: true });
  const t = Date.now() - minsAgo * 60_000;
  writeFileSync(state, JSON.stringify(Object.fromEntries(ids.map((i) => [i, t]))));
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
    seedIdle(["5", "6"], 45);
    const insts = [
      { id: 5, actual_status: "running", gpu_util: 1, dph_total: 0.25 },
      { id: 6, actual_status: "stopped", gpu_util: null, dph_total: 0.02 },
    ];
    const r = run(insts, { args: ["--apply"] });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("DESTROYED 5 idle(running)");
    expect(r.stdout).toContain("STOPPED 6 stuck(stopped)");
    expect(readFileSync(join(dir, "calls.log"), "utf8").trim()).toBe("destroy instance 5");
    expect(Object.keys(readState())).toEqual(["6"]);
    seedIdle(["5"], 45);
    const f = run([insts[0]], { args: ["--apply"], destroyExit: 2 });
    expect(f.status).toBe(1);
    expect(f.stdout).toContain("DESTROY FAILED 5 exit 2: nope");
    expect(Object.keys(readState())).toEqual(["5"]);
  });

  it("idle/stuck past window → WOULD DESTROY in dry-run, no destroy call; absent ids pruned", () => {
    seedIdle(["5", "6", "99"], 45);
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
    expect(Object.keys(readState()).sort()).toEqual(["5", "6", "8"]);
    expect(readFileSync(join(dir, "vast", "reap.log"), "utf8")).toContain("tick dry-run n=3");
  });
});
