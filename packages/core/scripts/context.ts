#!/usr/bin/env bun
/**
 * The context store from a terminal.
 *
 *   bun run context import [--dry]          copy Claude Code's auto-memory in (private)
 *   bun run context list                     what's in it
 *   bun run context search "<message>" [--untrusted] [--budget 1200]
 *   bun run context eval [--set <file>]      score retrieval on a labelled set
 *
 * The eval set lives in the data dir (`context-eval.json`), not the repo: its
 * messages and labels are about the owner's own projects. Shape:
 *   [{ "text": "print me a bracket", "expect": ["feedback-filament-cost.md"] },
 *    { "text": "lol", "expect": [] }]
 * `expect` names memory files (the end of an item's `source`); an empty list
 * means nothing should come back.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveDataDir } from "@choomfie/shared";
import { MemoryStore } from "../lib/memory.ts";
import { DEFAULT_FLOOR, type ScoredItem } from "../lib/context-store.ts";
import { importClaudeMemory, memoryDirs, memoryItems, parseMemoryFile } from "../lib/context-import.ts";

const [command = "help", ...rest] = process.argv.slice(2);
const flag = (name: string) => rest.includes(`--${name}`);
const option = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

const dataDir = resolveDataDir();
const memory = new MemoryStore(join(dataDir, "choomfie.db"), { embeddingProvider: null });
const store = memory.context;
const projectsDir = join(homedir(), ".claude", "projects");

async function main(): Promise<number> {
  if (command === "import") {
    const dirs = memoryDirs(projectsDir);
    if (flag("dry")) {
      for (const dir of dirs) {
        for (const f of (await import("node:fs")).readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md")) {
          const file = parseMemoryFile(readFileSync(join(dir, f), "utf8"), f);
          const items = file ? memoryItems(file) : [];
          console.log(`${String(items.length).padStart(2)} ${file?.type.padEnd(8) ?? "?       "} ${dir.split("/").at(-2)}/${f}  ${file?.description.slice(0, 90) ?? ""}`);
        }
      }
    }
    const report = importClaudeMemory(store, dirs, { dryRun: flag("dry") });
    console.log(`${flag("dry") ? "Would import" : "Imported"} ${report.items} items from ${report.files} memory files in ${dirs.length} projects; removed ${report.removed} gone; skipped ${report.skipped.length}: ${report.skipped.join(", ") || "none"}`);
    if (!flag("dry")) {
      const t0 = Date.now();
      const n = await store.embedMissing().catch((e) => (console.error(`Not embedded yet (is Ollama running?): ${e.message}`), 0));
      if (n) console.log(`Embedded ${n} in ${Date.now() - t0} ms.`);
    }
    return 0;
  }

  if (command === "list") {
    for (const item of store.all()) console.log(`${String(item.id).padStart(4)} ${item.kind.padEnd(7)} ${item.sensitivity.padEnd(7)} ${item.scope || "-"} ${item.source || "-"}  ${item.content.slice(0, 80).replace(/\n/g, " ")}`);
    return 0;
  }

  if (command === "search") {
    const text = rest.filter((a) => !a.startsWith("--") && a !== option("budget"))[0];
    if (!text) return usage();
    const t0 = Date.now();
    const items = await store.retrieve(text, { trusted: !flag("untrusted"), budgetChars: Number(option("budget") ?? 1_200), record: false });
    console.log(`${items.length} items in ${Date.now() - t0} ms`);
    for (const i of items) console.log(`  ${i.score.toFixed(3)} ${i.source || `#${i.id}`}\n      ${i.content.slice(0, 160).replace(/\n/g, " ")}`);
    return 0;
  }

  if (command === "eval") return evaluate(option("set") ?? join(dataDir, "context-eval.json"));

  return usage();
}

function usage(): number {
  console.log("bun run context import [--dry] | list | search \"<message>\" [--untrusted] [--budget N] | eval [--set file]");
  return 1;
}

type Case = { text: string; expect: string[] };

async function evaluate(path: string): Promise<number> {
  if (!existsSync(path)) {
    console.error(`No eval set at ${path}`);
    return 1;
  }
  const cases = JSON.parse(readFileSync(path, "utf8")) as Case[];
  await store.embedMissing();
  // Every candidate with its score, once; the floors are compared offline.
  const runs: { c: Case; items: ScoredItem[]; ms: number }[] = [];
  for (const c of cases) {
    const t0 = Date.now();
    const items = await store.retrieve(c.text, { trusted: true, budgetChars: 1e9, floor: 0, max: 50, record: false });
    runs.push({ c, items, ms: Date.now() - t0 });
  }
  const fileOf = (i: ScoredItem) => i.source.split("/").at(-1) ?? "";
  const BUDGET = 1_200;
  console.log(`${cases.length} messages (${cases.filter((c) => c.expect.length).length} with something to find), budget ${BUDGET} chars, max 6`);
  console.log("floor  found  top1  precision  quiet-on-chat  avg chars");
  for (const floor of [0.45, 0.5, 0.55, 0.6, 0.65, 0.7]) {
    let found = 0, top1 = 0, wanted = 0, returned = 0, relevant = 0, chat = 0, quiet = 0, chars = 0;
    for (const { c, items } of runs) {
      const picked: ScoredItem[] = [];
      let used = 0;
      for (const i of items.filter((i) => i.score >= floor)) {
        if (picked.length >= 6) break;
        if (used + i.content.length > BUDGET) continue;
        picked.push(i);
        used += i.content.length;
      }
      chars += used;
      returned += picked.length;
      relevant += picked.filter((i) => c.expect.includes(fileOf(i))).length;
      if (!c.expect.length) {
        chat++;
        if (!picked.length) quiet++;
        continue;
      }
      wanted++;
      if (picked.some((i) => c.expect.includes(fileOf(i)))) found++;
      if (picked[0] && c.expect.includes(fileOf(picked[0]))) top1++;
    }
    const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "-").padStart(4);
    console.log(`${floor.toFixed(2)}${floor === DEFAULT_FLOOR ? "*" : " "}  ${pct(found, wanted)}   ${pct(top1, wanted)}   ${pct(relevant, returned)}       ${pct(quiet, chat)}        ${Math.round(chars / runs.length)}`);
  }
  if (flag("misses")) {
    for (const { c, items } of runs) {
      const best = items[0];
      const hit = items.findIndex((i) => c.expect.includes(fileOf(i)));
      console.log(`${c.expect.length ? (hit === 0 ? "ok  " : "MISS") : "chat"} ${c.text.slice(0, 60).padEnd(60)} best ${best ? `${best.score.toFixed(2)} ${fileOf(best)}` : "-"}${c.expect.length && hit !== 0 ? ` | expected at #${hit + 1}${hit >= 0 ? ` (${items[hit].score.toFixed(2)})` : ""}` : ""}`);
    }
  }
  const ms = runs.map((r) => r.ms).sort((a, b) => a - b);
  console.log(`latency median ${ms[Math.floor(ms.length / 2)]} ms, p90 ${ms[Math.floor(ms.length * 0.9)]} ms`);
  return 0;
}

const code = await main();
memory.close();
process.exit(code);
