import { realpathSync, lstatSync, readdirSync, openSync, closeSync, writeFileSync, constants } from "fs";
import { join, resolve, isAbsolute, sep, relative } from "path";

/**
 * Resolve a KE entry id to an absolute path inside the vault.
 * Accepts: "topic/title.md", "topic/title", absolute path, or bare slug.
 * Throws if the resolved path would escape the vault root.
 */
export function resolveEntryPath(id: string, root: string): string {
  return entryOnly(contain(candidatePath(id.trim(), root), root), root);
}

/**
 * resolveEntryPath for a write to an existing entry (ke_update). Same rule as resolveWriteTarget:
 * never write through a link at the entry name, even one that resolves back inside the vault,
 * since that silently rewrites a different entry.
 */
export function resolveUpdatePath(id: string, root: string): string {
  const cand = candidatePath(id.trim(), root);
  if (lstatOrNull(cand)?.isSymbolicLink()) throw new Error(`ke: ${cand} is a symlink; refusing to write through it`);
  return entryOnly(contain(cand, root), root);
}

function lstatOrNull(p: string) {
  try { return lstatSync(p); } catch { return null; }
}

// The path an id names, before containment.
function candidatePath(p: string, root: string): string {
  if (isAbsolute(p)) return p;
  // Already has .md extension? Use as-is relative to root
  if (p.endsWith(".md")) return join(root, p);
  // Has a slash → topic/slug, add .md
  if (p.includes("/")) return join(root, `${p}.md`);
  // Bare slug: try to find it anywhere in the vault; default: put in "notes/" topic
  return findEntryBySlug(p, root) ?? join(root, `notes/${p}.md`);
}

/**
 * An entry is a .md file that is not under a dot path (.git, .obsidian).
 * Absolute ids skipped the .md rule, so ke_update could overwrite .git/HEAD or a hook.
 */
function entryOnly(p: string, root: string): string {
  const rel = relative(realpathSync(root), p);
  if (!p.toLowerCase().endsWith(".md") || rel.split(sep).some((s) => s.startsWith("."))) {
    throw new Error(`ke: ${p} is not a KE entry (a .md file outside dot dirs)`);
  }
  return p;
}

export function slugify(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

/** Create a new entry; "wx" fails on anything already at the path, a link planted after the check included. */
export function writeNewEntry(p: string, text: string): void {
  writeFileSync(p, text, { encoding: "utf-8", flag: "wx" });
}

/**
 * Overwrite an existing entry without following a link at the entry name, even one planted after the check.
 * ponytail: O_NOFOLLOW guards the last component only; a parent dir swapped for a link between check and
 * open is not caught. Use openat-style dir fds if agents ever race the vault.
 */
export function overwriteEntry(p: string, text: string): void {
  const fd = openSync(p, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
  try { writeFileSync(fd, text, "utf-8"); } finally { closeSync(fd); }
}

/**
 * Search the vault for a file named slug.md.
 * Returns the absolute path or null if not found.
 */
export function findEntryBySlug(slug: string, root: string): string | null {
  const target = `${slug}.md`;
  function walk(dir: string): string | null {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "_index") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          const r = walk(full);
          if (r) return r;
        } else if (entry.isFile() && entry.name === target) {
          return full;
        }
      }
    } catch { /* skip unreadable dirs */ }
    return null;
  }
  return walk(root);
}

/**
 * Resolve a topic directory inside the vault.
 * Throws if the resolved path would escape the vault root.
 *
 * Containing a directory is NOT enough to contain a write: the entry name under
 * it can itself be a symlink. Writes must go through resolveWriteTarget.
 */
export function resolveTopicDir(topic: string, root: string): string {
  return contain(resolve(root, topic), root);
}

/**
 * Resolve the absolute path a WRITE (ke_add) should land at.
 *
 * resolveTopicDir only contains the topic directory; ke_add then built its file
 * with a bare join(targetDir, slug). A symlink planted at the entry name was
 * never examined, so writeFileSync followed it out of the vault — confirmed
 * live: a dangling `notes/pwn.md -> <outside>/pwned.md` made ke_add write
 * "PWNED" to <outside>/pwned.md. The duplicate check (existsSync) follows
 * symlinks too, so it only caught links whose target already existed; a dangling
 * link sailed past it. Repos-9dg52.
 *
 * Writes get a stricter rule than reads: the entry itself must be a regular
 * file (or not exist yet). Never write through a link, even one that resolves
 * back inside the vault, since that silently overwrites a different entry.
 * Parent directories are still allowed to be links as long as contain() keeps
 * the result inside the vault.
 */
export function resolveWriteTarget(p: string, root: string): string {
  const abs = isAbsolute(p) ? p : join(root, p);
  const target = abs.toLowerCase().endsWith(".md") ? abs : `${abs}.md`;

  // Inspect the entry that will actually be written, before contain() resolves
  // anything away. lstat (not stat) so a dangling link is still seen as a link.
  let st;
  try {
    st = lstatSync(target);
  } catch {
    st = null; // does not exist yet — the normal ke_add case
  }
  if (st?.isSymbolicLink()) {
    throw new Error(`ke: ${target} is a symlink; refusing to write through it`);
  }
  if (st && !st.isFile()) {
    throw new Error(`ke: ${target} is not a regular file`);
  }

  return entryOnly(contain(target, root), root);
}

/**
 * Ensure a path is inside the vault root, resolving symlinks.
 * Finds the deepest existing ancestor, resolves it, and appends the rest.
 * Throws if the result is outside the vault.
 */
export function contain(p: string, root: string): string {
  const r = realpathSync(root);
  const abs = resolve(p);

  // Find the deepest existing ancestor
  let candidate = abs;
  while (true) {
    try {
      lstatSync(candidate);
      break;
    } catch {
      const parent = resolve(candidate, "..");
      if (parent === candidate) {
        throw new Error(`ke: ${p} is outside the KE vault (${r})`);
      }
      candidate = parent;
    }
  }

  let realExisting;
  try {
    realExisting = realpathSync(candidate);
  } catch {
    throw new Error(`ke: ${p} is outside the KE vault (${r})`);
  }

  // Append the non-existing rest
  const suffix = abs.slice(candidate.length);
  const resolved = realExisting + suffix;

  if (resolved !== r && !resolved.startsWith(r + sep)) {
    throw new Error(`ke: ${p} is outside the KE vault (${r})`);
  }

  return resolved;
}
