// TDD for the write-lane gate (DESIGN.md invariant 7).
// One shared check function; every caller (PreToolUse hook, merge-gate CLI) routes through it.

import { test, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { checkWritePath, ALLOWLIST_DISPLAY } from "./check";
import { writeFileSync } from "node:fs";

// home is a pure string the check resolves against — it must NOT exist under
// /tmp, or every "out-of-lane" path would fall in the real /tmp lane.
let home: string;
let sandbox: string; // real dir for temp ledger db files (in-lane /tmp)

beforeEach(() => {
  home = `/home/lane-check-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  sandbox = mkdtempSync(join(tmpdir(), "lane-check-"));
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

function ledgerWith(events: string[]): string {
  const dbPath = join(sandbox, "test-ledger.db");
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE issue_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    issue_id TEXT NOT NULL,
    ts INTEGER NOT NULL DEFAULT (strftime('%s','now')),
    agent TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_md TEXT
  )`);
  const ins = db.query("INSERT INTO issue_events (issue_id, agent, kind, payload_md) VALUES (?,?,?,?)");
  for (const p of events) ins.run("lane-gate-test", "captain", "note", p);
  db.close();
  return dbPath;
}

// --- acceptance 1: out-of-lane rejected, error names the allowlist ---

test("rejects ~/bin write and names the full allowlist in the reason", () => {
  const v = checkWritePath("~/bin/x", { home });
  expect(v.ok).toBe(false);
  if (!v.ok) {
    for (const entry of ALLOWLIST_DISPLAY) expect(v.reason).toContain(entry);
  }
});

test("rejects ~/scratch write", () => {
  expect(checkWritePath("~/scratch/x", { home }).ok).toBe(false);
});

test("rejects other vault subtrees (vault/notes is not vault/ke or vault/director)", () => {
  expect(checkWritePath("~/vault/notes/x.md", { home }).ok).toBe(false);
});

// --- acceptance 2: all allowed targets pass unimpeded ---

test("allows ~/repos/**", () => {
  expect(checkWritePath("~/repos/arc-director/src/a.ts", { home }).ok).toBe(true);
});

test("allows /tmp/**", () => {
  expect(checkWritePath("/tmp/whatever/deep/file", { home }).ok).toBe(true);
});

test("allows ~/vault/ke/**", () => {
  expect(checkWritePath("~/vault/ke/arc-director/note.md", { home }).ok).toBe(true);
});

test("allows agent homes ~/vault/agents/** (repos-l1tt)", () => {
  expect(checkWritePath("~/vault/agents/agents-stack-lead/brief.md", { home }).ok).toBe(true);
  expect(checkWritePath("~/vault/agentsx/a.md", { home }).ok).toBe(false);
});

test("allows ~/vault/director/**", () => {
  expect(checkWritePath("~/vault/director/memory.md", { home }).ok).toBe(true);
});

test("allows ~/trash/** (arc-ypp) but not a sibling prefix", () => {
  expect(checkWritePath("~/trash/1793400000_foo-20261031/reason.md", { home }).ok).toBe(true);
  expect(checkWritePath("~/trash", { home }).ok).toBe(true); // `mv x ~/trash`
  expect(checkWritePath("~/trashy/x", { home }).ok).toBe(false);
  expect(checkWritePath("~/trash/../.bashrc", { home }).ok).toBe(false);
});

// A worker is dispatched into ~/worktrees/<repo>-<task>/ and must be able to write
// docs (ADR, SPEC, CHOICES) into its own assigned worktree. DESIGN.md §4.3 states
// the default lane as "repo+worktree paths only" (`["<repo>/**", "<worktree>/**"]`);
// omitting it blocked every worktree task that needed to write a file.
test("allows ~/worktrees/**", () => {
  expect(checkWritePath("~/worktrees/arc-agents-some-task/docs/adr/0002-x.md", { home }).ok).toBe(true);
});

test("ledger db passes only via bookie (invariant 2)", () => {
  const ledger = join(home, "vault", "ledger.db"); // string check only; no fs needed
  expect(checkWritePath(ledger, { home, viaBookie: true }).ok).toBe(true);
  const direct = checkWritePath(ledger, { home });
  expect(direct.ok).toBe(false);
  if (!direct.ok) expect(direct.reason).toMatch(/bookie/i);
});

test("a non-ledger .db in an allowed lane (~/vault/director) passes without viaBookie", () => {
  expect(checkWritePath(join(home, "vault", "director", "scratch.db"), { home }).ok).toBe(true);
});

// --- acceptance 3: human-gate approval event unlocks a path; without it, still rejected ---

test("human-gate lane-approve event unlocks the approved prefix", () => {
  const db = ledgerWith([`lane-approve ${join(home, "scratch")}`]);
  expect(checkWritePath("~/scratch/x", { home, db }).ok).toBe(true);
});

test("a lane-approve note with a trailing owner-ok citation unlocks the prefix", () => {
  const db = ledgerWith([`lane-approve ${join(home, "scratch")}/ (owner ok: Orca item 4 e32/e36)`]);
  expect(checkWritePath("~/scratch/x", { home, db }).ok).toBe(true);
  expect(checkWritePath("~/scratchy/x", { home, db }).ok).toBe(false);
});

test("the block message says to write in the lane or ask the owner, never to self-approve (repos-0q9n8 A)", () => {
  const v = checkWritePath("~/scratch/x", { home, db: ledgerWith([]) });
  expect(v.ok).toBe(false);
  expect(v.reason).toMatch(/Write inside your lane instead \(an absolute path\)/);
  expect(v.reason).toMatch(/ask the owner via a \/decide card/);
  expect(v.reason).toMatch(/Never approve yourself: record lane-approve only after the owner answers ok, citing that card/);
  expect(v.reason).not.toMatch(/then record it yourself|kind=note|owner ok: /);
});

test("no approval event: out-of-lane path still rejected even with a db present", () => {
  const db = ledgerWith(["some unrelated note"]);
  const v = checkWritePath("~/scratch/x", { home, db });
  expect(v.ok).toBe(false);
});

test("approval is prefix-boundary safe: approving ~/bin does not unlock ~/binary", () => {
  const db = ledgerWith([`lane-approve ${join(home, "bin")}`]);
  expect(checkWritePath("~/bin/x", { home, db }).ok).toBe(true);
  expect(checkWritePath("~/binary/x", { home, db }).ok).toBe(false);
});

test("approval for an exact file path unlocks only that file", () => {
  const target = join(home, "agents", "one.md");
  const db = ledgerWith([`lane-approve ${target}`]);
  expect(checkWritePath(target, { home, db }).ok).toBe(true);
  expect(checkWritePath(join(home, "agents", "two.md"), { home, db }).ok).toBe(false);
});

test("lane-revoke expires a prior lane-approve (seq order, later wins)", () => {
  const prefix = join(home, "scratch");
  const db = ledgerWith([`lane-approve ${prefix}`, `lane-revoke ${prefix}`]);
  expect(checkWritePath("~/scratch/x", { home, db }).ok).toBe(false);
});

test("a re-approve after revoke unlocks again", () => {
  const prefix = join(home, "scratch");
  const db = ledgerWith([`lane-revoke ${prefix}`, `lane-approve ${prefix}`]);
  expect(checkWritePath("~/scratch/x", { home, db }).ok).toBe(true);
});

test("the consulted --db ledger itself is bookie-only even outside ~/vault", () => {
  const db = ledgerWith([]); // temp db under /tmp lane — still bookie-only as consulted ledger
  expect(checkWritePath(db, { home, db }).ok).toBe(false);
  expect(checkWritePath(db, { home, db, viaBookie: true }).ok).toBe(true);
});

// --- fail-closed: a target the gate cannot resolve is not in-lane ---
// cwd is the in-lane worktree, so resolving these against it would pass an
// out-of-lane write (invariant 7 is fail-CLOSED, not fail-open).

test("rejects a target carrying an unexpanded shell variable", () => {
  const v = checkWritePath("$HOME/bin/x", { home, base: "/tmp/worker" });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("unexpanded shell syntax");
});

test("an unexpanded variable is not unlockable by a lane-approve either", () => {
  const db = ledgerWith([`lane-approve ${home}/bin`]);
  expect(checkWritePath("$HOME/bin/x", { home, db, base: "/tmp/worker" }).ok).toBe(false);
});

test("a relative target resolves against an in-lane base and is allowed", () => {
  // a dispatched worker's cwd IS its worktree — `> notes.txt` is genuinely in-lane
  expect(checkWritePath("notes.txt", { home, base: "/tmp/worker" }).ok).toBe(true);
});

test("a relative target escaping an in-lane base is still rejected", () => {
  // ../../.. climbs above /tmp entirely, so the resolved path is out of lane
  const v = checkWritePath("../../../etc/passwd", { home, base: "/tmp/worker/sub" });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("outside the write-lane allowlist");
});

test("a relative target is rejected when the base itself is out of lane", () => {
  const v = checkWritePath("notes.txt", { home, base: `${home}/bin` });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("outside the lane");
});

test("brace and command-substitution forms are unresolvable too", () => {
  const H = "$" + "{HOME}";
  const sub = "$" + "(echo x)";
  const tick = "`" + "echo x" + "`";
  for (const t of [`${H}/bin/x`, `${sub}/bin/x`, `${tick}/bin/x`]) {
    const v = checkWritePath(t, { home, base: "/tmp/worker" });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain("unexpanded shell syntax");
  }
});

test("a ~user path is unresolvable (another user's home is not ours to guess)", () => {
  const v = checkWritePath("~someuser/bin/x", { home, base: "/tmp/worker" });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("~user path");
});

// --- acceptance 4: one shared function — hook + CLI import this module ---
// Structural: hooks/pre-write-lane.sh shells out to `bun src/policy/check.ts`;
// there is no second allowlist implementation anywhere in the repo.
test("no duplicate allowlist literals outside check.ts", async () => {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(
    "grep", ["-rln", "vault/director", "--include=*.sh", "--include=*.json", "."],
    { cwd: new URL("..", import.meta.url).pathname, encoding: "utf8" },
  );
  // .claude/settings.json must not restate the allowlist; neither may any hook script.
  expect(r.stdout.trim()).toBe("");
});

// --- seat-aware ownership (repos-ztdrt) ---
// ownership.tsv maps repo path prefixes (relative to ~/repos) to the one seat
// allowed to change them. Enforced at write time, not just commit time.

function makeOwnershipMap(path: string, entries: string[]): void {
  writeFileSync(path, entries.join("\n") + "\n");
}

test("seat can write to its own owned path", () => {
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["rd-director/bin/jobs\tinference-lead"]);
  const v = checkWritePath("~/repos/rd-director/bin/jobs", {
    home,
    seat: "inference-lead",
    ownershipMap: map,
  });
  expect(v.ok).toBe(true);
});

test("seat cannot write to another seat's owned path", () => {
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["rd-director/bin/jobs\tinference-lead"]);
  const v = checkWritePath("~/repos/rd-director/bin/jobs", {
    home,
    seat: "ml-rnd-lead",
    ownershipMap: map,
  });
  expect(v.ok).toBe(false);
  if (!v.ok) {
    expect(v.reason).toContain("inference-lead");
    expect(v.reason).toContain("ml-rnd-lead");
  }
});

test("seat can write to unowned in-lane path", () => {
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["rd-director/bin/jobs\tinference-lead"]);
  const v = checkWritePath("~/repos/arc-skills/some-file.md", {
    home,
    seat: "agents-lead",
    ownershipMap: map,
  });
  expect(v.ok).toBe(true);
});

test("no seat (operator) can write anywhere in-lane", () => {
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["rd-director/bin/jobs\tinference-lead"]);
  const v = checkWritePath("~/repos/rd-director/bin/jobs", {
    home,
    ownershipMap: map,
  });
  expect(v.ok).toBe(true);
});

test("ownership block names the owning seat and suggests filing a bead", () => {
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["rd-director/bin/jobs\tinference-lead"]);
  const v = checkWritePath("~/repos/rd-director/bin/jobs", {
    home,
    seat: "agents-lead",
    ownershipMap: map,
  });
  expect(v.ok).toBe(false);
  if (!v.ok) {
    expect(v.reason).toContain("inference-lead");
    expect(v.reason).toMatch(/bead/i);
  }
});

test("ownership check does not apply outside ~/repos", () => {
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["director/scripts/foo.sh\tagents-lead"]);
  // ~/vault/director/scripts/foo.sh is in-lane but not under ~/repos, so ownership doesn't apply
  const v = checkWritePath("~/vault/director/scripts/foo.sh", {
    home,
    seat: "trading-lead",
    ownershipMap: map,
  });
  expect(v.ok).toBe(true);
});

test("ownership map prefix is boundary-safe (rd-director/bin/jobs does not block rd-director/bin/jobs-backup)", () => {
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["rd-director/bin/jobs\tinference-lead"]);
  const v = checkWritePath("~/repos/rd-director/bin/jobs-backup", {
    home,
    seat: "ml-rnd-lead",
    ownershipMap: map,
  });
  expect(v.ok).toBe(true);
});

test("ownership map prefix matches subpaths (rd-director/jobs/local-v100/ blocks rd-director/jobs/local-v100/foo)", () => {
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["rd-director/jobs/local-v100/\tinference-lead"]);
  const v = checkWritePath("~/repos/rd-director/jobs/local-v100/foo.yaml", {
    home,
    seat: "ml-rnd-lead",
    ownershipMap: map,
  });
  expect(v.ok).toBe(false);
});

test("directory-prefix owner can write to subpaths", () => {
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["rd-director/jobs/local-v100/\tinference-lead"]);
  const v = checkWritePath("~/repos/rd-director/jobs/local-v100/foo.yaml", {
    home,
    seat: "inference-lead",
    ownershipMap: map,
  });
  expect(v.ok).toBe(true);
});

// --- repos-w2vvr.1: lane prefixes and targets are compared as real paths ---
test("cwd under the real path of a symlinked lane dir allows a relative write", () => {
  // The real target must sit outside every lane (not /tmp) for this to prove
  // anything; /usr/share exists everywhere and is only resolved, never written.
  const h = join(sandbox, "home");
  const real = "/usr/share";
  mkdirSync(h);
  symlinkSync(real, join(h, "repos"));
  const outside = `/opt/lane-check-${Date.now()}`;
  expect(checkWritePath("a.txt", { home: h, base: join(real, "doc") }).ok).toBe(true);
  expect(checkWritePath(join(real, "doc", "new", "b.txt"), { home: h, base: outside }).ok).toBe(true);
  // control: without the symlink the same real path is out of lane
  expect(checkWritePath(join(real, "doc", "b.txt"), { home, base: outside }).ok).toBe(false);
});

test("an in-lane symlink pointing out of lane stays blocked", () => {
  const h = join(sandbox, "home");
  mkdirSync(join(h, "repos", "proj"), { recursive: true });
  symlinkSync("/etc", join(h, "repos", "proj", "esc"));
  symlinkSync("/etc/lane-check-dangling", join(h, "repos", "proj", "dang"));
  for (const t of [join(h, "repos/proj/esc/x"), join(h, "repos/proj/dang")]) {
    const v = checkWritePath(t, { home: h, base: join(h, "repos", "proj") });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain("outside the write-lane allowlist");
  }
});

test("canon: a symlink chain past the depth limit is blocked", () => {
  const h = join(sandbox, "home");
  mkdirSync(join(h, "repos"), { recursive: true });
  const dir = join(h, "repos");
  // 45 links, last one dangling in-lane: unresolvable, so fail closed
  for (let i = 0; i < 45; i++) symlinkSync(join(dir, `l${i + 1}`), join(dir, `l${i}`));
  const v = checkWritePath(join(dir, "l0"), { home: h, base: dir });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("symlink chain too deep or unreadable");
});

test("canon: a nonexistent tail under an existing symlinked dir resolves via the link", () => {
  const h = join(sandbox, "home");
  mkdirSync(join(h, "repos"), { recursive: true });
  symlinkSync("/usr/share", join(h, "repos", "s"));
  // in lane via ~/repos only if canon keeps the missing tail after realpath of the link
  const db = ledgerWith(["lane-approve /usr/share/doc"]);
  expect(checkWritePath(join(h, "repos/s/doc/no/such/file"), { home: h, db }).ok).toBe(true);
  expect(checkWritePath(join(h, "repos/s/no/such/file"), { home: h }).ok).toBe(false);
});

test("canon: an out-of-lane base is ignored for relative targets", () => {
  const v = checkWritePath("a.txt", { home, base: "/usr/share" });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("outside the lane");
});

// --- each canonicalised side, pinned (fails if that canon() call is removed) ---
test("canon: the ledger by its real path is still the ledger when ~/vault is a symlink", () => {
  const h = join(sandbox, "home");
  const realVault = join(sandbox, "realvault");
  mkdirSync(h);
  mkdirSync(realVault);
  symlinkSync(realVault, join(h, "vault"));
  const real = join(realVault, "ledger.db");
  const v = checkWritePath(real, { home: h });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("is the ledger");
  // consulted --db given by its symlinked path, written by the real path
  const other = join(realVault, "other.db");
  const w = checkWritePath(other, { home: h, db: join(h, "vault", "other.db") });
  expect(w.ok).toBe(false);
  if (!w.ok) expect(w.reason).toContain("is the ledger");
});

test("canon: a lane-approve via a symlinked path covers the real path, and vice versa", () => {
  const link = join(sandbox, "share-link");
  symlinkSync("/usr/share", link);
  const viaLink = ledgerWith([`lane-approve ${link}`]);
  expect(checkWritePath("/usr/share/doc/x", { home, db: viaLink }).ok).toBe(true);
  rmSync(join(sandbox, "test-ledger.db"));
  const viaReal = ledgerWith(["lane-approve /usr/share"]);
  expect(checkWritePath(join(link, "doc", "x"), { home, db: viaReal }).ok).toBe(true);
});

test("canon: ownership applies to a real path when ~/repos is a symlink", () => {
  const h = join(sandbox, "home");
  mkdirSync(h);
  symlinkSync("/usr/share", join(h, "repos"));
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["doc/\tinference-lead"]);
  const v = checkWritePath("/usr/share/doc/x", { home: h, seat: "ml-rnd-lead", ownershipMap: map });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("ownership violation");
});

// --- canon walks components: `..` after a symlink is the kernel's `..` ---
// /usr/share/doc is an existing real dir outside every lane; it is only
// resolved, never written. Out-of-lane fixtures cannot live under /tmp (a lane).
test("canon: a link target holding a/../b where a is a symlink is followed, not collapsed", () => {
  const h = join(sandbox, "home");
  const lane = join(h, "repos");
  mkdirSync(lane, { recursive: true });
  symlinkSync("/usr/share/doc", join(lane, "a"));
  symlinkSync("a/../b", join(lane, "link"));
  // kernel: a -> /usr/share/doc, .. -> /usr/share, b -> /usr/share/b (out of lane)
  const v = checkWritePath(join(lane, "link"), { home: h, base: lane });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("/usr/share/b");
});

test("canon: lane/link/../x where link points out of lane is blocked", () => {
  const h = join(sandbox, "home");
  const lane = join(h, "repos");
  mkdirSync(lane, { recursive: true });
  symlinkSync("/usr/share/doc", join(lane, "link"));
  const v = checkWritePath(`${lane}/link/../x`, { home: h, base: lane });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("/usr/share/x");
  // relative form through an in-lane base, too
  expect(checkWritePath("link/../x", { home: h, base: lane }).ok).toBe(false);
});

// --- noFollow: mv/ln/cp may act on a final symlink itself ---
// An out-of-lane link (in /dev/shm, a real dir outside every lane) that points
// into the lane is followed to an in-lane path, but `ln -sfn`/`mv -T` replace
// the link itself, which is out of lane.
test("noFollow: an out-of-lane link pointing into the lane is blocked", () => {
  const out = mkdtempSync("/dev/shm/lane-check-");
  try {
    symlinkSync(sandbox, join(out, "l"));
    const t = join(out, "l");
    expect(checkWritePath(t, { home }).ok).toBe(true); // followed: lands in /tmp
    const v = checkWritePath(t, { home, noFollow: true });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain(out);
    // and the followed form still applies: in-lane link pointing out is blocked
    symlinkSync("/usr/share/doc", join(sandbox, "esc"));
    expect(checkWritePath(join(sandbox, "esc"), { home, noFollow: true }).ok).toBe(false);
    expect(checkWritePath(join(sandbox, "plain"), { home, noFollow: true }).ok).toBe(true);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("canon: an unreadable directory blocks instead of reading as missing", () => {
  if (process.getuid?.() === 0) return; // root ignores permissions
  const locked = join(sandbox, "locked");
  mkdirSync(join(locked, "inner"), { recursive: true });
  symlinkSync("/usr/share/doc", join(locked, "inner", "esc"));
  chmodSync(locked, 0o000);
  try {
    const v = checkWritePath(join(locked, "inner", "esc", "x"), { home });
    expect(v.ok).toBe(false);
  } finally {
    chmodSync(locked, 0o755);
  }
});

test("an unresolvable ledger path blocks the write", () => {
  const h = join(sandbox, "home");
  mkdirSync(h);
  symlinkSync(join(h, "vault"), join(h, "vault")); // self loop
  const v = checkWritePath(join(sandbox, "x"), { home: h });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("ledger path cannot be resolved");
});

test("an unresolvable ~/repos blocks a seat's write in the ownership check", () => {
  const h = join(sandbox, "home");
  mkdirSync(h);
  symlinkSync(join(h, "repos"), join(h, "repos")); // self loop
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["x/\tinference-lead"]);
  const v = checkWritePath(join(sandbox, "x"), { home: h, seat: "ml-rnd-lead", ownershipMap: map });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("~/repos cannot be resolved");
});

test("canon: /proc paths, /dev/fd and in-lane links into /proc are unresolvable", () => {
  symlinkSync("/proc/self/cwd", join(sandbox, "pcwd"));
  for (const t of ["/proc/self/cwd/x", "/dev/fd/1", join(sandbox, "pcwd", "x")]) {
    expect({ t, ok: checkWritePath(t, { home }).ok }).toEqual({ t, ok: false });
  }
});

// --- round-2 review (#192) ---
test("ownership: the owned directory itself is blocked, with or without a trailing slash", () => {
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["rd-director/jobs/local-v100/\tinference-lead"]);
  for (const target of ["~/repos/rd-director/jobs/local-v100", "~/repos/rd-director/jobs/local-v100/"]) {
    const v = checkWritePath(target, { home, seat: "ml-rnd-lead", ownershipMap: map });
    expect(v.ok).toBe(false);
  }
});

test("ownership: a directory that holds an owned path is blocked (cp/mv into it)", () => {
  const map = join(sandbox, "ownership.tsv");
  makeOwnershipMap(map, ["rd-director/bin/jobs\tinference-lead"]);
  const into = checkWritePath("~/repos/rd-director/bin/", { home, seat: "ml-rnd-lead", ownershipMap: map });
  expect(into.ok).toBe(false);
  if (!into.ok) expect(into.reason).toContain("holds rd-director/bin/jobs");
  expect(checkWritePath("~/repos/rd-director/bin/", { home, seat: "inference-lead", ownershipMap: map }).ok).toBe(true);
  expect(checkWritePath("~/repos/rd-director/src/x.ts", { home, seat: "ml-rnd-lead", ownershipMap: map }).ok).toBe(true);
});

test("ownership: an unreadable map blocks; a missing map does not", () => {
  const dirMap = join(sandbox, "map-is-a-dir");
  mkdirSync(dirMap);
  const v = checkWritePath("~/repos/rd-director/x", { home, seat: "ml-rnd-lead", ownershipMap: dirMap });
  expect(v.ok).toBe(false);
  if (!v.ok) expect(v.reason).toContain("cannot be read");
  expect(checkWritePath("~/repos/rd-director/x", { home, seat: "ml-rnd-lead", ownershipMap: join(sandbox, "none.tsv") }).ok).toBe(true);
});

test("an approved symlink to / or a top-level dir unlocks nothing, whenever the link was made", () => {
  const toEtc = join(sandbox, "to-etc");
  const toRoot = join(sandbox, "to-root");
  const db = ledgerWith([`lane-approve ${toEtc} (owner ok: x)`, `lane-approve ${toRoot} (owner ok: x)`]);
  symlinkSync("/etc", toEtc); // made after the note: the cap must judge the path the link resolves to now
  symlinkSync("/", toRoot);
  for (const target of ["/etc/passwd", "/usr/bin/x", `${toEtc}/passwd`, `${toRoot}/usr/bin/x`]) {
    expect([target, checkWritePath(target, { home, db }).ok]).toEqual([target, false]);
  }
});

test("an approval of /, a top-level dir, ~ or a parent of ~ unlocks nothing; a narrow one still works", () => {
  const db = ledgerWith([
    "lane-approve / (owner ok: x)", "lane-approve /etc (owner ok: x)", "lane-approve /home (owner ok: x)",
    `lane-approve ${home} (owner ok: x)`, "lane-approve ~ (owner ok: x)", "lane-approve /opt/narrow-ok/ (owner ok: x)",
  ]);
  for (const target of ["/etc/passwd", "/usr/local/bin/x", "~/.ssh/authorized_keys", "/var/tmp/x"]) {
    expect(checkWritePath(target, { home, db }).ok).toBe(false);
  }
  expect(checkWritePath("/opt/narrow-ok/f", { home, db }).ok).toBe(true);
});

// repos-sjtnv (counsel 2026-12-16): the gate's own settings and hooks, and ssh keys, are never unlocked by an approval.
test("an approval never unlocks ~/.claude/settings*.json, ~/.claude/hooks/ or ~/.ssh; ~/.claude/projects stays unlockable", () => {
  const db = ledgerWith([
    "lane-approve ~/.claude (owner ok: x)", "lane-approve ~/.claude/hooks (owner ok: x)",
    "lane-approve ~/.ssh (owner ok: x)", "lane-approve ~/.claude/projects (owner ok: x)",
  ]);
  for (const target of [
    "~/.claude/settings.json", "~/.claude/settings.local.json", "~/.claude/hooks/pre-write-lane.sh",
    "~/.claude/hooks", "~/.ssh/authorized_keys", "~/.ssh", "~/.claude", "~/.claude/projects/../settings.json",
  ]) {
    const v = checkWritePath(target, { home, db });
    expect([target, v.ok]).toEqual([target, false]);
    if (!v.ok) expect(v.reason).toContain("never unlocks");
  }
  expect(checkWritePath("~/.claude/projects/p/memory/m.md", { home, db }).ok).toBe(true);
  expect(checkWritePath("~/.claude/CLAUDE.md", { home, db }).ok).toBe(true);
  expect(checkWritePath("~/.claude/settings-notes.md", { home, db }).ok).toBe(true);
});

test("the hard deny judges the resolved path: a link into ~/.claude/hooks, or ~/.claude itself a link, unlocks nothing", () => {
  const link = join(sandbox, "cl");
  symlinkSync(join(home, ".claude"), link); // in-lane /tmp link whose target is ~/.claude
  const db = ledgerWith([`lane-approve ${home}/.claude (owner ok: x)`]);
  expect(checkWritePath(join(link, "hooks", "x.sh"), { home, db }).ok).toBe(false);
  expect(checkWritePath(join(link, "settings.json"), { home, db }).ok).toBe(false);
  expect(checkWritePath(join(link, "projects", "m.md"), { home, db }).ok).toBe(true);
  // ~/.claude a link out of /tmp: approving its real dir does not unlock its hooks or settings
  const h = join(sandbox, "h");
  mkdirSync(h);
  symlinkSync("/usr/share/lane-check-claude", join(h, ".claude"));
  rmSync(join(sandbox, "test-ledger.db"));
  const real = ledgerWith(["lane-approve /usr/share/lane-check-claude (owner ok: x)"]);
  expect(checkWritePath("~/.claude/hooks/x.sh", { home: h, db: real }).ok).toBe(false);
  expect(checkWritePath("/usr/share/lane-check-claude/settings.json", { home: h, db: real }).ok).toBe(false);
  expect(checkWritePath("/usr/share/lane-check-claude/projects/m.md", { home: h, db: real }).ok).toBe(true);
});
