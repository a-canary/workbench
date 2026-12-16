/**
 * KE Tools Extension
 * Registers ke_search, ke_add, ke_update, ke_get, ke_list as pi-native tools
 * for Knowledge Extraction operations. Works with the same markdown+YAML
 * frontmatter vault format as the ke CLI (~/vault/ke/).
 */

import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "fs";
import { join, basename, dirname, isAbsolute } from "path";
import os from "os";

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

function resolveEntryPath(id: string): string {
  // Accept: "topic/title.md", "topic/title", absolute path, or bare slug
  let p = id.trim();
  if (isAbsolute(p)) return p;
  // Already has .md extension? Use as-is relative to KE_ROOT
  if (p.endsWith(".md")) return join(KE_ROOT, p);
  // Has a slash → topic/slug, add .md
  if (p.includes("/")) return join(KE_ROOT, `${p}.md`);
  // Bare slug: try to find it anywhere in the vault
  try {
    const found = findEntryBySlug(p);
    if (found) return found;
  } catch { /* fall through */ }
  // Default: put in "notes/" topic
  return join(KE_ROOT, `notes/${p}.md`);
}

function findEntryBySlug(slug: string): string | null {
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
  return walk(KE_ROOT);
}

function parseFrontmatter(text: string): { data: Record<string, any>; body: string } {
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

function formatFrontmatter(data: Record<string, any>): string {
  let yaml = "---\n";
  for (const [key, val] of Object.entries(data)) {
    if (val === undefined || val === null || val === "") continue;
    if (Array.isArray(val)) {
      yaml += `${key}: [${val.map(v => JSON.stringify(String(v))).join(", ")}]\n`;
    } else {
      const s = String(val);
      // Dates stay plain (readers expect a date); every other scalar is written as a JSON string, which is valid YAML.
      // The old test quoted only on : # [ { and wrote values starting with ` * > " unquoted, which YAML cannot parse.
      yaml += /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${key}: ${s}\n` : `${key}: ${JSON.stringify(s)}\n`;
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

function slugify(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

function entrySummary(absPath: string, data: Record<string, any>, body: string): string {
  const title = data.title || basename(absPath, ".md");
  const tags = Array.isArray(data.tags) ? ` #${data.tags.join(" #")}` : "";
  const updated = data.updated || data.created || "";
  return `${basename(absPath)}  ${title}${tags}${updated ? `  [${updated}]` : ""}`;
}

// ── ke_search ──────────────────────────────────────────────────────────────

const keSearchTool = defineTool({
  name: "ke_search",
  label: "KE Search",
  description: "Semantic search across the Knowledge Engine vault. Returns ranked matches with scores, titles, summaries, and paths. Use --format yaml via the limit parameter for structured output.",
  parameters: Type.Object({
    query: Type.String({ description: "Search query string" }),
    limit: Type.Optional(Type.Number({ description: "Max results to return (default 10)" })),
  }),
  async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
    const limit = params.limit ?? 10;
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
    const topicDir = params.topic.trim();
    const targetDir = join(KE_ROOT, topicDir);
    const targetPath = join(targetDir, `${slug}.md`);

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
      writeFileSync(targetPath, fullContent, "utf-8");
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
    const absPath = resolveEntryPath(params.id);

    if (!existsSync(absPath)) {
      return {
        content: [{ type: "text", text: `Error: entry not found for id "${params.id}". Searched at: ${absPath}` }],
        details: { success: false, id: params.id },
      };
    }

    // Read existing
    let existing: string;
    try {
      existing = readFileSync(absPath, "utf-8");
    } catch (e: any) {
      return { content: [{ type: "text", text: `Error reading entry: ${e.message}` }] };
    }

    const { data: fm } = parseFrontmatter(existing);

    // Update timestamp; the rest of the frontmatter is kept as written.
    fm.updated = today();
    const head = touchFrontmatter(existing, fm.updated) ?? formatFrontmatter(fm);

    // Rebuild content
    const body = `# ${fm.title || basename(absPath, ".md")}\n\n${params.content}\n`;
    const fullContent = head + "\n" + body;
    try {
      writeFileSync(absPath, fullContent, "utf-8");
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
    const absPath = resolveEntryPath(params.id);

    if (!existsSync(absPath)) {
      // Try searching by slug
      const found = findEntryBySlug(params.id.replace(/\.md$/, ""));
      if (found) {
        try {
          const content = readFileSync(found, "utf-8");
          return {
            content: [{ type: "text", text: `Found at: ${found.replace(KE_ROOT + "/", "")}\n\n${content}` }],
            details: { success: true, path: found.replace(KE_ROOT + "/", "") },
          };
        } catch (e: any) {
          return { content: [{ type: "text", text: `Error reading entry: ${e.message}` }] };
        }
      }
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
    const args = params.topic ? ["list", params.topic] : ["list"];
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
