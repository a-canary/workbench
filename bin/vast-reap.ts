#!/usr/bin/env bun
// vast-reap — destroy vast.ai instances that sit idle (or stuck) too long.
//
// Nothing else releases vast boxes automatically (warmpool retired; the
// vast-lease lock is not trusted), so an idle rental bills forever. One tick:
//   1. `vastai show instances --raw` (proxy vars stripped; CLI reads its own
//      key file — no key on argv, none logged).
//   2. Classify each instance:
//        keep    label contains "keep" (case-insensitive) → never touched
//        stuck   actual_status exited/stopped/offline — still bills storage
//        idle    running and gpu_util < IDLE_GPU_PCT
//        busy    running and gpu_util >= IDLE_GPU_PCT, or gpu_util unknown
//                (null/unparseable = unknown = NOT idle); any other status
//                (loading/created/null: a slow image pull) is unknown = busy too
//   3. Track first-seen-idle/stuck per id and kind in reap-state.json; busy/keep
//      resets, ids no longer listed are pruned. A clock only counts if the box
//      was watched without a gap: the state records the last good listing
//      ("seen"); if it is missing, in the future, or older than 2 ticks
//      (REAP_TICK_MIN), or the last listing failed, every clock restarts.
//   4. idle for >= REAP_IDLE_MIN minutes → DRY-RUN logs "WOULD DESTROY"; with
//      --apply runs `vastai destroy instance <id>`. stuck past the window is
//      only reported ("STOPPED ... needs a human"), never destroyed: a box may
//      be stopped on purpose to keep its disk (#188 review).
//      ponytail: idle = GPU% only, so a running job downloading at <5% GPU for
//      30m is reaped under --apply; honour the vast lease first (repos-c44gw).
//
// FAIL LOUD: CLI non-zero / unparseable / non-array → exit 1. A broken CLI is
// never read as "no instances". A failed destroy → exit 1.
//
// Env:
//   VASTAI_BIN     vastai binary (default ~/.local/bin/vastai, else `vastai`)
//   VAULT_DIR      vault root (default ~/vault); state+log under <vault>/vast/
//   REAP_IDLE_MIN  idle/stuck window in minutes (default 30)
//   REAP_TICK_MIN  cron interval in minutes (default 10, crontab */10); 2*tick must be <= the window
//
// Usage: vast-reap.ts [--apply]

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const IDLE_GPU_PCT = 5;
const APPLY = process.argv.includes("--apply");
const WINDOW_MIN = Number(process.env.REAP_IDLE_MIN ?? 30);
const TICK_MIN = Number(process.env.REAP_TICK_MIN ?? 10);
const ROOT = join(process.env.VAULT_DIR || join(homedir(), "vault"), "vast");
const STATE = join(ROOT, "reap-state.json");
const LOG = join(ROOT, "reap.log");

type State = Record<string, number>; // "<id>:<kind>" → first idle/stuck epoch ms; "seen" → last good listing

interface Instance {
  id: number | string;
  label?: string | null;
  actual_status?: string | null;
  gpu_util?: number | string | null;
  dph_total?: number | string | null;
}

function resolveBin(): string {
  if (process.env.VASTAI_BIN) return process.env.VASTAI_BIN;
  const shim = join(homedir(), ".local", "bin", "vastai");
  return existsSync(shim) ? shim : "vastai";
}

function vastEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "ALL_PROXY", "all_proxy"]) delete env[k];
  return env;
}

function log(line: string): void {
  const stamped = `${new Date().toISOString()} ${line}`;
  console.log(stamped);
  mkdirSync(ROOT, { recursive: true });
  appendFileSync(LOG, `${stamped}\n`);
}

function fail(msg: string): never {
  log(`ERROR ${msg}`);
  // a failed tick is a gap in observation: clear the clocks so none is carried across it
  try { writeState({}); } catch { /* the exit 1 below is the signal */ }
  console.error(`vast-reap: ${msg}`);
  process.exit(1);
}

function listInstances(bin: string): Instance[] {
  let exitCode: number;
  let out: string;
  let err: string;
  try {
    const r = Bun.spawnSync([bin, "show", "instances", "--raw"], { env: vastEnv(), timeout: 120_000 }); // a hung CLI is killed → non-zero → fail
    exitCode = r.exitCode;
    out = r.stdout.toString();
    err = r.stderr.toString();
  } catch (e) {
    fail(`spawn ${bin} failed: ${(e as Error).message}`);
  }
  if (exitCode !== 0) fail(`show instances exit ${exitCode}: ${err.trim().slice(0, 200)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    fail(`show instances: unparseable JSON: ${out.trim().slice(0, 200)}`);
  }
  if (!Array.isArray(parsed)) fail("show instances: expected JSON array");
  return parsed as Instance[];
}

function gpuUtil(v: Instance["gpu_util"]): number | null {
  // a percent as a number or a plain decimal string only: Number() reads false, [] and " " as 0, i.e. idle, and a
  // -1 "no data" sentinel is below any threshold (repos-a5tzm). Anything else is unknown, which is not idle.
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
  return n >= 0 && n <= 100 ? n : null;
}

type Kind = "keep" | "stuck" | "idle" | "busy";
function classify(inst: Instance): Kind {
  if (String(inst.label ?? "").toLowerCase().includes("keep")) return "keep"; // non-string label: never throws
  const s = inst.actual_status ?? "";
  if (s === "exited" || s === "stopped" || s === "offline") return "stuck";
  if (s !== "running") return "busy"; // loading/created/unknown: not known idle
  const u = gpuUtil(inst.gpu_util);
  return u !== null && u < IDLE_GPU_PCT ? "idle" : "busy";
}

function readState(): State {
  if (!existsSync(STATE)) return {};
  try {
    const s = JSON.parse(readFileSync(STATE, "utf8"));
    if (!s || typeof s !== "object" || Array.isArray(s)) return {}; // wrong shape: restart clocks
    // a gap (missed ticks, a failed listing, no record) restarts every clock: idle must be seen continuously
    const seen = (s as State).seen, now = Date.now();
    if (typeof seen !== "number" || !(seen <= now) || now - seen > 2 * TICK_MIN * 60_000) return {};
    return s as State;
  } catch {
    return {}; // corrupt state only restarts idle clocks — conservative
  }
}

function writeState(s: State): void {
  mkdirSync(ROOT, { recursive: true });
  const tmp = `${STATE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, STATE);
}

function main(): void {
  if (!Number.isFinite(WINDOW_MIN) || WINDOW_MIN <= 0) fail(`bad REAP_IDLE_MIN=${process.env.REAP_IDLE_MIN}`);
  if (!Number.isFinite(TICK_MIN) || TICK_MIN <= 0) fail(`bad REAP_TICK_MIN=${process.env.REAP_TICK_MIN}`);
  // the gap bridged is 2 ticks; it must fit inside the window, or a clock could span time nobody watched
  if (2 * TICK_MIN > WINDOW_MIN) fail(`REAP_TICK_MIN=${TICK_MIN} too large for REAP_IDLE_MIN=${WINDOW_MIN} (need 2*tick <= window)`);
  const bin = resolveBin();
  const instances = listInstances(bin);
  const prev = readState();
  const now = Date.now();
  const next: State = { seen: now };
  const counts: Record<Kind, number> = { keep: 0, stuck: 0, idle: 0, busy: 0 };
  const actions: string[] = [];
  let destroyFailed = false;

  for (const inst of instances) {
    const id = String(inst.id);
    if (!/^\d+$/.test(id)) { // vast ids are integers; anything else never reaches a destroy argv
      actions.push(`SKIP bad id ${JSON.stringify(inst.id)?.slice(0, 40)}`);
      continue;
    }
    const kind = classify(inst);
    counts[kind]++;
    if (kind === "keep" || kind === "busy") continue; // reset: not carried into next
    // Clock per id AND kind: a box restarted after hours "stuck" starts a fresh idle window instead of
    // inheriting the stuck clock and being destroyed on its first idle tick (#190 review).
    const key = `${id}:${kind}`;
    const p = prev[key];
    const since = typeof p === "number" && Number.isFinite(p) && p <= now ? p : now;
    next[key] = since;
    const mins = Math.floor((now - since) / 60_000);
    if (mins < WINDOW_MIN) continue;
    const dph = Number(inst.dph_total ?? 0).toFixed(3);
    const why = `${kind}(${inst.actual_status ?? "?"}) ${mins}m $${dph}/hr`;
    if (kind === "stuck") {
      actions.push(`STOPPED ${id} ${why} needs a human (may hold data; label "keep" or destroy by hand)`);
      continue;
    }
    if (!APPLY) {
      actions.push(`WOULD DESTROY ${id} ${why}`);
      continue;
    }
    let d: { exitCode: number | null; stderr: { toString(): string } };
    try {
      d = Bun.spawnSync([bin, "destroy", "instance", id], { env: vastEnv(), timeout: 120_000 });
    } catch (e) {
      d = { exitCode: null, stderr: { toString: () => `spawn failed: ${(e as Error).message}` } };
    }
    if (d.exitCode === 0) {
      actions.push(`DESTROYED ${id} ${why}`);
      delete next[key];
    } else {
      destroyFailed = true;
      actions.push(`DESTROY FAILED ${id} exit ${d.exitCode}: ${d.stderr.toString().trim().slice(0, 160)}`);
    }
  }

  writeState(next); // ids absent from the listing are pruned here
  const mode = APPLY ? "apply" : "dry-run";
  const summary = `tick ${mode} n=${instances.length} busy=${counts.busy} idle=${counts.idle} stuck=${counts.stuck} keep=${counts.keep} window=${WINDOW_MIN}m`;
  log(actions.length ? `${summary} | ${actions.join(" | ")}` : summary);
  if (destroyFailed) process.exit(1);
}

main();
