import { realpathSync, lstatSync, readdirSync, statSync } from "fs";
import { join, resolve, isAbsolute, sep } from "path";

/**
 * Resolve a KE entry id to an absolute path inside the vault.
 * Accepts: "topic/title.md", "topic/title", absolute path, or bare slug.
 * Throws if the resolved path would escape the vault root.
 */
export function resolveEntryPath(id: string, root: string): string {
  let p = id.trim();
  if (isAbsolute(p)) {
    return contain(p, root);
  }
  // Already has .md extension? Use as-is relative to root
  if (p.endsWith(".md")) {
    return contain(join(root, p), root);
  }
  // Has a slash → topic/slug, add .md
  if (p.includes("/")) {
    return contain(join(root, `${p}.md`), root);
  }
  // Bare slug: try to find it anywhere in the vault
  const found = findEntryBySlug(p, root);
  if (found) {
    return contain(found, root);
  }
  // Default: put in "notes/" topic
  return contain(join(root, `notes/${p}.md`), root);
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
 */
export function resolveTopicDir(topic: string, root: string): string {
  return contain(resolve(root, topic), root);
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
      lstatSync(candidate); // lstat: a dangling final symlink exists, so realpath below refuses it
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
