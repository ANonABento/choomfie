# Memory System

Two tiers, in SQLite (`<data dir>/choomfie.db`, code in `packages/core/lib/memory.ts`), shared by every session and mode.

## Core memory

Key-value pairs put into Claude's instructions at session start (`buildInstructions` in `lib/mcp-server.ts`), so they are always in context and cost tokens on every turn.

- **Hard cap: 20** (`MAX_CORE_MEMORIES`). Saving a 21st archives the oldest into archival memory with an `[auto-archived]` prefix and the tags `auto-archived,core-memory`.
- Other brains get the same text through `PluginContext.memoryContext()`.
- The persona is **not** a memory: it comes from `activePersona` / `personas` in config.json.

## Archival memory

Timestamped entries with tags, searched on demand with `search_memory`.

- Search is keyword matching, plus embedding similarity when Ollama is running (`lib/ollama-embeddings.ts`, `nomic-embed-text` by default; `CHOOMFIE_EMBEDDINGS=off` disables it). Without Ollama it silently stays keyword-only.
- `save_conversation_summary` writes a summary here when Claude is asked to (nothing does it automatically).

## Tools

| Tool | What it does |
|------|--------------|
| `save_memory` | Save to core (always in context) or archival (searchable) |
| `search_memory` | Search archival memory |
| `list_memories` | List core memories |
| `delete_memory` | Remove a core memory by key |
| `save_conversation_summary` | Store a summary of the conversation in archival memory |
| `memory_stats` | Counts, sizes, oldest / newest |

From Discord: `/memory list`, `/memory search <query>`, `/memory save` and `/memory forget <key>` (the last two owner only). From the terminal: `/choomfie:memory` (read-only, see [skills.md](skills.md)).

## Tables in choomfie.db

`core_memory`, `archival_memory`, `archival_memory_embeddings`, `reminders`, `birthdays`, plus the chat tables (`chats`, `chat_bindings`, in `lib/chats/`). `incoming_webhooks` is created but unused. Datetimes are `YYYY-MM-DD HH:MM:SS`, never ISO with `T`/`Z`.

## The context store (built, paused)

`lib/context-store.ts` is a second, sensitivity-tagged store meant to feed every brain, with `bun run context` to inspect it. Nothing writes to or reads from it at runtime yet; see [brains-plan.md](brains-plan.md) and the roadmap.

## Not built

Automatic recall of archival memories when a message looks related, decay of stale core memories, and automatic conversation summaries. All three are on the [roadmap](roadmap.md).
