// repos-sbxv4: an unreadable ledger must deny an out-of-lane write cleanly
// (one-line reason naming the ledger and the manual restore), never throw.
import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkWritePath } from "./check";

test("corrupt ledger: out-of-lane write is denied with a one-line reason, no throw", () => {
  const home = `/home/lane-check-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const sandbox = mkdtempSync(join(tmpdir(), "lane-corrupt-"));
  try {
    const db = join(sandbox, "ledger.db");
    // Valid SQLite header, garbage after it: open succeeds, the query fails (SQLITE_CORRUPT / NOTADB).
    const buf = Buffer.alloc(8192, 0xab);
    Buffer.from("SQLite format 3\0").copy(buf, 0);
    writeFileSync(db, buf);

    let v: ReturnType<typeof checkWritePath> | undefined;
    expect(() => { v = checkWritePath("/usr/share/doc/x", { home, db }); }).not.toThrow();
    expect(v!.ok).toBe(false);
    const reason = (v as { ok: false; reason: string }).reason;
    expect(reason).toContain(db);
    expect(reason.toLowerCase()).toContain("unreadable");
    expect(reason.toLowerCase()).toContain("restore");
    expect(reason).not.toMatch(/\n\s+at /); // no stack trace
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("ledger that cannot be opened (a directory): same one-line deny, no throw", () => {
  const home = `/home/lane-check-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const sandbox = mkdtempSync(join(tmpdir(), "lane-open-"));
  try {
    const db = join(sandbox, "ledger.db");
    mkdirSync(db); // exists, but new Database() on a directory throws
    let v: ReturnType<typeof checkWritePath> | undefined;
    expect(() => { v = checkWritePath("/usr/share/doc/x", { home, db }); }).not.toThrow();
    expect(v!.ok).toBe(false);
    const reason = (v as { ok: false; reason: string }).reason;
    expect(reason).toContain(db);
    expect(reason.toLowerCase()).toContain("unreadable");
    expect(reason.toLowerCase()).toContain("restore");
    expect(reason).not.toContain("\n");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
