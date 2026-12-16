/**
 * KE Tools Extension
 * Registers ke_search, ke_add, ke_update, ke_get, ke_list as pi-native tools
 * for Knowledge Extraction operations. Works with the same markdown+YAML
 * frontmatter vault format as the ke CLI (~/vault/ke/).
 */

import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "child_process";
import { existsSync, readFileSync, mkdirSync, statSync } from "fs";
import { join, basename, dirname } from "path";
import os from "os";
import { resolveEntryPath, resolveUpdatePath, resolveWriteTarget, resolveTopicDir, slugify, writeNewEntry, overwriteEntry } from "./ke/ke-path.ts";

const KE_ROOT = process.env.KE_ROOT || join(os.homedir(), "vault", "ke");
const KE_BIN = process.env.KE_BIN || join(os.homedir(), ".bun", "bin", "ke");

function runKe(args: string[], timeoutMs = 60000): { success: boolean; output: string } {
  try {
    // No shell: a query holding a backtick or $( ) is data, never a command.
    const result = execFileSync(KE_BIN, args, {
      timeout: timeoutMs,
      encoding: "utf-8",
      maxBuffer: 1024 * 1024 * 10, // 10MB
    });
    return { success: true, output: result };
  } catch (e: any) {
    const msg = e.stdout ? `${e.stdout}\n${e.stderr}` : e.stderr || e.message;
    return { success: false, output: msg.trim() };
  }
}



export function parseFrontmatter(text: string): { data: Record<string, any>; body: string } {
  const lines = text.split("\n");
  if (lines[0] !== "---") return { data: {}, body: text };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") { end = i; break; }
  }
  if (end < 0) return { data: {}, body: text };
  // Simple YAML parsing for common frontmatter fields
  const data: Record<string, any> = {};
  for (let i = 1; i < end; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const raw = line.slice(colon + 1).trim();
    let val: any = raw;
    // Read back what formatFrontmatter writes: JSON strings and JSON arrays. Stripping the quotes alone left the
    // escapes in, so every update doubled them. The fallbacks keep notes written by other tools readable.
    // ponytail: line-based reader, block lists and folded text are not read. It is used for single-line fields only
    // (the title); updates go through touchFrontmatter, which never re-serialises. Use a YAML parser if more is needed.
    if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
      try { val = JSON.parse(raw); } catch { val = raw.slice(1, -1); }
    } else if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
      val = raw.slice(1, -1).replace(/''/g, "'");
    } else if (raw.startsWith("[") && raw.endsWith("]")) {
      try { val = JSON.parse(raw); } catch { val = raw.slice(1, -1).split(",").map(s => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean); }
    }
    data[key] = val;
  }
  return { data, body: lines.slice(end + 1).join("\n") };
}

const DATE_KEYS = new Set(["created", "updated"]);

export function formatFrontmatter(data: Record<string, any>): string {
  let yaml = "---\n";
  for (const [key, val] of Object.entries(data)) {
    if (val === undefined || val === null || val === "") continue;
    if (Array.isArray(val)) {
      yaml += `${key}: [${val.map(v => JSON.stringify(String(v))).join(", ")}]\n`;
    } else {
      const s = String(val);
      // Dates stay plain (readers expect a date); every other scalar is written as a JSON string, which is valid YAML.
      // The old test quoted only on : # [ { and wrote values starting with ` * > " unquoted, which YAML cannot parse.
      // Only the date keys stay plain: a title that looks like a date must still load as a string.
      yaml += DATE_KEYS.has(key) && /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${key}: ${s}\n` : `${key}: ${JSON.stringify(s)}\n`;
    }
  }
  return yaml + "---\n";
}

// Update path: keep the note's frontmatter exactly as written and change only the updated: line. Re-serialising
// through the line-based reader dropped block-list tags and folded summaries from notes the ke CLI wrote.
function touchFrontmatter(text: string, date: string): string | null {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) return null;
  const line = `updated: ${date}`;
  const fm = /^updated:.*$/m.test(m[1]) ? m[1].replace(/^updated:.*$/m, line) : `${m[1]}\n${line}`;
  return `---\n${fm}\n---\n`;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// ke has no `--`; it strips any argv element that starts with "--" as a flag, so refuse a value shaped like one.
function looksLikeFlag(v: string): boolean {
  return v.trim().startsWith("-");
}

// ke list globs `<topic>/**/*.md`, so path containment is not enough: braces or ** would reach outside it.
// A topic is plain path segments that never start with a dot (no .., no dot dirs, no glob characters).
export const TOPIC_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;

// A FIFO or directory named x.md would hang or fail the synchronous read; only a regular file is an entry.
function isEntryFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

// ── ke_search ──────────────────────────────────────────────────────────────

const keSearchTool = defineTool({
  name: "ke_search",
  label: "KE Search",
  description: "Semantic search across the Knowledge Engine vault. Returns ranked matches with scores, titles, summaries, and paths.",
  parameters: Type.Object({
    query: Type.String({ description: "Search query string" }),
    limit: Type.Optional(Type.Number({ description: "Max results to return (default 10)" })),
  }),
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    const limit = params.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return { content: [{ type: "text", text: "Error: limit must be a whole number from 1 to 100" }] };
    if (looksLikeFlag(params.query)) return { content: [{ type: "text", text: "Error: query must not start with -" }] };
    const result = runKe(["search", params.query, "--limit", String(limit)]);
    return {
      content: [{ type: "text", text: result.output }],
      details: { success: result.success, query: params.query, limit },
    };
  },
});

// ── ke_add ─────────────────────────────────────────────────────────────────

const keAddTool = defineTool({
  name: "ke_add",
  label: "KE Add",
  description: "Add a new finding/learning to the Knowledge Engine vault. Accepts a topic/title and content, creates a markdown note with proper frontmatter, and reindexes the KB.",
  parameters: Type.Object({
    topic: Type.String({ description: "Topic directory (e.g. 'fixes', 'decisions', 'facts'). If path has slashes, treated as topic/subtopic." }),
    title: Type.String({ description: "Title of the entry" }),
    content: Type.String({ description: "Markdown content of the finding" }),
    tags: Type.Optional(Type.Array(Type.String(), { description: "Tags for the entry (e.g. ['bugfix', 'urgent'])" })),
  }),
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    // Validate inputs
    if (!params.topic?.trim()) return { content: [{ type: "text", text: "Error: topic is required" }] };
    if (!params.title?.trim()) return { content: [{ type: "text", text: "Error: title is required" }] };

    const slug = slugify(params.title);
    if (!slug) return { content: [{ type: "text", text: "Error: title needs at least one letter or digit" }] };
    const topicDir = params.topic.trim();
    // Same topic rule as ke_list, so every topic ke_add makes can be listed.
    if (!TOPIC_RE.test(topicDir)) return { content: [{ type: "text", text: "Error: topic must be plain path segments (letters, digits, _ . -), not starting with . or -" }] };
    let targetPath: string;
    try {
      // Contain the whole entry path, not just its topic dir: a symlink at the
      // entry name would otherwise send writeFileSync outside the vault.
      targetPath = resolveWriteTarget(join(topicDir, `${slug}.md`), KE_ROOT);
    } catch (e: any) {
      return { content: [{ type: "text", text: `Error: ${e.message}` }] };
    }
    const targetDir = dirname(targetPath);

    // Check for duplicate
    if (existsSync(targetPath)) {
      return {
        content: [{ type: "text", text: `Error: entry already exists at ${join(topicDir, `${slug}.md`)}. Use ke_update instead.` }],
        details: { success: false, path: join(topicDir, `${slug}.md`) },
      };
    }

    // Create directory
    try {
      mkdirSync(targetDir, { recursive: true });
    } catch (e: any) {
      return { content: [{ type: "text", text: `Error creating directory: ${e.message}` }] };
    }

    // Build frontmatter
    const now = today();
    const fm: Record<string, any> = {
      title: params.title,
      created: now,
      updated: now,
      tags: params.tags || [topicDir.split("/")[0]],
      aliases: [],
      summary: params.content.split("\n").find(l => l.trim() && !l.startsWith("#"))?.trim().slice(0, 200) || "",
      visibility: "private",
    };

    // Write the note
    const body = `# ${params.title}\n\n${params.content}\n`;
    const fullContent = formatFrontmatter(fm) + "\n" + body;
    try {
      writeNewEntry(targetPath, fullContent);
    } catch (e: any) {
      return { content: [{ type: "text", text: `Error writing file: ${e.message}` }] };
    }

    // Reindex
    const compile = runKe(["compile"]);
    const relPath = join(topicDir, `${slug}.md`);
    const msg = `Added: ${relPath}${compile.success ? "" : `\nWarning: reindex failed: ${compile.output}`}`;
    return {
      content: [{ type: "text", text: msg }],
      details: { success: true, path: relPath, title: params.title },
    };
  },
});

// ── ke_update ──────────────────────────────────────────────────────────────

const keUpdateTool = defineTool({
  name: "ke_update",
  label: "KE Update",
  description: "Update an existing Knowledge Engine entry. Accepts the entry id/path and replacement content. Preserves existing frontmatter (title, created) while updating content and updated timestamp.",
  parameters: Type.Object({
    id: Type.String({ description: "Entry identifier: path relative to vault (e.g. 'fixes/my-fix.md'), topic/slug, or bare slug to search for" }),
    content: Type.String({ description: "New markdown content for the entry" }),
  }),
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    let absPath: string;
    try {
      absPath = resolveUpdatePath(params.id, KE_ROOT);
    } catch (e: any) {
      return { content: [{ type: "text", text: `Error: ${e.message}` }] };
    }

    if (!isEntryFile(absPath)) {
      return {
        content: [{ type: "text", text: `Error: entry not found for id "${params.id}". Searched at: ${absPath}` }],
        details: { success: false, id: params.id },
      };
    }

    // Read existing
    let existing: string;
    try {
      // A leading BOM would hide the frontmatter from both parsers; drop it.
      existing = readFileSync(absPath, "utf-8").replace(/^\uFEFF/, "");
    } catch (e: any) {
      return { content: [{ type: "text", text: `Error reading entry: ${e.message}` }] };
    }

    const { data: fm } = parseFrontmatter(existing);

    // Update timestamp; the rest of the frontmatter is kept as written.
    fm.updated = today();
    const touched = touchFrontmatter(existing, fm.updated);
    // A note that opens with --- but did not parse (CRLF, no newline after the closing ---) would lose its
    // title, created and tags if rewritten from scratch; refuse instead.
    if (touched === null && existing.startsWith("---")) {
      return { content: [{ type: "text", text: `Error: could not parse the frontmatter of ${params.id}; not rewriting it` }] };
    }
    const head = touched ?? formatFrontmatter(fm);

    // Rebuild content
    const body = `# ${fm.title || basename(absPath, ".md")}\n\n${params.content}\n`;
    const fullContent = head + "\n" + body;
    try {
      overwriteEntry(absPath, fullContent);
    } catch (e: any) {
      return { content: [{ type: "text", text: `Error writing updated entry: ${e.message}` }] };
    }

    // Reindex
    const compile = runKe(["compile"]);
    const relPath = absPath.replace(KE_ROOT + "/", "");
    const msg = `Updated: ${relPath}${compile.success ? "" : `\nWarning: reindex failed: ${compile.output}`}`;
    return {
      content: [{ type: "text", text: msg }],
      details: { success: true, path: relPath },
    };
  },
});

// ── ke_get ─────────────────────────────────────────────────────────────────

const keGetTool = defineTool({
  name: "ke_get",
  label: "KE Get",
  description: "Retrieve a specific Knowledge Engine entry by its path or slug. Returns the full markdown content with frontmatter.",
  parameters: Type.Object({
    id: Type.String({ description: "Entry identifier: path relative to vault (e.g. 'fixes/my-fix.md'), topic/slug, or bare slug to search for" }),
  }),
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    let absPath: string;
    try {
      absPath = resolveEntryPath(params.id, KE_ROOT);
    } catch (e: any) {
      return { content: [{ type: "text", text: `Error: ${e.message}` }] };
    }

    if (!isEntryFile(absPath)) {
      return {
        content: [{ type: "text", text: `Error: entry not found for id "${params.id}". Searched at: ${absPath}` }],
        details: { success: false, id: params.id },
      };
    }

    try {
      const content = readFileSync(absPath, "utf-8");
      const relPath = absPath.replace(KE_ROOT + "/", "");
      return {
        content: [{ type: "text", text: content }],
        details: { success: true, path: relPath },
      };
    } catch (e: any) {
      return { content: [{ type: "text", text: `Error reading entry: ${e.message}` }] };
    }
  },
});

// ── ke_list ────────────────────────────────────────────────────────────────

const keListTool = defineTool({
  name: "ke_list",
  label: "KE List",
  description: "List recent entries in the Knowledge Engine vault, optionally filtered by topic. Returns entries grouped by topic directory with titles and tags.",
  parameters: Type.Object({
    topic: Type.Optional(Type.String({ description: "Optional topic directory to filter by (e.g. 'fixes', 'decisions')" })),
  }),
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    const topic = params.topic?.trim();
    if (topic) {
      // ke list globs `<topic>/**/*.md` from the vault root, so an unchecked topic lists files outside it.
      try {
        if (!TOPIC_RE.test(topic)) throw new Error("topic must be plain path segments (letters, digits, _ . -), not starting with . or -");
        resolveTopicDir(topic, KE_ROOT);
      } catch (e: any) {
        return { content: [{ type: "text", text: `Error: ${e.message}` }] };
      }
    }
    const args = topic ? ["list", topic] : ["list"];
    const result = runKe(args, 30000);
    return {
      content: [{ type: "text", text: result.output }],
      details: { success: result.success, topic: params.topic || "all" },
    };
  },
});

// ── Register all tools ─────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  pi.registerTool(keSearchTool);
  pi.registerTool(keAddTool);
  pi.registerTool(keUpdateTool);
  pi.registerTool(keGetTool);
  pi.registerTool(keListTool);
}
