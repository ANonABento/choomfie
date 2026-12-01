/**
 * The context store: one notebook every brain reads from (docs/brains-plan.md,
 * "Context and memory"). Items live in `archival_memory`, so `save_memory` /
 * `search_memory` see the same rows; this adds what retrieval needs:
 *
 * - kind: `memory` (a fact about the owner, people, projects), `lesson` (what
 *   a task taught, tagged with its mode), `knowhow` (mode guidance, tool guides).
 * - scope: "" for everywhere, else a location id (a channel, thread or DM).
 * - sensitivity: `private` goes only to trusted brains (Claude, local models);
 *   `normal` may go to any brain. Free API tiers and chat sites keep or train
 *   on what they're sent.
 * - source: where an imported item came from, so a re-import replaces it.
 *
 * Retrieval embeds the message with a local model (Ollama `nomic-embed-text`,
 * the one the free classifier uses) and returns the closest items above a
 * similarity floor, until the brain's character budget is spent. No model is
 * up: nothing is returned, and the brain answers as it does today.
 */

import type { Database } from "bun:sqlite";

export type ContextKind = "memory" | "lesson" | "knowhow";
export type Sensitivity = "private" | "normal";

export interface ContextItem {
  id: number;
  content: string;
  kind: ContextKind;
  scope: string;
  sensitivity: Sensitivity;
  source: string;
  createdAt: string;
}

export interface ScoredItem extends ContextItem {
  score: number;
}

export interface NewContextItem {
  content: string;
  kind?: ContextKind;
  scope?: string;
  sensitivity?: Sensitivity;
  source?: string;
  tags?: string;
}

export interface RetrieveOptions {
  /** The location the message came from: its scoped items count, other locations' don't. */
  location?: string;
  /** May this brain see `private` items? Claude and local models: yes. */
  trusted: boolean;
  /** Stop adding items past this many characters. */
  budgetChars: number;
  /** Only these kinds. Default: all. */
  kinds?: ContextKind[];
  /** Minimum cosine similarity. Default `DEFAULT_FLOOR`. */
  floor?: number;
  /** At most this many items. Default 6. */
  max?: number;
  /** Already given in this conversation: skip them. */
  exclude?: ReadonlySet<number>;
  /** Count this as a use of the items returned (for decay). Default true; the eval turns it off. */
  record?: boolean;
}

/** Turns texts into vectors, one per text, in order. */
export type Embedder = {
  readonly model: string;
  embed(texts: string[], role: "query" | "document", signal?: AbortSignal): Promise<number[][]>;
};

/**
 * Minimum similarity, from `bun run context eval` (Dec 1, 40 messages, 208
 * items, nomic-embed-text): 0.65 found as much as 0.55 (91% of messages got
 * a right item, 85% first) at 88% precision instead of 64%, and returned
 * nothing for all 7 small-talk messages (0.55: 4 of 7). 0.70 started losing
 * real hits (79%).
 */
export const DEFAULT_FLOOR = 0.65;

const COLUMNS = [
  "kind TEXT NOT NULL DEFAULT 'memory'",
  "scope TEXT NOT NULL DEFAULT ''",
  "sensitivity TEXT NOT NULL DEFAULT 'normal'",
  "source TEXT NOT NULL DEFAULT ''",
  "hits INTEGER NOT NULL DEFAULT 0",
  "last_hit_at TEXT",
];

type Row = {
  id: number;
  content: string;
  kind: ContextKind;
  scope: string;
  sensitivity: Sensitivity;
  source: string;
  createdAt: string;
};

const SELECT = "SELECT id, content, kind, scope, sensitivity, source, created_at AS createdAt FROM archival_memory";

export class ContextStore {
  /** Embeddings by item id, for the current model (loaded once, kept in step with writes). */
  private vectors: Map<number, Float32Array> | null = null;

  constructor(
    private readonly db: Database,
    private embedder: Embedder | null = ollamaEmbedder(),
  ) {
    for (const col of COLUMNS) {
      try {
        db.exec(`ALTER TABLE archival_memory ADD COLUMN ${col}`);
      } catch {
        // already there
      }
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS context_embeddings (
        memory_id INTEGER NOT NULL,
        model TEXT NOT NULL,
        vec BLOB NOT NULL,
        PRIMARY KEY (memory_id, model),
        FOREIGN KEY (memory_id) REFERENCES archival_memory(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS archival_memory_source ON archival_memory (source);
    `);
  }

  /** For tests: swap the embedding model. */
  setEmbedder(embedder: Embedder | null): void {
    this.embedder = embedder;
    this.vectors = null;
  }

  add(item: NewContextItem): number {
    const row = this.db
      .query(
        `INSERT INTO archival_memory (content, tags, kind, scope, sensitivity, source)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(item.content, item.tags ?? "", item.kind ?? "memory", item.scope ?? "", item.sensitivity ?? "normal", item.source ?? "") as { id: number };
    return row.id;
  }

  /** Replace everything imported from `source` with `items` (a re-import of a changed file). Returns the new ids. */
  replaceSource(source: string, items: Omit<NewContextItem, "source">[]): number[] {
    const tx = this.db.transaction(() => {
      this.db.query("DELETE FROM archival_memory WHERE source = ?").run(source);
      return items.map((item) => this.add({ ...item, source }));
    });
    const ids = tx();
    this.vectors = null;
    return ids;
  }

  /** Every source with a given prefix ("claude-memory:"), for removing ones whose file is gone. */
  sources(prefix: string): string[] {
    return (this.db.query("SELECT DISTINCT source FROM archival_memory WHERE source LIKE ?").all(`${prefix}%`) as { source: string }[]).map((r) => r.source);
  }

  removeSource(source: string): number {
    const n = this.db.query("DELETE FROM archival_memory WHERE source = ?").run(source).changes;
    this.vectors = null;
    return n;
  }

  all(): ContextItem[] {
    return this.db.query(`${SELECT} ORDER BY id`).all() as Row[];
  }

  /** Embed whatever has no vector for the current model yet. Returns how many were embedded. */
  async embedMissing(signal?: AbortSignal): Promise<number> {
    const embedder = this.embedder;
    if (!embedder) return 0;
    const missing = this.db
      .query(
        `SELECT a.id, a.content FROM archival_memory a
         LEFT JOIN context_embeddings e ON e.memory_id = a.id AND e.model = ?
         WHERE e.memory_id IS NULL`,
      )
      .all(embedder.model) as { id: number; content: string }[];
    const insert = this.db.query("INSERT OR REPLACE INTO context_embeddings (memory_id, model, vec) VALUES (?, ?, ?)");
    for (let i = 0; i < missing.length; i += 32) {
      const batch = missing.slice(i, i + 32);
      const vecs = await embedder.embed(batch.map((m) => m.content), "document", signal);
      this.db.transaction(() => {
        batch.forEach((m, j) => insert.run(m.id, embedder.model, new Uint8Array(new Float32Array(vecs[j]).buffer)));
      })();
    }
    if (missing.length) this.vectors = null;
    return missing.length;
  }

  private loadVectors(model: string): Map<number, Float32Array> {
    if (this.vectors) return this.vectors;
    const rows = this.db.query("SELECT memory_id AS id, vec FROM context_embeddings WHERE model = ?").all(model) as { id: number; vec: Uint8Array }[];
    this.vectors = new Map(rows.map((r) => [r.id, new Float32Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength))]));
    return this.vectors;
  }

  /**
   * The items closest to `text` that this brain may see, best first, within
   * its budget. Empty when no embedding model answers.
   */
  async retrieve(text: string, opts: RetrieveOptions, signal?: AbortSignal): Promise<ScoredItem[]> {
    const embedder = this.embedder;
    if (!embedder || !text.trim()) return [];
    let query: number[];
    try {
      await this.embedMissing(signal);
      [query] = await embedder.embed([text.slice(0, 2_000)], "query", signal);
    } catch {
      return [];
    }
    const vectors = this.loadVectors(embedder.model);
    const floor = opts.floor ?? DEFAULT_FLOOR;
    const max = opts.max ?? 6;
    const items = this.db.query(SELECT).all() as Row[];
    const scored: ScoredItem[] = [];
    for (const item of items) {
      if (opts.exclude?.has(item.id)) continue;
      if (item.scope && item.scope !== opts.location) continue;
      if (item.sensitivity === "private" && !opts.trusted) continue;
      if (opts.kinds && !opts.kinds.includes(item.kind)) continue;
      const vec = vectors.get(item.id);
      if (!vec) continue;
      const score = cosine(query, vec);
      if (score >= floor) scored.push({ ...item, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const out: ScoredItem[] = [];
    let used = 0;
    for (const item of scored) {
      if (out.length >= max) break;
      if (used + item.content.length > opts.budgetChars) continue; // a smaller one may still fit
      out.push(item);
      used += item.content.length;
    }
    if (out.length && opts.record !== false) {
      const mark = this.db.query("UPDATE archival_memory SET hits = hits + 1, last_hit_at = datetime('now') WHERE id = ?");
      for (const item of out) mark.run(item.id);
    }
    return out;
  }
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Items as a block a brain reads: one line each, kind first. */
export function contextBlock(items: Pick<ContextItem, "content" | "kind">[]): string {
  if (!items.length) return "";
  const label = { memory: "Memory", lesson: "Lesson", knowhow: "Know-how" } as const;
  return `<context>\n${items.map((i) => `- ${label[i.kind]}: ${i.content}`).join("\n")}\n</context>`;
}

/**
 * Ollama `/api/embed`. nomic-embed-text is trained with task prefixes:
 * `search_query:` for the message, `search_document:` for stored items.
 */
export function ollamaEmbedder(opts: { url?: string; model?: string; timeoutMs?: number } = {}): Embedder | null {
  if (process.env.CHOOMFIE_EMBEDDINGS === "off") return null;
  const url = (opts.url ?? process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434").replace(/\/$/, "");
  const model = opts.model ?? process.env.CHOOMFIE_CONTEXT_EMBEDDING_MODEL ?? "nomic-embed-text";
  const nomic = /nomic/.test(model);
  return {
    model,
    async embed(texts, role, signal) {
      const prefix = nomic ? (role === "query" ? "search_query: " : "search_document: ") : "";
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
      const res = await fetch(`${url}/api/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: texts.map((t) => prefix + t) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!res.ok) throw new Error(`ollama ${res.status}: ${(await res.text()).slice(0, 120)}`);
      const body = (await res.json()) as { embeddings?: number[][] };
      if (!Array.isArray(body.embeddings) || body.embeddings.length !== texts.length) throw new Error("ollama returned the wrong number of vectors");
      return body.embeddings;
    },
  };
}
