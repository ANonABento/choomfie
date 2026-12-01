import { describe, expect, test } from "bun:test";
import { MemoryStore } from "../lib/memory.ts";
import { contextBlock, type Embedder } from "../lib/context-store.ts";
import { chunkBody, importClaudeMemory, memoryItems, parseMemoryFile } from "../lib/context-import.ts";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A fake model: one dimension per topic word, so similarity is "shares a topic". */
const TOPICS = ["printer", "robot", "github", "anime", "cake"];
function fakeEmbedder(): Embedder & { calls: number } {
  const e = {
    model: "fake",
    calls: 0,
    async embed(texts: string[]) {
      e.calls++;
      return texts.map((t) => TOPICS.map((w) => (t.toLowerCase().includes(w) ? 1 : 0.01)));
    },
  };
  return e;
}

function store() {
  const memory = new MemoryStore(":memory:", { embeddingProvider: null, contextEmbedder: fakeEmbedder() });
  return { memory, ctx: memory.context };
}

describe("context store", () => {
  test("returns the closest items above the floor, and nothing for an unrelated message", async () => {
    const { memory, ctx } = store();
    ctx.add({ content: "The owner's printer is a P1S" });
    ctx.add({ content: "The robot lives at trashcam.local" });
    const hits = await ctx.retrieve("print this on my printer", { trusted: true, budgetChars: 1000 });
    expect(hits.map((h) => h.content)).toEqual(["The owner's printer is a P1S"]);
    expect(await ctx.retrieve("hello there", { trusted: true, budgetChars: 1000 })).toEqual([]);
    memory.close();
  });

  test("private items only reach trusted brains; scoped items only their location", async () => {
    const { memory, ctx } = store();
    ctx.add({ content: "robot secret", sensitivity: "private" });
    ctx.add({ content: "robot in this channel only", scope: "chan-1" });
    ctx.add({ content: "robot for everyone" });
    const names = async (opts: { trusted: boolean; location?: string }) => (await ctx.retrieve("robot", { ...opts, budgetChars: 1000 })).map((h) => h.content).sort();
    expect(await names({ trusted: false })).toEqual(["robot for everyone"]);
    expect(await names({ trusted: true })).toEqual(["robot for everyone", "robot secret"]);
    expect(await names({ trusted: false, location: "chan-1" })).toEqual(["robot for everyone", "robot in this channel only"]);
    memory.close();
  });

  test("stays within the budget, skips what this conversation already has, and counts uses unless told not to", async () => {
    const { memory, ctx } = store();
    const long = ctx.add({ content: `robot ${"x".repeat(500)}` });
    const short = ctx.add({ content: "robot short" });
    expect((await ctx.retrieve("robot", { trusted: true, budgetChars: 100 })).map((h) => h.id)).toEqual([short]);
    expect((await ctx.retrieve("robot", { trusted: true, budgetChars: 1000, exclude: new Set([short]) })).map((h) => h.id)).toEqual([long]);
    await ctx.retrieve("robot", { trusted: true, budgetChars: 1000, record: false });
    const hits = (memory as unknown as { db: { query(s: string): { get(...a: unknown[]): unknown } } }).db.query("SELECT hits FROM archival_memory WHERE id = ?").get(short) as { hits: number };
    expect(hits.hits).toBe(1);
    memory.close();
  });

  test("no embedding model: retrieval returns nothing instead of failing", async () => {
    const memory = new MemoryStore(":memory:", { embeddingProvider: null, contextEmbedder: null });
    memory.context.add({ content: "robot" });
    expect(await memory.context.retrieve("robot", { trusted: true, budgetChars: 1000 })).toEqual([]);
    memory.close();
  });

  test("a block a brain reads", () => {
    expect(contextBlock([{ content: "P1S printer", kind: "memory" }, { content: "test before patching", kind: "lesson" }])).toBe(
      "<context>\n- Memory: P1S printer\n- Lesson: test before patching\n</context>",
    );
    expect(contextBlock([])).toBe("");
  });
});

describe("importing Claude Code memory", () => {
  const file = (type: string, body: string) => `---\nname: x\ndescription: "The gripper project"\nmetadata:\n  type: ${type}\n---\n\n${body}\n`;

  test("parses frontmatter and leads every chunk with the description; reference memories are skipped", () => {
    const parsed = parseMemoryFile(file("project", "Uses an STS3215 servo."), "x")!;
    expect(parsed).toMatchObject({ name: "x", description: "The gripper project", type: "project" });
    expect(memoryItems(parsed)).toEqual(["The gripper project. Uses an STS3215 servo."]);
    expect(memoryItems(parseMemoryFile(file("reference", "Keys live in ~/.keys"), "x")!)).toEqual([]);
  });

  test("long bodies split at paragraphs into chunks under the limit", () => {
    const body = Array.from({ length: 6 }, (_, i) => `Paragraph ${i} ${"word ".repeat(30)}`).join("\n\n");
    const chunks = chunkBody(body, 400);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 400)).toBe(true);
    expect(chunks.join("\n\n").replace(/\s+/g, " ")).toBe(body.replace(/\s+/g, " ").trim()); // nothing lost (paragraph ends trimmed)
  });

  test("an import is private, a re-import replaces, and a deleted file's items go", () => {
    const root = mkdtempSync(join(tmpdir(), "ctx-import-"));
    const dir = join(root, "-Users-me-proj", "memory");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "- index");
    writeFileSync(join(dir, "a.md"), file("project", "First version."));
    writeFileSync(join(dir, "b.md"), file("feedback", "Keep it simple."));
    const { memory, ctx } = store();
    try {
      expect(importClaudeMemory(ctx, [dir])).toMatchObject({ files: 2, items: 2, removed: 0 });
      writeFileSync(join(dir, "a.md"), file("project", "Second version."));
      rmSync(join(dir, "b.md"));
      expect(importClaudeMemory(ctx, [dir])).toMatchObject({ files: 1, items: 1, removed: 1 });
      expect(ctx.all().map((i) => [i.content, i.sensitivity, i.source])).toEqual([["The gripper project. Second version.", "private", "claude-memory:-Users-me-proj/a.md"]]);
    } finally {
      memory.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
