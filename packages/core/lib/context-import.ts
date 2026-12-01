/**
 * Claude Code's auto-memory → the context store. A one-way copy: the files
 * stay as they are, and a re-import replaces what an earlier one brought in.
 *
 * Each memory file is `---` frontmatter (`name`, `description`,
 * `metadata.type`) then markdown. Long files are split into chunks of about
 * `CHUNK_CHARS`, each opening with the memory's description, so a chunk found
 * on its own still says what it's about. `reference` memories are skipped:
 * they point at files and dashboards, and those go stale.
 *
 * Everything imported is `private`: these notes were written for the owner's
 * own sessions, not for a free API tier or a chat site.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { ContextStore } from "./context-store.ts";

export const SOURCE_PREFIX = "claude-memory:";
export const CHUNK_CHARS = 700;

export interface MemoryFile {
  name: string;
  description: string;
  type: string;
  body: string;
}

export function parseMemoryFile(text: string, fallbackName: string): MemoryFile | null {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return null;
  const field = (key: string) => {
    const line = m[1].match(new RegExp(`^\\s*${key}:\\s*(.*)$`, "m"))?.[1]?.trim() ?? "";
    return line.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  };
  return { name: field("name") || fallbackName, description: field("description"), type: field("type"), body: m[2].trim() };
}

/** Paragraph-sized pieces, packed up to `max` characters; a single overlong paragraph is cut at a line, else hard. */
export function chunkBody(body: string, max = CHUNK_CHARS): string[] {
  const paras = body
    .split(/\n\s*\n|(?=^#{1,3} )/m)
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((p) => splitLong(p, max));
  const out: string[] = [];
  let cur = "";
  for (const p of paras) {
    if (cur && cur.length + 2 + p.length > max) {
      out.push(cur);
      cur = p;
    } else cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) out.push(cur);
  return out;
}

function splitLong(p: string, max: number): string[] {
  if (p.length <= max) return [p];
  const out: string[] = [];
  let cur = "";
  for (const line of p.split("\n")) {
    for (let i = 0; i < line.length; i += max) {
      const part = line.slice(i, i + max);
      if (cur && cur.length + 1 + part.length > max) {
        out.push(cur);
        cur = part;
      } else cur = cur ? `${cur}\n${part}` : part;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** The store items for one memory file: each chunk led by the description. */
export function memoryItems(file: MemoryFile): string[] {
  if (file.type === "reference" || !file.body) return [];
  const head = file.description || file.name;
  return chunkBody(file.body).map((c) => `${head}. ${c}`);
}

/** `~/.claude/projects/<project>/memory` folders, leaving out temporary projects (scratchpads, /tmp). */
export function memoryDirs(projectsDir: string): string[] {
  if (!existsSync(projectsDir)) return [];
  return readdirSync(projectsDir)
    .filter((p) => !/-private-tmp|-tmp-|scratchpad/.test(p))
    .map((p) => join(projectsDir, p, "memory"))
    .filter((d) => existsSync(d) && statSync(d).isDirectory());
}

export interface ImportReport {
  files: number;
  items: number;
  skipped: string[];
  removed: number;
}

export function importClaudeMemory(store: ContextStore, dirs: string[], opts: { dryRun?: boolean } = {}): ImportReport {
  const report: ImportReport = { files: 0, items: 0, skipped: [], removed: 0 };
  const seen = new Set<string>();
  const projects = new Set<string>();
  for (const dir of dirs) {
    const project = basename(join(dir, ".."));
    projects.add(project);
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md")) {
      const file = parseMemoryFile(readFileSync(join(dir, f), "utf8"), f.replace(/\.md$/, ""));
      const source = `${SOURCE_PREFIX}${project}/${f}`;
      if (!file) {
        report.skipped.push(`${project}/${f} (no frontmatter)`);
        continue;
      }
      const items = memoryItems(file);
      if (!items.length) {
        report.skipped.push(`${project}/${f} (${file.type || "empty"})`);
        continue;
      }
      seen.add(source);
      report.files++;
      report.items += items.length;
      if (!opts.dryRun) store.replaceSource(source, items.map((content) => ({ content, kind: "memory", sensitivity: "private", tags: `imported,${file.type}` })));
    }
  }
  // A memory file deleted since the last import goes from the store too (only in the folders read this time).
  for (const source of store.sources(SOURCE_PREFIX)) {
    if (seen.has(source) || !projects.has(source.slice(SOURCE_PREFIX.length).split("/")[0])) continue;
    report.removed++;
    if (!opts.dryRun) store.removeSource(source);
  }
  return report;
}
