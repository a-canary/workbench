// Write-lane gate — DESIGN.md invariant 7.
//
// ONE shared check function; every enforcement point routes through it:
//   - hooks/pre-write-lane.sh (worker-shell PreToolUse hook, §4.3 rung 2)
//   - merge-gate / diff-review path (CLI: `bun src/policy/check.ts <path>...`)
// There is deliberately no second allowlist anywhere else in the repo.

import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export interface LaneOpts {
  /** ledger db to consult for human-gate approvals; missing file = no approvals */
  db?: string;
  /** home override (tests); default os.homedir() */
  home?: string;
  /** true when the write is the ledger itself via bookie (invariant 2) */
  viaBookie?: boolean;
  /** directory relative targets resolve against; default process.cwd(). Only
   *  honoured when it is itself in-lane. */
  base?: string;
  /** the final component may be acted on itself (mv/ln/cp onto a symlink):
   *  the target must pass both with and without following it */
  noFollow?: boolean;
  /** the seat doing the write (WAKER_SEAT); when set, ownership.tsv is enforced */
  seat?: string;
  /** path to ownership.tsv; default ~/vault/director/ownership.tsv (repos-ztdrt) */
  ownershipMap?: string;
}

export type LaneVerdict = { ok: true } | { ok: false; reason: string };

// The lane targets. The ledger is one too but bookie-only, so it is not
// a plain path prefix — see checkWritePath.
const ALLOW_PREFIXES = [
  "~/repos/**",
  // Workers are dispatched into ~/worktrees/<repo>-<task>/ and must be able to
  // write into the worktree they were assigned. DESIGN.md §4.3 states the default
  // lane as "repo+worktree paths only" (`["<repo>/**", "<worktree>/**"]`) — the
  // omission here blocked every worktree task needing to write an ADR/SPEC/CHOICES.
  "~/worktrees/**",
  "/tmp/**",
  "~/vault/ke/**",
  "~/vault/director/**",
  // Agent homes: one folder per long-running agent, ~/vault/agents/<name>/ (operator ruling
  // 2026-11-14, repos-l1tt): brief, seat file, drafts. Project state stays in beads.
  "~/vault/agents/**",
  // ~/trash: the retire/GC destination (operator ruling arc-ypp, 2026-10-30).
  // Move-in only by RULE (GLOBAL-RULES write lane) — this prefix check cannot tell a move from a write.
  "~/trash/**",
];
export const ALLOWLIST_DISPLAY = [...ALLOW_PREFIXES, "ledger-via-bookie"];

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

/**
 * `~otheruser/...` — a real shell expands this to that user's home, which is
 * out of lane. The gate does not know other users' homes, so it cannot resolve
 * it: fail-CLOSED, same as an unexpanded variable. (Plain `~`/`~/` is handled
 * by expandHome and stays allowed.)
 */
function hasForeignTilde(p: string): boolean {
  return p.startsWith("~") && p !== "~" && !p.startsWith("~/");
}

/**
 * A target still carrying shell syntax the gate cannot evaluate: a variable
 * (`$HOME`, `${FOO}`), a command substitution (`$(...)`, backticks), or a bare
 * `$` left behind when an extractor stopped at a brace. Any `$` or backtick at
 * all is unresolvable — matching only `$`+letter let `${HOME}/bin/a` through as
 * a plain relative path, which then resolved clean against the in-lane cwd.
 */
function hasUnexpandedVar(p: string): boolean {
  return /[$`]/.test(p);
}

/**
 * Absolute form of a target, or null when it cannot be resolved.
 *
 * Relative targets resolve against `base` — but only a caller that knows its own
 * base is in-lane may supply one. An unexpanded `$HOME`/`$VAR` is unresolvable at
 * any base (the gate sees the literal the shell never expanded), so it is always
 * null. Invariant 7 is fail-CLOSED: unresolvable means blocked, never "assume ok".
 */
function toAbs(target: string, home: string, base?: string): string | null {
  if (hasUnexpandedVar(target) || hasForeignTilde(target)) return null;
  const e = expandHome(target, home);
  // Not normalised: `..` must be applied after symlinks are followed (canon).
  if (isAbsolute(e)) return e;
  return base === undefined ? null : `${base}/${e}`;
}

/**
 * Physical form of an absolute path, as the kernel would walk it. ~/repos etc.
 * are symlinks into /mnt/fast, so both sides of every lane comparison go
 * through this (repos-w2vvr.1). Component walk over a real prefix: `..` is the
 * real parent (never a textual collapse past a symlink), a symlink (dangling or
 * not) splices its target in front of the remaining components, and a missing
 * component is appended as-is. Throws past 40 links: the caller fails closed.
 */
function canon(abs: string): string {
  let comps = abs.split("/");
  let real = "/";
  let links = 0;
  while (comps.length > 0) {
    const c = comps.shift() as string;
    if (c === "" || c === ".") continue;
    if (c === "..") {
      real = dirname(real);
      continue;
    }
    const next = join(real, c);
    // procfs magic links (/proc/self/cwd, /dev/fd -> /proc/self/fd) resolve
    // as the checker process, not the shell: any walk into /proc is
    // unresolvable, so the caller blocks.
    if (next === "/proc" || next.startsWith("/proc/")) throw new Error(`procfs path ${next}`);
    let isLink = false;
    try {
      isLink = lstatSync(next).isSymbolicLink();
    } catch (e) {
      // missing: nothing beyond exists, keep walking textually. Any other
      // error (EACCES, ELOOP...) is unresolvable: rethrow, the caller blocks.
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
    }
    if (isLink) {
      if (++links > 40) throw new Error(`symlink chain too deep at ${next}`);
      const t = readlinkSync(next);
      if (t.startsWith("/")) real = "/";
      comps = [...t.split("/"), ...comps];
      continue;
    }
    real = next;
  }
  return real;
}

/** canon, or null when the path cannot be resolved (callers fail closed). */
function safeCanon(p: string | null): string | null {
  try {
    return p === null ? null : canon(p);
  } catch {
    return null;
  }
}

/** Parent canonicalised, last component kept as-is (the link itself). */
function canonNoFollow(p: string | null): string | null {
  if (p === null) return null;
  const parts = p.split("/").filter((c) => c !== "" && c !== ".");
  const last = parts[parts.length - 1];
  if (last === undefined || last === "..") return safeCanon(p);
  const parent = safeCanon("/" + parts.slice(0, -1).join("/"));
  return parent === null ? null : join(parent, last);
}

/** Boundary-safe prefix match: /a/b matches /a/b and /a/b/c, not /a/bc. */
function underPrefix(abs: string, prefixAbs: string): boolean {
  const p = prefixAbs.endsWith("/") ? prefixAbs : prefixAbs + "/";
  return abs === prefixAbs || abs.startsWith(p);
}

/**
 * Fold `lane-approve <abs-prefix>` / `lane-revoke <abs-prefix>` tokens out of
 * human-gate note events, in seq order — later events win (revoke is how an
 * unlock expires). Returns the surviving approved prefixes.
 */
function approvedPrefixes(dbPath: string, home: string): { prefixes: string[]; error?: string } {
  if (!existsSync(dbPath)) return { prefixes: [] };
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch (e) {
    return { prefixes: [], error: oneLine(e) };
  }
  const live = new Set<string>();
  try {
    const rows = db
      .query<{ p: string | null }, []>(
        "SELECT payload_md AS p FROM issue_events WHERE kind='note' AND (payload_md LIKE '%lane-approve%' OR payload_md LIKE '%lane-revoke%') ORDER BY seq",
      )
      .all();
    for (const r of rows) {
      if (!r.p) continue;
      for (const m of r.p.matchAll(/lane-(approve|revoke)\s+(\S+)/g)) {
        const prefix = resolve(expandHome(m[2], home));
        if (m[1] === "approve" && tooBroad(prefix, home)) continue; // never unlocked by a ledger note
        if (m[1] === "approve") live.add(prefix);
        else live.delete(prefix);
      }
    }
  } catch (e) {
    return { prefixes: [], error: oneLine(e) };
  } finally {
    db.close();
  }
  return { prefixes: [...live] };
}

// An approval is recorded by the agent itself (owner ruling 2026-12-15), so its breadth is capped here: /, a top-level
// dir (/etc, /usr), ~ and anything above ~ would turn the gate off, and are ignored. ponytail: breadth only; checking
// the citation or the event author is repos-hut6f.
function tooBroad(prefix: string, home: string): boolean {
  if (prefix.split("/").filter(Boolean).length < 2) return true;
  // home as written and as resolved: either one may be the path a link lands on
  return [resolve(home), safeCanon(resolve(home))].some((h) => h !== null && (prefix === h || h.startsWith(prefix + "/")));
}

// Hard deny for approvals (repos-sjtnv, counsel 2026-12-16): the gate's own enforcement surface (~/.claude/settings*.json,
// ~/.claude/hooks/) and ~/.ssh are never unlocked by a lane-approve, with no "operator-written" exception, because the
// event author is agent-writable text. The operator edits them by hand. Judged on the textual and the resolved path, and
// a write to a dir that holds one of them (mv/rm/cp onto ~/.claude) is denied too. ~/.claude/projects stays unlockable.
function approvalDenied(paths: string[], home: string): boolean {
  const at = (sub: string) =>
    [resolve(home), safeCanon(resolve(home))]
      .flatMap((h) => (h === null ? [] : [join(h, sub), safeCanon(join(h, sub))]))
      .filter((r): r is string => r !== null);
  const holds = (p: string, r: string) => r === p || r.startsWith(p + "/");
  return paths.some((p) =>
    [...at(".claude/hooks"), ...at(".ssh")].some((r) => holds(p, r) || underPrefix(p, r)) ||
    at(".claude").some((c) => holds(p, c) || (dirname(p) === c && /^settings.*\.json$/.test(basename(p)))));
}

function oneLine(e: unknown): string {
  return String(e instanceof Error ? e.message : e).replace(/\s+/g, " ").trim();
}

/** Allowlist prefix match, plus any live `lane-approve` human-gate unlock. */
function inLane(abs: string, home: string, opts: LaneOpts, ledger?: { error?: string }): boolean {
  for (const p of ALLOW_PREFIXES) {
    const prefixAbs = toAbs(p.replace(/\/\*+$/, ""), home);
    const real = safeCanon(prefixAbs);
    if (real !== null && underPrefix(abs, real)) return true;
  }
  if (opts.db) {
    const { prefixes, error } = approvedPrefixes(opts.db, home);
    if (error && ledger) ledger.error = error;
    for (const prefix of prefixes) {
      const real = safeCanon(prefix);
      // cap the resolved path too: an approved link to / or /etc (made before or after the note) must not unlock it
      if (real !== null && !tooBroad(real, home) && underPrefix(abs, real)) return true;
    }
  }
  return false;
}

export function checkWritePath(target: string, opts: LaneOpts = {}): LaneVerdict {
  if (opts.noFollow) {
    const followed = checkWritePath(target, { ...opts, noFollow: false });
    if (!followed.ok) return followed;
    return checkOne(target, opts, true);
  }
  return checkOne(target, opts, false);
}

function checkOne(target: string, opts: LaneOpts, noFollow: boolean): LaneVerdict {
  const home = opts.home ?? homedir();

  // A relative target is only as trustworthy as the directory it resolves
  // against. A dispatched worker's cwd IS its worktree, so `> notes.txt` is
  // genuinely in-lane; but if cwd is out-of-lane, resolving against it would
  // manufacture an in-lane-looking path. So: resolve against cwd only when cwd
  // itself passes the lane check.
  const base = opts.base ?? process.cwd();
  const baseAbs = safeCanon(toAbs(base, home));
  const baseInLane = baseAbs !== null && inLane(baseAbs, home, opts);
  const rawAbs = toAbs(target, home, baseInLane ? baseAbs : undefined);
  const abs = noFollow ? canonNoFollow(rawAbs) : safeCanon(rawAbs);
  if (abs === null) {
    // An unresolvable target is usually an in-lane write the gate cannot read: lead with the rewrite.
    const [why, fix] = hasUnexpandedVar(target)
      ? ["it still carries unexpanded shell syntax ($ or backtick), which the gate cannot resolve",
        "If it is in the lane, rewrite it: spell the path out literally, or assign it once as VAR=/abs/path earlier in this command (not from $(...), a loop or a second assignment). Only for a path outside the lane: "]
      : hasForeignTilde(target)
      ? ["it is a ~user path, whose home the gate cannot resolve", ""]
      : rawAbs !== null
      ? ["it cannot be resolved (symlink chain too deep or unreadable)", ""]
      : [`it is relative and the directory it would resolve against (${base}) is itself outside the lane`,
        "If it is in the lane, rewrite it as an absolute path. Only for a path outside the lane: "];
    return {
      ok: false,
      reason: `write-lane violation: ${target} cannot be resolved to an in-lane path — ${why}. ${fix}` + allowlistHint(),
    };
  }

  // The ledger (a lane target) is bookie-only — invariant 2. Protected:
  // the canonical ~/vault/ledger.db plus whatever db this check was told to
  // consult (--db / LEDGER_DB). Any other .db follows the plain allowlist.
  const consultedDb = opts.db ? safeCanon(resolve(expandHome(opts.db, home))) : undefined;
  const ledger = safeCanon(join(home, "vault", "ledger.db"));
  if (ledger === null || consultedDb === null) {
    return { ok: false, reason: `write-lane violation: the ledger path cannot be resolved, so ${abs} cannot be told apart from it. ` + allowlistHint() };
  }
  if (abs === ledger || abs === consultedDb) {
    if (opts.viaBookie) return { ok: true };
    return {
      ok: false,
      reason: `write-lane violation: ${abs} is the ledger — writes are bookie-only (invariant 2). ` + allowlistHint(),
    };
  }

  // rawAbs is non-null whenever abs is; resolve() is its textual form, `..` collapsed
  if (opts.db && approvalDenied([resolve(rawAbs as string), abs], home) && !inLane(abs, home, { ...opts, db: undefined })) {
    return {
      ok: false,
      reason: `write-lane violation: ${abs} is ~/.claude settings or hooks, or ~/.ssh, which a lane-approve never unlocks (repos-sjtnv). The operator edits it by hand.`,
    };
  }

  const laneErr: { error?: string } = {};
  if (!inLane(abs, home, opts, laneErr)) {
    if (laneErr.error && opts.db) {
      return {
        ok: false,
        reason: `write-lane violation: ${abs} is outside the write-lane allowlist, and the approvals ledger ${resolve(expandHome(opts.db, home))} is unreadable (${laneErr.error}), so no lane-approve unlock can apply. Restore the ledger by hand (operator), then retry.`,
      };
    }
    return {
      ok: false,
      reason: `write-lane violation: ${abs} is outside the write-lane allowlist [${ALLOWLIST_DISPLAY.join(", ")}]. ` + allowlistHint(),
    };
  }

  // Seat-aware ownership check (repos-ztdrt). Only applies to paths under ~/repos.
  if (opts.seat) {
    const ownerV = checkOwnership(abs, home, opts.seat, opts.ownershipMap);
    if (!ownerV.ok) return ownerV;
  }

  return { ok: true };
}

// --- seat-aware ownership (repos-ztdrt) ---
// ownership.tsv: repo path prefix (relative to ~/repos) <TAB> owning seat.
// A seat may not write to a path owned by another seat. No seat (operator) passes.

function checkOwnership(abs: string, home: string, seat: string, mapPath?: string): LaneVerdict {
  const map = mapPath ?? join(home, "vault", "director", "ownership.tsv");
  let text: string;
  try {
    text = readFileSync(map, "utf8");
  } catch (e) {
    // no map = no ownership rules; any other error (EACCES, EISDIR...) must not switch enforcement off
    if ((e as { code?: string }).code === "ENOENT") return { ok: true };
    return { ok: false, reason: `ownership check: ${map} cannot be read (${oneLine(e)}), so ${abs} cannot be checked. ` + allowlistHint() };
  }

  // Resolve the path relative to ~/repos to match against the map's prefixes.
  const reposDir = safeCanon(join(home, "repos"));
  if (reposDir === null) {
    return { ok: false, reason: `ownership check: ~/repos cannot be resolved, so ${abs} cannot be checked. ` + allowlistHint() };
  }
  if (!abs.startsWith(reposDir + "/") && abs !== reposDir) return { ok: true }; // not under ~/repos
  const rel = abs === reposDir ? "" : abs.slice(reposDir.length + 1); // strip ~/repos/

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const tab = trimmed.indexOf("\t");
    if (tab < 0) continue;
    const prefix = trimmed.slice(0, tab);
    const owner = trimmed.slice(tab + 1).trim();

    // Boundary-safe: "rd-director/bin/jobs" (or "…/jobs/") covers itself and its subpaths, not "…/jobs-backup".
    // A write whose target is a directory that holds an owned path (cp/mv/ln into it, canon drops the trailing /)
    // can land on that path too, so it is blocked as well.
    const p = prefix.replace(/\/+$/, "");
    if (!p || owner === seat) continue;
    const covers = rel === p || rel.startsWith(p + "/");
    const holds = rel === "" || p.startsWith(rel + "/");
    if (covers || holds) {
      return {
        ok: false,
        reason: `ownership violation: ${rel || "~/repos"} ${covers ? "is" : "holds"} ${p} owned by ${owner}, you are ${seat}. ` +
          `File a bead for ${owner} (bd create ... --assignee ${owner}) with the change you want and why; do not edit it yourself. ` +
          `Org chart: ~/vault/director/org-chart.md`,
      };
    }
  }
  return { ok: true };
}

function allowlistHint(): string {
  // Owner ruling 2026-12-15 (Orca item 4): the agent records the owner's plain-words ok itself, citing where it came from.
  return 'To unlock, get the owner\'s ok in plain words (an Orca item, a /decide card, a chat reply), ' +
    'then record it yourself: ledger event kind=note, payload "lane-approve <prefix> (owner ok: <where the ok came from>)". ' +
    'Keep the prefix as narrow as the work: /, a top-level dir, ~ and its parents are never unlocked.';
}

// --- CLI: the merge-gate / diff-review entry point.
// `bun src/policy/check.ts [--db <ledger>] [--base <dir>] <target>...`
//   → exit 0 all ok, 1 any rejected.
// Relative targets resolve against --base (default cwd), and only if that dir is
// itself in-lane: a merge-gate passing a `git diff --name-only` list runs
// `--base <repo-root>`.

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let db: string | undefined;
  let base: string | undefined;
  let noFollow = false;
  let seat: string | undefined;
  let ownershipMap: string | undefined;
  const targets: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--") { targets.push(...argv.slice(i + 1)); break; } // after --, a target named like a flag is a target
    else if (argv[i] === "--db") db = argv[++i];
    else if (argv[i] === "--base") base = argv[++i];
    else if (argv[i] === "--nofollow") noFollow = true;
    else if (argv[i] === "--seat") seat = argv[++i];
    else if (argv[i] === "--ownership-map") ownershipMap = argv[++i];
    else targets.push(argv[i]);
  }
  if (targets.length === 0) {
    console.error("usage: bun src/policy/check.ts [--db <ledger>] [--base <dir>] [--seat <seat>] [--ownership-map <tsv>] <target>...");
    process.exit(2);
  }
  let failed = false;
  for (const t of targets) {
    const v = checkWritePath(t, { db, base, seat, ownershipMap, noFollow });
    if (!v.ok) {
      console.error(`LANE_BLOCKED ${t}: ${v.reason}`);
      failed = true;
    }
  }
  process.exit(failed ? 1 : 0);
}
