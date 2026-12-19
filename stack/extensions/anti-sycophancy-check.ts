/**
 * anti-sycophancy-check: pi twin of the Claude Stop hook ~/.claude/hooks/anti-sycophancy-check.sh.
 * On each assistant message, scans for sycophancy patterns and logs hits.
 * Fail-open: any error means no logging.
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const PATTERNS = [
  "Great question",
  "You're absolutely right",
  "That's a really",
  "Hope (this|that) helps",
  "Let me know if you'd like",
  "Just to clarify",
];

const LOG_DIR = join(process.env.HOME, ".cache/arc-skills");
const LOG_FILE = join(LOG_DIR, "anti-sycophancy.log");

function logHits(text: string): void {
  try {
    const hits: string[] = [];
    for (const p of PATTERNS) {
      if (new RegExp(p, "i").test(text)) {
        hits.push(p);
      }
    }
    if (hits.length > 0) {
      mkdirSync(LOG_DIR, { recursive: true });
      const entry = JSON.stringify({
        ts: new Date().toISOString(),
        hits,
      });
      appendFileSync(LOG_FILE, entry + "\n");
    }
  } catch { /* fail-open */ }
}

export default function (pi: ExtensionAPI) {
  if (process.env.ANTI_SYC === "off") return;

  pi.on("message", async (event) => {
    if (event.role !== "assistant") return;
    const text = typeof event.content === "string" ? event.content : "";
    if (!text) return;
    logHits(text);
  });
}
