// repos-9dg52: a ke tool id or topic must never resolve outside the KE vault (defend-attack on workbench #179).
// ke-path.ts holds the pure path logic (no pi imports) so this test runs under plain `bun test`.
// Claude-Edit: a
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { resolveEntryPath, resolveTopicDir, resolveWriteTarget } from "./ke-path.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ke-path-")));
mkdirSync(join(root, "topics"), { recursive: true });
writeFileSync(join(root, "topics", "found.md"), "x");
const outside = realpathSync(mkdtempSync(join(tmpdir(), "ke-out-")));
symlinkSync(outside, join(root, "escape"));

test("an id inside the vault resolves inside it", () => {
  expect(resolveEntryPath("topics/a.md", root)).toBe(join(root, "topics/a.md"));
  expect(resolveEntryPath("topics/a", root)).toBe(join(root, "topics/a.md"));
  expect(resolveEntryPath("found", root)).toBe(join(root, "topics/found.md"));
  expect(resolveEntryPath("newslug", root)).toBe(join(root, "notes/newslug.md"));
});

test("an absolute id inside the vault is accepted", () => {
  expect(resolveEntryPath(join(root, "topics/a.md"), root)).toBe(join(root, "topics/a.md"));
});

for (const bad of ["/etc/passwd", "/home/worker/.ssh/id_ed25519.md", "../outside.md", "topics/../../x.md", "../../etc/passwd", "escape/x.md"]) {
  test(`id ${bad} is refused`, () => {
    expect(() => resolveEntryPath(bad, root)).toThrow(/outside the KE vault/);
  });
}

test("a topic dir inside the vault resolves; one outside is refused", () => {
  expect(resolveTopicDir("topics", root)).toBe(join(root, "topics"));
  for (const bad of ["/tmp", "..", "../x", "topics/../../x", "escape"]) {
    expect(() => resolveTopicDir(bad, root)).toThrow(/outside the KE vault/);
  }
});

test("a dangling symlink inside the vault pointing outside is refused (a write would land outside)", () => {
  symlinkSync(join(outside, "not-yet.md"), join(root, "topics", "dangling.md"));
  expect(() => resolveEntryPath("topics/dangling.md", root)).toThrow(/outside the KE vault/);
});

// repos-9dg52 write side: ke_add contained the topic DIR but built its final
// path with a bare join(targetDir, slug), so a symlink planted at the entry
// name sent writeFileSync outside the vault. Proven live: the write landed at
// <outside>/pwned.md. The duplicate check (existsSync) follows symlinks and so
// only caught the case where the link target already existed — a dangling link
// sailed straight through.
const wroot = realpathSync(mkdtempSync(join(tmpdir(), "ke-write-")));
mkdirSync(join(wroot, "notes"), { recursive: true });
const woutside = realpathSync(mkdtempSync(join(tmpdir(), "ke-write-out-")));
symlinkSync(join(woutside, "pwned.md"), join(wroot, "notes", "dangling.md")); // link target absent
writeFileSync(join(woutside, "existing.md"), "ORIGINAL");
symlinkSync(join(woutside, "existing.md"), join(wroot, "notes", "linked.md")); // link target present
symlinkSync(woutside, join(wroot, "wescape")); // link dir

for (const bad of ["/etc/passwd", "../outside.md", "../../etc/passwd", "wescape/x.md", "notes/../../x.md"]) {
  test(`write target ${bad} is refused`, () => {
    expect(() => resolveWriteTarget(bad, wroot)).toThrow(/outside the KE vault/);
  });
}

test("a new entry inside the vault resolves to its own path", () => {
  expect(resolveWriteTarget("notes/fresh", wroot)).toBe(join(wroot, "notes/fresh.md"));
});

test("an absolute path inside the vault is accepted", () => {
  expect(resolveWriteTarget(join(wroot, "notes/ok.md"), wroot)).toBe(join(wroot, "notes/ok.md"));
});

test("a dangling symlink at the entry name is refused (the live ke_add escape)", () => {
  expect(() => resolveWriteTarget("notes/dangling", wroot)).toThrow(/symlink/);
});

test("a symlink at the entry name pointing outside is refused", () => {
  expect(() => resolveWriteTarget("notes/linked", wroot)).toThrow(/symlink/);
});

test("a symlinked topic directory is refused", () => {
  expect(() => resolveWriteTarget("wescape/x", wroot)).toThrow(/outside the KE vault/);
});

test("a real nested topic directory is allowed", () => {
  expect(resolveWriteTarget("notes/sub/deep", wroot)).toBe(join(wroot, "notes/sub/deep.md"));
});

test("a directory sitting at the entry name is refused", () => {
  mkdirSync(join(wroot, "notes", "adir.md"), { recursive: true });
  expect(() => resolveWriteTarget("notes/adir", wroot)).toThrow(/not a regular file/);
});

// ke_update/ke_get write and read through resolveEntryPath; pin that it cannot
// be steered out of the vault by a symlink planted at the entry name.
for (const bad of ["notes/linked", "notes/dangling"]) {
  test(`resolveEntryPath ${bad} cannot be steered outside the vault`, () => {
    let p: string | null = null;
    try { p = resolveEntryPath(bad, wroot); } catch { /* refused: good */ }
    if (p !== null) expect(p.startsWith(wroot + "/")).toBe(true);
  });
}
