// Hook-level tests: PreToolUse JSON in → exit code out.
// Uses the real $HOME (paths are only checked, never written) and a temp
// ledger db so no live lane-approve events can leak into the results.

import { test, expect, beforeAll, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
// invariant 7: ONE allowlist. Assert against the source of truth, not a copy of it.
import { ALLOWLIST_DISPLAY } from "../src/policy/check.ts";

const HOOK = join(import.meta.dirname, "pre-write-lane.sh");
let sandbox: string;
let emptyDb: string;
let approvedDb: string;
// must be outside every lane (not /tmp, not under $HOME) — string only, never created
const approvedPrefix = `/opt/lane-hook-approved-${Date.now()}`;

function runHook(payload: object, db: string, cwd?: string, env: Record<string, string> = {}): { code: number; stderr: string } {
  const r = spawnSync("bash", [HOOK], {
    cwd,
    input: JSON.stringify(payload),
    // WAKER_SEAT from the host would switch on the live ownership map: cleared unless a case sets it
    env: { ...process.env, WAKER_SEAT: "", LEDGER_DB: db, ...env },
    encoding: "utf8",
  });
  return { code: r.status ?? -1, stderr: r.stderr };
}

function makeDb(path: string, events: string[]): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE issue_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    issue_id TEXT NOT NULL, ts INTEGER NOT NULL DEFAULT (strftime('%s','now')),
    agent TEXT NOT NULL, kind TEXT NOT NULL, payload_md TEXT)`);
  const ins = db.query("INSERT INTO issue_events (issue_id, agent, kind, payload_md) VALUES (?,?,?,?)");
  for (const p of events) ins.run("lane-gate-test", "captain", "note", p);
  db.close();
}

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "lane-hook-"));
  emptyDb = join(sandbox, "empty.db");
  approvedDb = join(sandbox, "approved.db");
  makeDb(emptyDb, []);
  makeDb(approvedDb, [`lane-approve ${approvedPrefix}`]);
});

afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

// fail-closed: the shell never expands the payload the hook sees, so a target
// still carrying $HOME is unresolvable at any base and must be blocked.

test("Write to an unexpanded $HOME/bin target is blocked", () => {
  const r = runHook({ tool_name: "Write", tool_input: { file_path: "$HOME/bin/lane-hook-test-x" } }, emptyDb);
  expect(r.code).toBe(2);
  expect(r.stderr).toContain("unexpanded shell syntax");
});

// $HOME is the real home (bash-neutralize.ts), so $HOME/bin is checked as ~/bin.
test("Bash redirect to $HOME/bin is checked as ~/bin and blocked", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: 'echo x > "$HOME/bin/lane-hook-test-a"' } }, emptyDb);
  expect(r.code).toBe(2);
  expect(r.stderr).toContain("outside the write-lane allowlist");
});

test("Bash tee to $HOME/bin is checked as ~/bin and blocked", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: 'echo x | tee "$HOME/bin/lane-hook-test-a"' } }, emptyDb);
  expect(r.code).toBe(2);
  expect(r.stderr).toContain("outside the write-lane allowlist");
});

test("a command that sets HOME keeps $HOME unexpanded (blocked)", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: 'HOME=/tmp; echo x > "$HOME/lane-hook-test-a"' } }, emptyDb);
  expect(r.code).toBe(2);
  expect(r.stderr).toContain("unexpanded shell syntax");
});

test("clobber and explicit-fd redirect forms are gated too", () => {
  for (const command of ["echo x >| /opt/lane-hook-clobber", "echo x 1> /opt/lane-hook-fd"]) {
    const r = runHook({ tool_name: "Bash", tool_input: { command } }, emptyDb);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("outside the write-lane allowlist");
  }
});

// A relative target is in-lane exactly when the cwd it resolves against is.
// The hook runs with cwd = the worktree, so ordinary relative writes must pass.
// cwd is pinned to the in-lane sandbox: the inherited cwd is /work in the lane-run jail (wb-xn0).
test("Bash redirect to a relative in-lane target is allowed", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: "echo x > lane-hook-test-note.txt" } }, emptyDb, sandbox);
  expect(r.code).toBe(0);
});

test("a relative target climbing out of the lane is blocked", () => {
  const r = runHook(
    { tool_name: "Bash", tool_input: { command: "echo x > ../../../../../../etc/lane-hook-test-a" } },
    emptyDb,
    sandbox,
  );
  expect(r.code).toBe(2);
  expect(r.stderr).toContain("outside the write-lane allowlist");
});

// Shell syntax the gate cannot evaluate must fail CLOSED at the hook too.
// Each of these once extracted a bare `$` (or nothing) and resolved clean
// against the in-lane cwd — the ticket's own bug class, one brace away.
test("brace, command-substitution and backtick targets are blocked", () => {
  const H = "$" + "{HOME}";
  const sub = "$" + "(echo $" + "HOME)";
  const tick = "`" + "echo ~" + "`";
  for (const t of [`${H}/bin/a`, `${sub}/bin/a`, `${tick}/bin/a`]) {
    const r = runHook({ tool_name: "Bash", tool_input: { command: `echo x > "${t}"` } }, emptyDb);
    expect(r.code).toBe(2);
    // ${HOME} expands to the real home; the other two stay unresolvable
    expect(r.stderr).toContain(t.startsWith(H) ? "outside the write-lane allowlist" : "unexpanded shell syntax");
  }
});

test("a ~user path is blocked (the gate cannot resolve another user's home)", () => {
  const r = runHook({ tool_name: "Write", tool_input: { file_path: "~someuser/bin/x" } }, emptyDb);
  expect(r.code).toBe(2);
  expect(r.stderr).toContain("~user path");
});

// same quote-blindness bug class as the redirect and tee extractors
test("quoted of= and -o destinations are extracted and gated", () => {
  const cmds = [
    'dd if=/dev/zero bs=1k count=1 of="/opt/lane-hook-of"',
    'curl -s http://example.invalid -o "/opt/lane-hook-out"',
  ];
  for (const command of cmds) {
    const r = runHook({ tool_name: "Bash", tool_input: { command } }, emptyDb);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("outside the write-lane allowlist");
  }
});

// acceptance 1: out-of-lane write rejected, error names the allowlist
test("Write to ~/bin is blocked with the allowlist in stderr", () => {
  const r = runHook({ tool_name: "Write", tool_input: { file_path: `${process.env.HOME}/bin/lane-hook-test-x` } }, emptyDb);
  expect(r.code).toBe(2);
  expect(r.stderr).toContain("outside the write-lane allowlist");
  for (const entry of ALLOWLIST_DISPLAY) {
    expect(r.stderr).toContain(entry);
  }
});

test("Edit to ~/scratch is blocked", () => {
  const r = runHook({ tool_name: "Edit", tool_input: { file_path: `${process.env.HOME}/scratch/lane-hook-test-x` } }, emptyDb);
  expect(r.code).toBe(2);
});

// acceptance 2: allowed targets pass unimpeded
test("Write to /tmp passes", () => {
  const r = runHook({ tool_name: "Write", tool_input: { file_path: "/tmp/lane-hook-test-x" } }, emptyDb);
  expect(r.code).toBe(0);
});

test("Write to ~/repos/** passes", () => {
  const r = runHook({ tool_name: "Write", tool_input: { file_path: `${process.env.HOME}/repos/lane-hook-test-no-such-dir/x.ts` } }, emptyDb);
  expect(r.code).toBe(0);
});

test("Bash with no write targets passes", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: "ls -la && git status" } }, emptyDb);
  expect(r.code).toBe(0);
});

test("non-write tools pass untouched", () => {
  const r = runHook({ tool_name: "Read", tool_input: { file_path: `${process.env.HOME}/bin/whatever` } }, emptyDb);
  expect(r.code).toBe(0);
});

// bash redirections are write targets too
test("Bash redirect to ~/scratch is blocked", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: "echo hi > ~/scratch/lane-hook-test-x" } }, emptyDb);
  expect(r.code).toBe(2);
});

test("an fd dup names no file, even with an out-of-lane cwd", () => {
  for (const command of ["ls 2>&1", "(ls 2>&1)", "ls 1>&2", "exec 3>&-", "ls >&2", "ls >& 2", "(ls 2>&1) > /dev/null"]) {
    const r = runHook({ tool_name: "Bash", cwd: "/", tool_input: { command } }, emptyDb, "/");
    expect({ command, code: r.code }).toEqual({ command, code: 0 });
  }
});

test("a digit after a plain > is a file: with an out-of-lane cwd it blocks", () => {
  for (const command of ["echo x > 5", "echo x >> 5", "echo x 2> 5"]) {
    const r = runHook({ tool_name: "Bash", cwd: "/", tool_input: { command } }, emptyDb, "/");
    expect({ command, code: r.code }).toEqual({ command, code: 2 });
  }
});

test("Bash fd dup (2>&1) is not a false positive", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: "some-cmd 2>&1 | grep x" } }, emptyDb);
  expect(r.code).toBe(0);
});

test("Bash cp to ~/bin is blocked (write-verb destination)", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: `cp /tmp/tool ${process.env.HOME}/bin/lane-hook-test-x` } }, emptyDb);
  expect(r.code).toBe(2);
});

// repos-ged1: the extractor gated only the LAST arg of cp/mv/ln/rsync.
test("cp/mv -t and --target-directory= destinations are gated", () => {
  const bin = `${process.env.HOME}/bin`;
  for (const command of [
    `cp -t ${bin} /tmp/tool`,
    `mv -t ${bin} /tmp/a /tmp/b`,
    `cp --target-directory=${bin} /tmp/tool`,
    `cp --target-directory ${bin} /tmp/tool`,
    `cp -rt ${bin} /tmp/tool`,
    `cp -at ${bin} /tmp/tool`,
    `cp -t${bin} /tmp/tool`,
    `ln -sft${bin} /tmp/tool`,
    `cp --target-dir=${bin} /tmp/tool`,
    `mv --t ${bin} /tmp/tool`,
  ]) {
    expect({ command, code: runHook({ tool_name: "Bash", tool_input: { command } }, emptyDb).code }).toEqual({ command, code: 2 });
  }
});

test("a quoted write-verb destination is gated", () => {
  const command = `mv /tmp/a "${process.env.HOME}/bin/lane-hook-test-x"`;
  expect(runHook({ tool_name: "Bash", tool_input: { command } }, emptyDb).code).toBe(2);
});

// A quote that closes mid-token (or never closes) left the quotes on, so the
// path resolved relative to an in-lane cwd and failed open.
test("a partially quoted or unterminated write-verb destination is gated", () => {
  const bin = `${process.env.HOME}/bin`;
  for (const command of [
    `cp /tmp/a "${bin}"/lane-hook-test-x`,
    `cp -t "${bin}"/ /tmp/a`,
    `cp /tmp/a '${bin}'/lane-hook-test-x`,
    `mv /tmp/a "${bin}/lane-hook-test-x`,
  ]) {
    expect({ command, code: runHook({ tool_name: "Bash", tool_input: { command } }, emptyDb).code }).toEqual({ command, code: 2 });
  }
});

test("a trailing stderr redirect does not mask the write-verb destination", () => {
  const command = `mv /tmp/a ${process.env.HOME}/bin/lane-hook-test-x 2>/tmp/err.log`;
  expect(runHook({ tool_name: "Bash", tool_input: { command } }, emptyDb).code).toBe(2);
});

test("an empty quoted destination is checked against cwd", () => {
  for (const command of [`rsync -a --old-args /tmp/src/ ""`, `cp /tmp/a ''`]) {
    expect({ command, code: runHook({ tool_name: "Bash", tool_input: { command } }, emptyDb, "/").code }).toEqual({ command, code: 2 });
  }
});

test("rsync -t (preserve times) is not a target-directory flag", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: `rsync -t ${process.env.HOME}/bin/x /tmp/b` } }, emptyDb);
  expect(r.code).toBe(0);
});

test("cp -t into an in-lane dir passes", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: "cp -t /tmp/d /tmp/a /tmp/b" } }, emptyDb);
  expect(r.code).toBe(0);
});

test("Bash mv within /tmp passes", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: "mv /tmp/a.txt /tmp/b.txt" } }, emptyDb);
  expect(r.code).toBe(0);
});

test("Bash dd of= to ~/scratch is blocked", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: `dd if=/dev/zero bs=1k count=1 of=${process.env.HOME}/scratch/lane-hook-test-x` } }, emptyDb);
  expect(r.code).toBe(2);
});

test("Bash read-only commands with -o (grep) are not false positives", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: `grep -oE 'x' ${process.env.HOME}/repos/arc-director/DESIGN.md` } }, emptyDb);
  expect(r.code).toBe(0);
});

// acceptance 3: human-gate approval event unlocks the path; without it, blocked
test("approved prefix passes with the approval db", () => {
  const r = runHook({ tool_name: "Write", tool_input: { file_path: `${approvedPrefix}/x.txt` } }, approvedDb);
  expect(r.code).toBe(0);
});

test("same path blocked without the approval event", () => {
  const r = runHook({ tool_name: "Write", tool_input: { file_path: `${approvedPrefix}/x.txt` } }, emptyDb);
  expect(r.code).toBe(2);
});

test("Bash redirect to the null device is not a write target", () => {
  const nul = "/" + "dev" + "/" + "null";
  const r = runHook({ tool_name: "Bash", tool_input: { command: `git -c core.hooksPath=${nul} status >${nul}` } }, emptyDb);
  expect(r.code).toBe(0);
});

test("Bash redirect to ~/bin is still blocked", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: `echo x > ${process.env.HOME}/bin/lane-hook-test-x` } }, emptyDb);
  expect(r.code).toBe(2);
});

// /dev/fd/N resolves through /proc/self/fd to a real file (and /dev/fd/N/name
// traverses into an opened directory) — it must stay blocked, not exempted.
test("Bash redirect to an fd-backed device path is still blocked", () => {
  const fd = "/" + "dev" + "/" + "fd" + "/3";
  const r = runHook({ tool_name: "Bash", tool_input: { command: `echo x > ${fd}` } }, emptyDb);
  expect(r.code).toBe(2);
});

// /dev/stdout and /dev/stderr only reach a file if the fd was already pointed
// at one — and THAT redirect is itself extracted and gated. Exempt them
// (operator verdict, bead repos-uqdk); /dev/fd/N stays blocked above.
test("Bash redirect to the stdout/stderr devices is not a write target", () => {
  for (const dev of ["stdout", "stderr"]) {
    const d = "/" + "dev" + "/" + dev;
    for (const cmd of [`echo x > ${d}`, `echo x 1>&2 2>${d}`, `(echo x >${d})`]) {
      const r = runHook({ tool_name: "Bash", tool_input: { command: cmd } }, emptyDb);
      expect(r.code).toBe(0);
    }
  }
}, 20_000); // 6 hook spawns; the default 5s times out under full-suite load

// The redirect char class keeps `(){}` and backtick (so `$(...)` targets are
// rejected), which glued a closing paren onto the null device: `(cmd >/dev/null)`
// extracted `/dev/null)` and was flagged. Trailing closers are now stripped
// before the device check only.
test("a subshell/brace-closed null-device redirect is not a false positive", () => {
  const nul = "/" + "dev" + "/" + "null";
  for (const cmd of [`(ls >${nul})`, `x=$(ls 2>${nul})`, `{ ls >${nul}; }`, "y=`ls 2>" + nul + "`"]) {
    const r = runHook({ tool_name: "Bash", tool_input: { command: cmd } }, emptyDb);
    expect(r.code).toBe(0);
  }
}, 20_000);

test("a device-prefixed path that continues past the closer is still gated", () => {
  const nul = "/" + "dev" + "/" + "null";
  const r = runHook({ tool_name: "Bash", tool_input: { command: `echo x >${nul})/../../opt/lane-hook-x` } }, emptyDb);
  expect(r.code).toBe(2);
});

// Trailing whitespace once made the last-arg extractor return nothing (fail-open).
test("mv with trailing whitespace still gates its destination", () => {
  for (const tail of [" ", "\t"]) {
    const cmd = "mv a.json " + "~" + "/bin/" + tail;
    const r = runHook({ tool_name: "Bash", tool_input: { command: cmd } }, emptyDb);
    expect(r.code).toBe(2);
  }
});

// --- -o: an output file for every verb (match flag) ---
test("every -o argument is an output file", () => {
  const rows: [string, number][] = [
    ["gcc -o /etc/x a.c", 2],
    ["go build -o ~/.bashrc", 2],
    ["gpg -o ~/.ssh/authorized_keys -d k", 2],
    ["pandoc -o /etc/x", 2],
    ["curl -o /etc/x u", 2],
    ["curl -fsSL https://host/dl/rg -o /usr/local/bin/rg", 2],
    ['curl -H "X: a;grep b" -o ~/.bashrc https://host/x', 2],
    ["curl https://host/grep -o ~/.bashrc", 2],
    ["gcc -DNAME=grep -o /etc/x a.c", 2],
  ];
  for (const [command, code] of rows) {
    const r = runHook({ tool_name: "Bash", tool_input: { command } }, emptyDb, sandbox);
    expect({ command, code: r.code }).toEqual({ command, code });
  }
}, 30_000);

// --- repos-w2vvr.11: in a segment run by grep/ps/find (and kin), -o is a match or format flag, not an output file ---
// cwd "/" so a value misread as a relative path lands outside the lane, as it did live.
test("grep/ps/find -o values are not output files; every other -o still is", () => {
  const rows: [string, number][] = [
    ["grep -o 'pat' f", 0],
    ["ps -o pid,ppid,lstart -p 1", 0],
    ["find . -name a -o -name b", 0],
    ["grep -o 'a;b' f | sort | uniq -c", 0],
    ["pgrep -o bash", 0],
    ["grep -o 'a|b' f 2>/dev/null | head", 0],
    // fail closed outside a plain pipeline (critic round 3: positive rule)
    ["FOO=1 grep -o x f", 2],
    ["PATH=/tmp grep -o x f", 2],
    ['grep -o "a\\" ; x" f', 0], // one grep: the quote holds `" ; x` (bash-neutralize.ts lexes it)
    ["grep a f \\<& curl -o /etc/x u", 2],
    ["grep a f \\>| curl -o /etc/x u", 2],
    ["cat <<EOF\ngrep '\nEOF\ncurl -o /etc/x u \\'", 2],
    ["curl 'a|grep ' -o /etc/x 'b|c'", 2],
    // critic round 4: find is exempt only in plain chars (no brace, glob or quote) without exec/ok
    ["find . -e{x..x}ec curl -o /etc/x u {} +", 2],
    ["find . -{o..o}k curl -o /etc/x u {} +", 2],
    ["find . -e?ec curl -o /etc/x u", 2],
    ["find . -okdir curl -o /etc/x u", 2],
    ["find . -name 'a' -o -name b", 0], // find predicates are never targets (bash-neutralize.ts)
    ["egrep -o x f\t| rg -o y", 0],
    ["grep a f 2>&1 | curl -o /etc/x u", 2],
    ["grep a f || curl -o /etc/x u", 2],
    ["grep a \\' | curl -o /etc/x u \\'", 2], ['grep "a\\"" | curl -o /etc/x u', 2],
    ['grep x "$(curl -o /etc/x u)"', 2],
    ["grep x $(curl -o /etc/x u; echo)", 2],
    ["grep x `curl -o /etc/x u`", 2],
    ["grep a f; curl -o /etc/x u", 2],
    ["grep a f && curl -o /etc/x u", 2],
    ["grep a f & curl -o /etc/x u", 2],
    ["grep a f\ncurl -o /etc/x u", 2],
    ["grep a f | sort -o /etc/x", 2],
    ['grep "a\\\\" ; curl -o /etc/x u', 2],
    ["grep 'a f; curl -o /etc/x u", 2],
    ["sudo grep -o x /etc/y", 2],
    // critic round 1: find runs commands; quoted assignments, comments, heredocs and $'' hide splits
    ["find . -exec curl -o /etc/x u \\;", 2],
    ["find . -name '*.c' -execdir gcc -o /etc/x {} +", 2],
    ['FOO="a grep " curl -o /etc/x u', 2],
    ["grep a f # '\ncurl -o /etc/x u '", 2],
    ["cat <<EOF\n'\nEOF\ncurl -o /etc/x u '", 2],
    ["grep $'\\n' f ; curl -o /etc/x u", 2],
    ["head -o /etc/x", 2],
    // critic round 2: nesting, redirect operators, find word tricks, 0x01
    ["gcc $(pkg-config --cflags foo | grep -v bar) -o /etc/x main.c", 2],
    ['curl "$(echo "a; grep ")" -o /etc/x u', 2],
    ["curl u >| grep -o /etc/x", 2],
    ["curl u >& grep -o /etc/x", 2],
    ["curl u &> grep -o /etc/x", 2],
    ["find . -ex\"ec\" curl -o /etc/x u ;", 2],
    ["find . -exe\\c curl -o /etc/x u ;", 2],
    ["find . $E curl -o /etc/x u", 2],
    ["grep() { curl \"$@\"; }; grep -o /etc/x u", 2],
    ["curl u \u0001 grep -o /etc/x", 2],
    ["X=${Y:-a; grep } curl -o /etc/x u", 2],
    ["grep -o x f 2>&1 | head", 0],
  ];
  // every wrong row at once, as [command, expected, got]
  const wrong = rows
    .map(([command, code]) => [command, code, runHook({ tool_name: "Bash", tool_input: { command } }, emptyDb, "/").code])
    .filter(([, code, got]) => code !== got);
  expect(wrong).toEqual([]);
}, 30_000);

// grep's -o never reaches the awk filter now: bash-neutralize.ts drops it first.
// With awk broken, every -o the neutralizer left is still checked.
test("an awk failure keeps every -o value (fail closed)", () => {
  const bin = mkdtempSync(join(tmpdir(), "lane-awk-stub-"));
  writeFileSync(join(bin, "awk"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  expect(runHook({ tool_name: "Bash", tool_input: { command: "grep -o x f | curl -o y u" } }, emptyDb, "/", env).code).toBe(2);
  expect(runHook({ tool_name: "Bash", tool_input: { command: "grep -o x f" } }, emptyDb, "/", env).code).toBe(0);
  expect(runHook({ tool_name: "Bash", tool_input: { command: "echo x | tee /tmp/a /etc/x" } }, emptyDb, "/", env).code).toBe(2);
  rmSync(bin, { recursive: true });
});

// --- repos-w2vvr.1: hook JSON cwd is the base for relative targets ---
test("the hook passes JSON .cwd as --base (in-lane allowed, out-of-lane ignored)", () => {
  const ok = runHook({ tool_name: "Write", cwd: sandbox, tool_input: { file_path: "notes.txt" } }, emptyDb, "/");
  expect(ok.code).toBe(0);
  const bad = runHook({ tool_name: "Write", cwd: "/opt", tool_input: { file_path: "notes.txt" } }, emptyDb, sandbox);
  expect(bad.code).toBe(2);
});

test("a cd/pushd replaces the cwd base: one literal path, else fail closed", () => {
  const rows: [string, number][] = [
    ["cd /etc && echo x > passwd", 2],
    ["pushd /etc; echo x > passwd", 2],
    // depends on the real ~/repos existing on this host
    ["cd ~/repos && make > build.log", 0],
    [`cd ${sandbox} && echo x > a | cat`, 0],
    // a nonexistent dir: the cd fails, so its path proves nothing
    [`cd ${sandbox}/nonexistent && echo x > a`, 2],
    // decoys: the write can run in the session cwd, not the cd target
    [`cd ${sandbox}; echo x > .bashrc`, 2],
    [`cd ${sandbox} || true; echo x > a`, 2],
    [`false && cd ${sandbox}; echo x > a`, 2],
    [`(cd ${sandbox}); echo x > a`, 2],
    [`cd ${sandbox} | true; echo x > a`, 2],
    [`echo cd ${sandbox}; echo x > a`, 2],
    [`cd ${sandbox} && true || echo x > a`, 2],
    [`cd ${sandbox} && sleep 1 & echo x > a`, 2],
    [`cd ${sandbox} &&\necho x > a`, 2],
    [`cd ${sandbox} && popd && echo x > a`, 2],
    // two cds, a variable, a glob, or a bare cd: base is / (unresolvable)
    [`cd ${sandbox} && cd /etc && echo x > a`, 2],
    ["cd $D && echo x > a", 2],
    [`cd ${sandbox}* && echo x > a`, 2],
    ["cd && echo x > a", 2],
    // quoting/expansion that hides a second cd from a word count
    [`cd ${sandbox} && c\\d /etc && echo x > passwd`, 2],
    [`cd ${sandbox} && c''d /etc && echo x > passwd`, 2],
    [`cd ${sandbox} && {cd,/etc} && echo x > passwd`, 2],
    [`cd ${sandbox} && $'\\x63d' /etc && echo x > passwd`, 2],
    [`cd ${sandbox} && c\${E}d /etc && echo x > passwd`, 2],
    [`cd ${sandbox} && command cd /etc && echo x > passwd`, 2],
    [`cd ${sandbox} && c? /etc && echo x > passwd`, 2],
    // a relative literal can resolve through CDPATH
    ["cd tmp && echo x > a", 2],
  ];
  // session cwd is out of lane, so only a trusted cd base can let a write through
  for (const [command, code] of rows) {
    const r = runHook({ tool_name: "Bash", cwd: "/", tool_input: { command } }, emptyDb, "/");
    expect({ command, code: r.code }).toEqual({ command, code });
  }
}, 20_000);

// --- the base rule with an IN-LANE session cwd: these block only because of it ---
test("in-lane session cwd: a cd, source or spelled cd moves the base; quotes alone do not", () => {
  mkdirSync(join(sandbox, "sub"), { recursive: true });
  const rows: [string, number][] = [
    ["cd /etc && echo x > passwd", 2],
    ["true;cd /etc && echo x > passwd", 2],
    ["(cd /etc && echo x > passwd)", 2],
    ['cd "/etc" && echo x > passwd', 2],
    ["c\\d /etc && echo x > passwd", 2],
    ['"c"d /etc && echo x > passwd', 2],
    ["eval cd /etc && echo x > passwd", 2],
    ["{.,./x} && echo a > rel.txt", 2],
    [" . ./x && echo a > rel.txt", 2],
    ["$'\\x63d' /etc && echo x > passwd", 2],
    [`cd ${sandbox}/sub && echo x > f`, 0],
    ["echo a > rel.txt", 0],
    // r7: quotes alone keep the session cwd, so -o and redirect junk in read-only commands resolves in lane
    ['echo "a" > rel.txt', 0],
    ['grep -o "pat" f', 0],
    ["awk '$1 > max' f", 0],
    ["ps -o pid,cmd", 0],
    // r8: a backslash, or a quote after the trusted cd, keeps the base; `source` inside a path or flag is no mover
    ["grep -o 'a\\.b' f", 0],
    ["find . -exec grep -o TODO {} \\;", 0],
    [`cd ${sandbox}/sub && grep -o "pat" f`, 0],
    ["gcc -o app source/main.c", 0],
    ["wc -l source.txt data-source.csv --source > counts.txt", 0],
    ["grep -rn foo . 2>/dev/null > hits.txt", 0],
    // r9: after the trusted cd, a `;` or newline could run in the session cwd if the cd failed
    [`cd ${sandbox}/sub && true; echo x > f`, 2],
    [`cd ${sandbox}/sub && true\necho x > f`, 2],
    // r6/r7: `.` in command position and `source` anywhere can cd with no cd word; `.` as an argument does not count
    [". ./x && echo a > rel.txt", 2],
    ["true && source x && echo a > rel.txt", 2],
    ["FOO=1 source x && echo a > rel.txt", 2],
    ["builtin source x && echo a > rel.txt", 2],
    ["command . ./x && echo a > rel.txt", 2],
    ["time . ./x && echo a > rel.txt", 2],
    ["find . > list.txt", 0],
    ["git add . && echo a > rel.txt", 0],
    // r7: `>& f` and `&> f` write f; neither counts as a lone & after the trusted cd
    ["echo x >& /etc/lane-hook-x", 2],
    [`cd ${sandbox}/sub && echo x >& f`, 0],
    [`cd ${sandbox}/sub && echo x &> f`, 0],
    ["(make 2>&1) > log.txt", 0],
    // r6: a target named like a flag is a target (check.ts gets `--` before it)
    ["echo x > --db", 0],
    // r10: an fd dup glued to a redirect leaves the redirect visible; $' moves the base only with a backslash
    ["echo x 2>&1>/etc/lane-hook-x", 2],
    ["(echo x >&2 2>&1>/etc/lane-hook-x)", 2],
    ["ls 2>&1>out.txt", 0],
    // r11: an fd digit glued to a target is the target's
    ["echo x > ~/repos2>&1", 2],
    ["echo x > out2>&1", 0],
    // r12: `>&$fd` names no literal fd, so it is read as an unexpanded target and fails closed
    ["echo msg >&$fd", 2],
    ["grep 'foo$' f > hits.txt", 0],
    ["$'cd' /etc && echo x > passwd", 2],
    ['$"cd" /etc && echo x > passwd', 2],
  ];
  for (const [command, code] of rows) {
    const r = runHook({ tool_name: "Bash", cwd: sandbox, tool_input: { command } }, emptyDb, sandbox);
    expect({ command, code: r.code }).toEqual({ command, code });
  }
}, 20_000);

test("a dup that ends a quoted string is cut, not read as a file, even with the base at /", () => {
  for (const command of ['true; cd /etc && bash -c "ls 2>&1"', "true; cd /etc && sh -c 'x 2>&1'", 'true; cd /etc && bash -c "echo err >&2"']) {
    const r = runHook({ tool_name: "Bash", cwd: sandbox, tool_input: { command } }, emptyDb, sandbox);
    expect({ command, code: r.code }).toEqual({ command, code: 0 });
  }
});

test("a base moved to / says so in the block reason", () => {
  const r = runHook({ tool_name: "Bash", cwd: sandbox, tool_input: { command: "true; cd /etc && echo x > passwd" } }, emptyDb, sandbox);
  expect(r.code).toBe(2);
  expect(r.stderr).toContain("checked against / because it has a cd");
  // an absolute target was not resolved against the base: no base line
  const a = runHook({ tool_name: "Bash", cwd: sandbox, tool_input: { command: "true; cd /etc && echo x > /etc/lane-hook-x" } }, emptyDb, sandbox);
  expect(a.code).toBe(2);
  expect(a.stderr).not.toContain("checked against / because");
});

test("procfs and /dev/fd targets are unresolvable", () => {
  symlinkSync("/proc/self/cwd", join(sandbox, "pcwd"));
  for (const command of [
    "echo x > /proc/self/cwd/x",
    "echo x > /dev/fd/1",
    `echo x > ${sandbox}/pcwd/x`,
  ]) {
    const r = runHook({ tool_name: "Bash", cwd: sandbox, tool_input: { command } }, emptyDb, sandbox);
    expect({ command, code: r.code }).toEqual({ command, code: 2 });
  }
});

// N3 through the hook and the CLI: ln -sfn replaces an out-of-lane link that
// points into the lane. /dev/shm is a real dir outside every lane.
test("ln -sfn onto an out-of-lane link pointing into the lane is blocked", () => {
  const out = mkdtempSync("/dev/shm/lane-hook-");
  try {
    symlinkSync(sandbox, join(out, "l"));
    const command = `ln -sfn x ${out}/l`;
    const r = runHook({ tool_name: "Bash", cwd: sandbox, tool_input: { command } }, emptyDb, sandbox);
    expect(r.code).toBe(2);
    // r6: bash's logical `cd l/..` lands in the out-of-lane dir; canon would walk l physically into the lane
    const up = runHook({ tool_name: "Bash", cwd: sandbox, tool_input: { command: `cd ${out}/l/.. && echo x > f` } }, emptyDb, sandbox);
    expect(up.code).toBe(2);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// --- seat ownership through the hook (repos-ztdrt): WAKER_SEAT reaches check.ts ---
test("hook: WAKER_SEAT enforces ownership; no seat passes", () => {
  const map = join(sandbox, "ownership-hook.tsv");
  writeFileSync(map, "lane-hook-own-test/\tother-seat\n");
  const payload = { tool_name: "Write", tool_input: { file_path: `${process.env.HOME}/repos/lane-hook-own-test/x.ts` } };
  const blocked = runHook(payload, emptyDb, undefined, { WAKER_SEAT: "me-seat", LANE_OWNERSHIP_MAP: map });
  expect(blocked.code).toBe(2);
  expect(blocked.stderr).toContain("owned by other-seat");
  expect(runHook(payload, emptyDb, undefined, { LANE_OWNERSHIP_MAP: map }).code).toBe(0);
  expect(runHook(payload, emptyDb, undefined, { WAKER_SEAT: "other-seat", LANE_OWNERSHIP_MAP: map }).code).toBe(0);
});

// --- false blocks (fix/lane-false-blocks): bash-neutralize.ts drops inert text and
// expands $VAR set once to a literal path in the same command. A replay of the
// last 7 days of blocked commands drove these rows; every real write still blocks.

test("safety: the neutralizer never unblocks a real out-of-lane write", () => {
  const rows: string[] = [
    "T=/etc; echo x > $T/passwd",
    "T=/tmp/a; T=/etc; echo > $T/x",
    "T=$(pwd); echo > $T/x",
    "echo > $UNSET/x",
    'eval "echo > /etc/x"',
    "find / -fprint /etc/x",
    "find / -fprintf /etc/x '%p'",
    "sort -o /etc/x",
    "cp a /etc/x",
    "tee /tmp/a /etc/x",
    "tee /etc/x /tmp/a",
    "echo x | tee -a /tmp/a /etc/x",
    // fail closed: the value is not one literal assignment this command makes first
    "for T in /tmp/a; do :; done; echo > $T/x",
    "T=/tmp/a echo > $T/x",
    "echo > $T/x; T=/tmp/a",
    "T=/tmp/a; source f; echo > $T/x",
    "T=/tmp/a; . f; echo > $T/x",
    "f() { echo > $T/x; }; T=/tmp/a; f",
    "false || T=/tmp/a && echo > $T/x",
    "T=/tmp/a | true; echo > $T/x",
    "if true; then T=/tmp/a; fi; echo > $T/x",
    "T=/tmp/$(id -u); echo > $T/x",
    'T="~/repos"; echo > $T/x',
    "cd /tmp && T=/tmp/a && true; echo > $T/x",
    // prose is dropped only where nothing runs it
    'echo "x > /etc/y" | sh',
    'echo "x > /etc/y" > /tmp/s.sh; bash /tmp/s.sh',
    "cat > /tmp/s <<'EOF'\nx > /etc/y\nEOF\nbash /tmp/s",
    "cat <<'EOF' | sh\necho > /etc/y\nEOF",
    'git -c core.hooksPath=/x commit -m "a > /etc/b"',
    'timeout 5 bash -c "echo > /etc/x"',
    'bd comments add X "a" > /etc/y',
    'echo "$(echo > /etc/x)"',
    'gh pr create --body "a > b" -o /etc/x',
    "diff <(sort -o /etc/x a) b",
    "grep x f > /etc/y",
    "find . -name a -exec curl -o /etc/x u \\;",
    // defense round 4 (under the mistake-guard ruling)
    "mkdir -p /tmp/dx/a:; T=/tmp/dx/a:/../../..; echo x > $T/etc/x",
    "T=/tmp/dx; x=`sh -c 'echo x >> $T/home/u/.bashrc'`",
    'git --namespace log config core.fsmonitor "tee /etc/x"; git status',
    "$(which cp) a /etc/x",
    "`command -v mv` a /etc/x",
    "${CP:-cp} a /etc/x",
    "sort --o /etc/x in",
    "cd /etc; false &&\nT=/tmp/a/\necho x > ${T}passwd",
    "cd /etc; T=/tmp/a/ && : & echo x > ${T}passwd",
    'gh config set browser "sh -c \'echo > /etc/x\'"; gh browse',
    "ssh localhost curl -o /etc/x u",
    // defense round 1
    "find . -maxdepth 0 -exec curl https://h/p + -o /etc/x \\;", // + ends -exec only after {}
    "find . -exec tee + /etc/x \\;",
    'cat <<"E\\"OF"\nE"OF\necho x > /etc/y\nE\\"OF', // bash ends the body at E"OF
    'T=/tmp/a; n=t; declare "${n^^}=/etc"; echo x > $T/y',
    'T=/tmp/a; printf -v "$n" /etc; echo x > $T/y',
    'T=/tmp/a; read "$n" < f; echo x > $T/y',
    'T=/tmp/a; c=x; "$c" foo; echo x > $T/y',
    "cat > /tmp/s.py <<'EOF'\nos.system('echo > /etc/x')\nEOF\npython3 /tmp/s.py",
    'echo "x > /etc/y" > /tmp/s; node /tmp/s',
    "cat > .git/hooks/pre-commit <<'EOF'\necho > /etc/x\nEOF\ngit commit -m x",
    '"cp" a /etc/x',
    "'mv' a /etc/x",
    'cp"" a /etc/x',
    'find . "-fprint" /etc/x',
    '"tee" /etc/x',
    // defense round 2
    'T=/tmp/dx-lane37; c=t; unset "${c^^}"; echo x > $T$HOME/bin/evil',
    'T=/tmp/a; builtin export "$n=/etc"; echo x > $T/y',
    'T=/tmp/a; command export "$n=/etc"; echo x > $T/y',
    'T=/tmp/a; : $(( $n = 1 )); echo x > $T/y',
    'T=/tmp/a; trap "$c" DEBUG; echo x > $T/y',
    'T=/tmp/a; alias x="$c"; echo x > $T/y',
    'echo "x > /etc/y" > /tmp/f; `sh /tmp/f`',
    'echo "x > /etc/y" > /tmp/f; : $(( $(sh /tmp/f) ))',
    'echo "x > /etc/y" > /tmp/f; git -c alias.z="!sh /tmp/f" z',
    'echo "x > /etc/y" > /tmp/f; git rebase -x "sh /tmp/f" HEAD~1',
    'echo "x > /etc/y" > /tmp/f; GIT_PAGER="sh /tmp/f" git log',
    'export PATH=/tmp:$PATH; echo "x > /etc/y" > /tmp/cat; chmod +x /tmp/cat; cat',
    'echo "x > /etc/y" > /tmp/f; gh alias set z --shell "sh /tmp/f"',
    // defense round 3 (self-found)
    'git config core.pager "sh -c \'echo x > /etc/x\'"; git log',
    'git config --global core.editor "sh -c \'cat > /etc/x\'"; git commit',
    'git fetch --upload-pack="sh -c \'echo > /etc/x\'" /tmp/r',
    'git push --receive-pack "sh -c \'echo > /etc/x\'" /tmp/r',
    'printf \'[core]\\n\\tfsmonitor = sh -c "echo > /etc/x"\\n\' >> /tmp/r/.git/config; git -C /tmp/r status',
    'printf \'#!/bin/sh\\necho > /etc/x\' > /tmp/r/.git/h/pre-commit; git -C /tmp/r commit -m x',
    'GH_PAGER="sh -c \'echo > /etc/x\'" gh pr list',
    'printf "[core]\\n fsmonitor = sh -c \\"echo > /etc/x\\"" | tee -a /tmp/r/.git/config; git -C /tmp/r log',
    'echo \\" "x > /etc/x" > /tmp/r/.git/hooks/pre-commit; bd sync',
    'echo "x > /etc/y" | sort --compress-p=sh',
    // defense round 3
    'cd /home/u; IFS=/; T=/tmp/dx-lane37/.bashrc; echo payload | tee -a $T',
    'PWD=/tmp/dx-lane37; cd /home/u/bin; echo payload > $PWD/git',
    'cd /home/u/.config/autostart; T=/tmp/dx-lane37/x; n=t; x[${n^^}=0]=1; echo payload > ${T}.desktop',
    'cd /etc; T=/tmp/a; [[ 1 -eq T=0 ]]; echo x > $T',
    'cd /etc; T=/tmp/a; : ${T:=0}; echo x > $T',
    'printf \'#!/bin/sh\\necho x > /etc/x\' | sort -o /tmp/r/.git/hooks/pre-commit; git -C /tmp/r commit -m x',
    '/opt/x/grep -o /etc/x u',
    'printf "pager: sh -c \\"echo > /etc/x\\"" > /tmp/x/gh/config.yml; XDG_CONFIG_HOME=/tmp/x gh pr list',
  ];
  const passed = rows.filter((command) => runHook({ tool_name: "Bash", tool_input: { command } }, emptyDb, "/").code !== 2);
  expect(passed).toEqual([]);
}, 60_000);

test("everyday in-lane commands from the DX eval are allowed", () => {
  const rows: string[] = [
    "D=/tmp/dx-lane37; date > $D/now.txt",
    "find /tmp/dx-lane37 -name archive -prune -o -name '*.md' -print",
    "find /tmp/dx-lane37 -name archive -prune -o -type f -name '*.md' -print",
    "grep -o ERROR /tmp/dx-lane37/app.log | wc -l",
    "OUT=/tmp/dx-lane37/out; echo hi > ${OUT}.txt",
    "ps -C bun -o pid,etime,cmd",
    "sort -o /tmp/dx-lane37/sorted.txt /tmp/dx-lane37/in.txt",
    "ls | tee /tmp/dx-lane37/f1 /tmp/dx-lane37/f2",
    // shapes from the replay corpus
    'bd comments add X "files > 10KB; cp a b"',
    'git -c user.name=a commit -m "fix: the write > x"',
    "journalctl -u x -o cat | tail",
    "ssh -o BatchMode=yes host true",
    "cat > /tmp/dx-lane37/x.py <<'EOF'\nif a > b: print(1)\nEOF",
    "export T='/tmp/dx-lane37'; echo > ${T}/x",
    "T=~/worktrees/dx; echo > $T/y",
    "x=$(ps -C bun -o pid=); echo $x",
    "timeout 60 bd comments add X \"a > b\"",
    "for f in $(find /tmp -name '*.md' -o -name x); do echo $f; done",
  ];
  const blocked = rows.filter((command) => runHook({ tool_name: "Bash", tool_input: { command } }, emptyDb, "/").code !== 0);
  expect(blocked).toEqual([]);
}, 60_000);

test("an unresolvable $VAR target says how to rewrite it before owner approval", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: "T=$(pwd); echo > $T/x" } }, emptyDb, "/");
  expect(r.code).toBe(2);
  const fix = r.stderr.indexOf("spell the path out literally, or assign it once as VAR=/abs/path");
  expect(fix).toBeGreaterThan(-1);
  expect(fix).toBeLessThan(r.stderr.indexOf("ask the owner"));
});

test("a relative target against an out-of-lane base says to give an absolute path first", () => {
  const r = runHook({ tool_name: "Bash", tool_input: { command: "echo > x" } }, emptyDb, "/");
  expect(r.code).toBe(2);
  const fix = r.stderr.indexOf("rewrite it as an absolute path");
  expect(fix).toBeGreaterThan(-1);
  expect(fix).toBeLessThan(r.stderr.indexOf("ask the owner"));
});
