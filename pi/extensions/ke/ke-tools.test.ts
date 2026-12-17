// repos-9dg52: the ke_* tools wire ke-path's checks to the vault and the ke CLI. These tests drive each tool's
// execute() against a temp vault and a stub ke binary; the pi modules are mocked, so plain `bun test` runs it.
import { test, expect, mock } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, readFileSync, existsSync, chmodSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

mock.module("@earendil-works/pi-ai", () => ({ Type: new Proxy({}, { get: () => () => ({}) }) }));
mock.module("@earendil-works/pi-coding-agent", () => ({ defineTool: (t: any) => t }));

const root = realpathSync(mkdtempSync(join(tmpdir(), "ke-tools-")));
const outside = realpathSync(mkdtempSync(join(tmpdir(), "ke-tools-out-")));
const argLog = join(outside, "ke-args.log");
const keBin = join(outside, "ke-stub");
const failFlag = join(outside, "ke-fail");
writeFileSync(keBin, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${argLog}'\nif [ -e '${failFlag}' ]; then echo boom >&2; exit 1; fi\necho ok\n`);
chmodSync(keBin, 0o755);
process.env.KE_ROOT = root;
process.env.KE_BIN = keBin;

const tools: Record<string, any> = {};
const mod = await import("../ke-tools.ts");
const ext = mod.default;
ext({ registerTool: (t: any) => { tools[t.name] = t; } } as any);
const run = async (name: string, params: any) => (await tools[name].execute("id", params)).content[0].text as string;
const lastArgs = () => readFileSync(argLog, "utf-8").trim().split("\n");

mkdirSync(join(root, "notes"), { recursive: true });
symlinkSync(outside, join(root, "escape")); // a topic that passes TOPIC_RE but leads out of the vault
mkdirSync(join(root, ".git"), { recursive: true });
writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");

test("ke_add writes a new entry inside the vault and refuses a duplicate", async () => {
  expect(await run("ke_add", { topic: "notes", title: "First Note", content: "body" })).toContain("Added: notes/first-note.md");
  expect(readFileSync(join(root, "notes", "first-note.md"), "utf-8")).toContain("body");
  expect(await run("ke_add", { topic: "notes", title: "First Note", content: "again" })).toContain("already exists");
});

test("ke_add refuses an empty slug, an escaping topic, and a planted link", async () => {
  expect(await run("ke_add", { topic: "notes", title: "!!!", content: "x" })).toContain("at least one letter");
  expect(await run("ke_add", { topic: "../out", title: "x", content: "x" })).toContain("topic must be plain");
  expect(await run("ke_add", { topic: ".git", title: "hooks", content: "x" })).toContain("topic must be plain");
  expect(await run("ke_add", { topic: "escape", title: "x", content: "x" })).toContain("outside the KE vault");
  symlinkSync(join(outside, "pwned.md"), join(root, "notes", "trap.md"));
  expect(await run("ke_add", { topic: "notes", title: "trap", content: "PWNED" })).toContain("symlink");
  expect(existsSync(join(outside, "pwned.md"))).toBe(false);
});

test("ke_update keeps frontmatter, refuses non-entries and unparsed frontmatter", async () => {
  expect(await run("ke_update", { id: "notes/first-note", content: "new body" })).toContain("Updated: notes/first-note.md");
  const text = readFileSync(join(root, "notes", "first-note.md"), "utf-8");
  expect(text).toContain('title: "First Note"');
  expect(text).toContain("new body");
  expect(await run("ke_update", { id: join(root, ".git", "HEAD"), content: "x" })).toContain("not a KE entry");
  expect(readFileSync(join(root, ".git", "HEAD"), "utf-8")).toBe("ref: refs/heads/main\n");
  expect(await run("ke_update", { id: "/etc/passwd", content: "x" })).toContain("outside the KE vault");
  writeFileSync(join(root, "notes", "crlf.md"), "---\r\ntitle: keep\r\n---\r\nbody\r\n");
  expect(await run("ke_update", { id: "notes/crlf.md", content: "x" })).toContain("could not parse");
  expect(readFileSync(join(root, "notes", "crlf.md"), "utf-8")).toContain("title: keep");
  mkdirSync(join(root, "notes", "dir.md"));
  expect(await run("ke_update", { id: "notes/dir.md", content: "x" })).toContain("not found");
});

test("ke_get reads an entry and refuses paths outside the vault", async () => {
  expect(await run("ke_get", { id: "first-note" })).toContain("new body");
  expect(await run("ke_get", { id: "../../etc/passwd" })).toContain("outside the KE vault");
});

test("ke_list passes a plain topic and refuses globs, dot dirs and flags", async () => {
  await run("ke_list", { topic: "notes" });
  expect(lastArgs().slice(-2)).toEqual(["list", "notes"]);
  for (const bad of ["{..,notes}", "**", "../x", ".git", "--help", "notes/*"]) {
    expect(await run("ke_list", { topic: bad })).toContain("topic must be plain");
  }
  // passes the shape rule, so only the containment check stops it
  expect(await run("ke_list", { topic: "escape" })).toContain("outside the KE vault");
  expect(await run("ke_list", { topic: "escape/sub" })).toContain("outside the KE vault");
});

test("ke_search passes the query as one argument and validates it", async () => {
  await run("ke_search", { query: "two words", limit: 3 });
  expect(lastArgs().slice(-4)).toEqual(["search", "two words", "--limit", "3"]);
  expect(await run("ke_search", { query: "--full" })).toContain("must not start with -");
  for (const limit of [0, -1, 1.5, NaN, 1000]) {
    expect(await run("ke_search", { query: "x", limit })).toContain("limit must be");
  }
});

test("ke_update: BOM frontmatter is kept, a missing updated: line is added, a bare note gets frontmatter", async () => {
  writeFileSync(join(root, "notes", "bom.md"), "\uFEFF---\ntitle: \"Bom\"\ncreated: 2026-01-01\n---\nold\n");
  expect(await run("ke_update", { id: "notes/bom", content: "fresh" })).toContain("Updated");
  const bom = readFileSync(join(root, "notes", "bom.md"), "utf-8");
  expect(bom.startsWith("---\ntitle: \"Bom\"\ncreated: 2026-01-01\nupdated: ")).toBe(true);
  expect(bom).toContain("# Bom\n\nfresh");
  writeFileSync(join(root, "notes", "bare.md"), "just text\n");
  expect(await run("ke_update", { id: "notes/bare", content: "body" })).toContain("Updated");
  expect(readFileSync(join(root, "notes", "bare.md"), "utf-8")).toMatch(/^---\nupdated: \d{4}-\d{2}-\d{2}\n---\n\n# bare\n\nbody/);
});

test("frontmatter round-trips awkward titles; only created/updated stay plain dates", () => {
  for (const title of ['say "hi"', "`code`", "*star", "> quote", "2026-12-16", "a: b # c"]) {
    const text = mod.formatFrontmatter({ title, created: "2026-12-16" });
    expect(text).toContain(`title: ${JSON.stringify(title)}`);
    expect(text).toContain("created: 2026-12-16\n");
    expect(mod.parseFrontmatter(text + "body").data.title).toBe(title);
  }
});

test("a failing ke is surfaced, not swallowed", async () => {
  writeFileSync(failFlag, "");
  try {
    expect(await run("ke_search", { query: "x" })).toContain("boom");
    expect(await run("ke_add", { topic: "notes", title: "Reindex Fails", content: "x" })).toContain("Warning: reindex failed: boom");
    expect(await run("ke_update", { id: "notes/reindex-fails", content: "y" })).toContain("Warning: reindex failed: boom");
  } finally {
    rmSync(failFlag);
  }
});

test("ke_update never writes through a link at the entry name, even one inside the vault", async () => {
  writeFileSync(join(root, "notes", "target.md"), "---\ntitle: \"Target\"\n---\nkeep\n");
  symlinkSync(join(root, "notes", "target.md"), join(root, "notes", "alias.md"));
  expect(await run("ke_update", { id: "notes/alias", content: "overwrite" })).toContain("symlink");
  expect(readFileSync(join(root, "notes", "target.md"), "utf-8")).toContain("keep");
  expect(await run("ke_get", { id: "notes/alias" })).toContain("keep"); // reads may follow an in-vault link
});

test("parseFrontmatter reads what other tools write: single quotes, bad JSON strings, loose arrays", () => {
  const fm = mod.parseFrontmatter("---\na: 'it''s'\nb: \"bad \\q\"\nc: [x, 'y', \"z\"]\nd: [\"j\", \"k\"]\ne: plain\n---\nbody").data;
  expect(fm.a).toBe("it's");
  expect(fm.b).toBe("bad \\q");
  expect(fm.c).toEqual(["x", "y", "z"]);
  expect(fm.d).toEqual(["j", "k"]);
  expect(fm.e).toBe("plain");
});
