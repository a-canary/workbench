// repos-9dg52: a ke tool id or topic must never resolve outside the KE vault (defend-attack on workbench #179).
// ke-path.ts holds the pure path logic (no pi imports) so this test runs under plain `bun test`.
// Claude-Edit: a
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { resolveEntryPath, resolveTopicDir } from "./ke-path.ts";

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
