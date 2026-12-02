# Roadmap

## Phase 1: Foundation (Done)

- [x] MCP plugin server (server.ts)
- [x] Discord bridge via discord.js
- [x] Persistent memory (SQLite — core + archival)
- [x] Memory MCP tools (save, search, list, delete)
- [x] Permission relay (approve/deny from Discord DMs)
- [x] Access control (pairing codes + allowlist)
- [x] Plugin skills (/choomfie:configure, /choomfie:access, /choomfie:memory)
- [x] Plugin packaging (.claude-plugin, .mcp.json)
- [x] Documentation
- [x] Install dependencies and test locally
- [x] Test with real Discord bot + Claude Code plugin system

## Phase 2: Smart Memory (Done)

- [x] Conversation summarization → auto-archive to archival memory
- [x] Memory stats tool (count, size, oldest/newest)
- [x] Configurable personality via core memory (key: "personality")
- [ ] Cross-session recall — auto-search archival when context seems relevant
- [x] Vector embeddings for semantic archival search — `OllamaEmbeddingProvider` + cosine similarity in `lib/memory.ts`, on by default (`CHOOMFIE_EMBEDDINGS=off` to disable). Dormant unless Ollama is installed; falls back to keyword search
- [ ] Memory decay — auto-archive stale core memories

## Phase 3: Tools & Integration (Done)

- [x] `set_reminder` / `list_reminders` / `cancel_reminder` — scheduled messages
- [x] `create_thread` — Discord threads for long conversations
- [x] `pin_message` / `unpin_message` — pin important messages
- [x] `check_github` — PRs, issues, notifications via gh CLI
- [x] Image support — download and read inbound attachments
- [x] DM mode — private conversations, is_dm flag in meta
- [x] `/choomfie:status` — config overview skill
- [x] `search_messages` — search by user, keyword, with pagination
- [x] Mention/reply trigger — only responds when @mentioned or replied to
- [x] Conversation mode — channel-wide engagement with 2 min idle timeout after @mention
- [x] Rate limiting — configurable per-user cooldown
- [x] @mention stripping from forwarded messages
- [x] Installer script (`install.sh`) + `choomfie` launcher command

## Phase 4: Personality & Character (Done)

- [x] Switchable personas with presets (config.json)
- [x] Create/save/delete/switch personas from Discord
- [x] Config manager (lib/config.ts)
- [ ] Mood/tone adaptation based on conversation
- [ ] Avatar/presence management

## Phase 4.5: Polish & Command Gaps (Done)

- [x] `/reminders` — embed format (consistency with /status)
- [x] `/memory` — search/list memories from Discord
- [x] `/cancel <id>` — quick cancel reminder from slash command
- [x] `/help` — show all commands + chat capabilities
- [x] Fix 5-hour reminder offset bug (SQLite UTC dates parsed as local time)
- [x] `/remind` — consolidated into modal form (removed /quickremind)
- [x] `/status` — rich embed format
- [x] Time parser — lenient input (no "in" required, seconds support)

## Phase 5: Supervisor Architecture (Done)

- [x] Supervisor/worker split — immortal MCP server + disposable worker
- [x] IPC messaging (tool calls, notifications, restart)
- [x] Hot-reload via worker restart (persona, plugin, voice config changes)
- [x] Crash recovery with exponential backoff (max 5 crashes/60s)
- [x] PID guard (single-instance)
- [x] Restart confirmation feedback to Discord

## Phase 6: Voice Plugin (Done)

- [x] Discord voice channel integration (`@discordjs/voice` + `@discordjs/opus`)
- [x] Kokoro TTS — local neural TTS via Python/ONNX (53 voices, 8 languages)
- [x] Edge TTS — free Microsoft API fallback
- [x] ElevenLabs TTS/STT — paid API option
- [x] whisper-cpp STT — local speech-to-text
- [x] Groq STT — free cloud STT fallback
- [x] Silero VAD — neural voice activity detection with adaptive endpointing
- [x] Streaming TTS — sentence splitting + one-ahead pipelining
- [x] Interruption handling — barge-in detection, generation ID invalidation
- [x] Multi-speaker support — per-speaker VAD pipelines (max 4 concurrent)
- [x] `/voice` setup wizard with auto-detection and interactive buttons
- [x] Provider auto-detection (best available STT/TTS)

## Phase 7: Browser Plugin (Done)

- [x] Playwright integration — headless browsing
- [x] Persistent sessions (named, multi-tab)
- [x] MCP tools: browse, click, type, screenshot, eval, key, close
- [x] Accessibility tree navigation with element refs

## Phase 8: Tutor Plugin (Done)

- [x] Modular teaching harness (TutorModule interface)
- [x] Japanese module — JLPT N5-N1 levels
- [x] Dictionary lookup (Jisho API)
- [x] Romaji ↔ kana conversion (wanakana)
- [x] Auto-furigana for kanji (kuroshiro)
- [x] Quiz generation
- [x] FSRS spaced repetition engine (SQLite)
- [x] 718 JLPT N5 vocabulary cards (auto-import)
- [x] SRS tools: review, rate, stats
- [x] Per-user module/level session tracking
- [x] Structured lessons with exercises (`/lesson`, `/progress`)

## Phase 9: Socials Plugin (Done)

- [x] YouTube — search, info, transcript (via yt-dlp)
- [x] YouTube — OAuth commenting (YouTube Data API v3)
- [x] Reddit — search, posts, comments (JSON scraper + OAuth API)
- [x] Reddit — post, comment (OAuth write)
- [x] LinkedIn — OAuth 2.0 (standard 3-legged, no PKCE)
- [x] LinkedIn — Posts API (`/rest/posts`, version 202603)
- [x] LinkedIn — text, image, multi-image, link/article, poll posts
- [x] LinkedIn — edit, delete, repost
- [x] LinkedIn — comments (read/write), reactions
- [x] LinkedIn — post scheduling with queue + first-comment automation
- [x] LinkedIn — comment monitor (auto-poll every 5 min → Discord)
- [x] LinkedIn — engagement analytics (likes, comments, top posts)
- [x] LinkedIn — 17 MCP tools total

## Phase 10: Google Integration

> See [google-integration-spec.md](google-integration-spec.md) for full spec

### 10a: Birthday Index (Mostly done)
- [x] SQLite birthday table (name, MM-DD, optional year/notes) — `lib/memory.ts`
- [x] MCP tools: birthday_add, birthday_remove, birthday_list, birthday_upcoming
- [x] Daily birthday check → owner DM notification — `BirthdayScheduler` in `lib/birthdays.ts`, started from `lib/discord.ts` on ready
- [ ] `/birthdays` slash command with embed — tools ship, but no slash command is registered
- [ ] Google Sheets mirror (optional, needs 10b)

### 10b: Google Auth (gogcli)
- [ ] Install gogcli + OAuth setup
- [ ] `lib/google/auth.ts` — auth check, account helpers
- [ ] `lib/google/sheets.ts` — read/write via gogcli

### 10c: Memory Backup to Sheets
- [ ] Export core + archival memories to Google Sheet
- [ ] Debounced sync on memory changes (max once per 5 min)
- [ ] memory_sync + memory_backup_status tools

### 10d: Extended Google Services (Future)
- [ ] Calendar — daily briefing, birthday events, availability check
- [ ] Gmail — unread count, important email alerts
- [ ] Drive — nightly DB backup, file sharing
- [ ] Contacts — birthday import
- [ ] Tasks/Keep — todo sync

## Phase 11: Quality of Life

- [ ] Scheduled messages — "send X in channel Y at 3pm"
- [ ] Daily digest — morning summary of reminders, pending PRs, etc.
- [ ] Per-server personas — different personality per server
- [ ] Message bookmarks — react with bookmark to save to memory
- [ ] Todo lists — lightweight task tracking with Discord buttons
- [ ] Custom auto-reactions — react to specific keywords/users
- [ ] Quote database — save and recall funny quotes
- [x] Brain files over Discord's 10 MB shrunk with ffmpeg (`fitForDiscord`): song → audio, video → re-encoded, picture → JPEG
- [x] Files that still don't fit: served from this Mac behind the Tailscale Funnel (`remoteMcp.publicUrl`, `/f/<token>/<name>`, 7-day expiry) and linked in the reply

## Phase 12: Extended GitHub

- [ ] Create issues from Discord
- [ ] Comment on PRs from Discord
- [ ] Merge PRs from Discord
- [ ] Webhook endpoint — external services push notifications through bot

## Phase 13: More Channels

- [ ] Telegram channel (separate plugin or unified server)
- [ ] Slack channel
- [ ] Webhook channel (generic HTTP inbound)
- [ ] Web UI channel

## Phase 14: Daemon Mode (Done)

> See [architecture-v2.md](architecture-v2.md) for full design

- [x] `daemon.ts` — Agent SDK entry point for autonomous operation
- [x] Session cycling — auto-cycle Claude sessions at ~120K tokens or 80 turns
- [x] Handoff summaries — capture and inject context across session cycles
- [x] Worker health monitoring — PID-based health checks, auto-recovery
- [x] Daemon state file — `/status` integration with PID staleness check
- [x] Discord notification on session cycle
- [x] Bounded error recovery — max 10 retries with exponential backoff
- [x] `choomfie --daemon` launcher flag (composable with `--tmux`, `--always-on`)
- [x] `--test-cycle`, `--benchmark`, `--verbose` flags
- [ ] Full sibling architecture — worker survives session cycles (Phase 4 in architecture-v2)

## Phase 15: Multi-Brain Daemon

> Single daemon process, multiple Claude sessions, intelligent message routing.

### 15a: Brain Pool (~4-6hr)
- [ ] `BrainPoolManager` class — spawn N independent Claude sessions
- [ ] Per-brain lifecycle — independent cycling, health monitoring, crash recovery
- [ ] Per-brain persona and system prompt injection
- [ ] Hot-swap brains — cycle one without affecting others (eliminates 12s gap)

### 15b: Message Router (~3-4hr)
- [ ] Config-driven routing: `server_id → brain`, `DM → brain`, fallback brain
- [ ] Route table in config.json: `{ "brains": [{ "id": "main", "servers": [...], "persona": "choomfie" }] }`
- [ ] Dedicated DM brain (always snappy, never bogged by server noise)

### 15c: Model Ladder (~2-3hr)
- [ ] Complexity classifier in daemon (simple → Haiku, normal → Sonnet, complex → Opus)
- [ ] Per-brain model override in config
- [ ] Reactions/emojis handled by worker directly (no brain needed)
- [ ] Voice → Haiku with streaming (latency-critical)

### 15d: Specialist Brains (~4hr)
- [ ] Background brain — silent, runs scheduled tasks (GitHub checks, LinkedIn posts, reminders, digest)
- [ ] Tutor brain — dedicated to language learning with tutor system prompt
- [ ] Code brain — Opus, full tool access, for complex reasoning
- [ ] Per-brain tool restrictions (background brain can't reply, tutor brain can't browse, etc.)

### 15e: Brain-to-Brain Communication (~3hr)
> Superseded for the brains plan: agents talking to agents is stage 4 of [brains-plan.md](brains-plan.md) (`delegate` between any brains, capabilities, hand-off).
- [ ] Event bus in daemon — brains publish events, other brains subscribe
- [ ] Cross-brain context sharing (tutor brain: "user learned 50 kanji" → main brain: "congrats!")
- [ ] Shared memory layer — all brains read/write same SQLite DB (already WAL-compatible)

### 15f: Bento-ya Bridge (~8hr)
- [ ] Connect daemon brains to bento-ya task board via MCP
- [ ] Each brain claims a task from the kanban, works on it, reports progress
- [ ] Daemon monitors and load-balances across brains
- [ ] Discord progress reporting from each brain

## Next (order set Dec 1)

1. [x] **`/usage` for every brain** (Dec 1) — the brain here first, then every connected brain, one bar per account: Claude's windows, each free provider's requests today vs its limit and reset, web-brain accounts that are out and until when, harness quotas.
2. [x] **Find models without spending requests** (Dec 1; the public-list cross-check moved to 8) — what exists from each provider's `/models` (new ones appear, retired ones drop, automatically); what's free from the listing's own fields plus a maintained public list, re-read weekly; whether it answers learned from the first real call, not a "say ok" probe (250 of 329 logged calls were probes).
3. [x] **Second opinions and hand-offs** (Dec 1, after discussing it with the owner: manual, not automatic) — `/check` and **Check with…**: another brain (default `free`) checks this chat's last answer without moving the chat, with a **Send to** button; harnesses get `ask_brain` (their `delegate`); Claude's daemon sessions are told `delegate` exists. Automatic hand-off on failure dropped.
4. [x] **Local tools allowlist** (Dec 1) — on top of the look-only set (status, read-only `git`/`gh`), a repo's own checks run without a Run card: tests, lint, type-check (`bun test`, `bun run lint`, `npx tsc --noEmit`, `cargo test`, `pytest`, `make check`, …), with a 5-minute limit and the end of the output kept. `--fix`, snapshot updates, installs and builds still ask. A sandbox only if this proves too narrow.
5. [ ] **Google through a brain that has it** — *parked Dec 1.* Web brains stay on spare accounts (the owner's call: driving a main Google account is too risky), so tagging `gemini-web` with `calendar`/`email` would act on the spare's calendar and mail. Not needed day to day. If it is later: claude.ai connectors for Claude, or a separate profile on a chosen account, tagged on its own.
6. [ ] **Scheduled actions** — a repeating schedule that sends a prompt to a brain (reminders already repeat). A daily digest is one of these. Build when there's a first real use.
7. [~] **Always-on mode** — the bot follows a channel without being @mentioned: reply, react, send a GIF, or stay quiet. Dec 1: `/brain status listen:quiet|normal|chatty` — the channel's own brain judges after each pause (decided: no separate judge model), everyone's messages as context with guests marked, hourly look/reply caps, "shush". GIFs via KLIPY (Discord's own GIF provider since Tenor's API closed June 30, 2026), on once `KLIPY_API_KEY` is set. Left: the key and KLIPY's written OK for server-side use, then tune on real chats.
8. [ ] **More members + comparing free-model lists**, as one step (feeds from 2's weekly list read).

Decided Dec 1: **no fallback to Claude** when every free provider is out — fail hard and say so. **Memory paused** after context step 2 (the store and retrieval are built; nothing writes or reads it yet). Gemini gaps (Deep Research, music/video) later.

## Phase 15.5: Free Brain (Core done)

> `/brain free` — free API tiers + web brains behind one router. See [free-brain.md](free-brain.md); routing, context and delegation plan in [brains-plan.md](brains-plan.md).

- [x] `@choomfie/apibrain` kit — OpenAI-compatible client, typed failures, multi-key pools, cooldowns, local + header quota, `/models` catalog, transcripts, compaction, router, classifier
- [x] `free` plugin — OpenRouter, Groq, Gemini, NVIDIA NIM, SambaNova, Cloudflare, Ollama; one `/brain <provider>` each
- [x] Smart routing — buckets, zero-shot classifier with keyword fallback; API models float per message, web members lock (first message, mode, or "Hand this to …"), failures offer Retry / Answer with another model
- [x] `/brain` status, `bun run apibrain doctor free`
- [x] `/model` per chat for any brain (`Brain.models()`), `/compact` for any brain (`Brain.compact()`), context carried across `/brain` switches (`carry`)
- [x] `ask_brain` renamed `delegate`
- [x] Agents talking to agents: `Brain.capabilities` listed by `delegate`; `delegate` from any brain (`#!ask`, depth 2); Claude delegating cheap work to `free` with a model; "Hand off to…" any capable brain; "Try a bigger model" button
- [x] Web-brain compact (ask the site for a summary, open a new conversation seeded with it)
- [x] Harness kit: coding-agent CLIs as brains — Antigravity (`agy`), OpenCode ([harness.md](harness.md))
- [x] Harnesses as free members for work on this computer, with a hand-back button
- [x] An ACP driver for harnesses (streamed progress, Allow/Deny cards, session/load)
- [x] Media and site groundwork: a `media` bucket, out-of-quota as a cooldown until reset (web brains and harnesses), account hygiene — see brains-plan stage 2b
- [ ] More members, ranked in brains-plan: ~~Gemini web~~ (done; Deep Research, music/video, Task mode left), Hugging Face (Inference Providers API; Spaces as tool members), ChatGPT, Meta AI / Muse Spark, Perplexity, Claude.ai, DeepSeek, Grok (spare account; its policy forbids bots today), then the rest
- [x] Compare against other free-LLM lists and router projects (brains-plan stage 7, Dec 1): candidates Ollama Cloud, Agnes AI
- [x] Multi-profile web brains — several logged-in profiles per site (`login --profile N`), quota moves work to the next. Not done: a sticky proxy per profile
- [x] Always-on / ambient mode — opt-in per channel (`/brain … listen:`): debounce bursts, reply / react / skip by the channel's brain, per-channel caps, shush. GIFs left
- [x] Classifier from evidence: labelled set + `apibrain eval`; pipeline rules → local embeddings → zero-shot (97%, 37% fewer calls). Jev-style classifier dropped (see brains-plan stage 5). Left: accuracy on real chats
- [x] `webbrain sites` / `setup` (login state per site); Waymond reports a signed-out profile instead of "layout changed"
- [x] Reinvestigate model probing: transient failures saved as `pending` (6h), wider non-chat filter. Left: lazy probing, ranking benchmark — see brains-plan stage 6
- [x] Default brain for unset channels and DMs (`/config defaultBrain`)
- [ ] Local tools for free's API models (one shared tool loop with web brains); git helpers that know the repo
- [ ] Ranking from evidence: probe benchmark (`doctor --rank`), implicit signals, bandit ordering — once the turn log has a few weeks of routes
- [ ] Persistent cooldowns (key benches and quota resets already persist). ~~Fallback to Claude when every free provider is limited~~ — decided against Dec 1: fail hard and say so
- [ ] Non-LLM freemium — image generation, TTS/STT, search, embeddings behind the same router pattern

## Phase 16: Extended Autonomy

- [ ] Cron scheduling via Claude Code's `/schedule` feature
- [ ] Proactive messages — agent notices patterns and reaches out
- [ ] Learning loop — agent creates memories from repeated patterns

## Phase 17: Simulation (Dead Internet Theory)

> Multi-bot simulation. Each sim is its own Discord bot + Choomfie brain.
> Can be implemented as additional bots in the multi-brain daemon pool,
> or as separate processes managed by bento-ya.

- [ ] choomfie-sim — individual persona bots that simulate real people
  - [ ] Each clone is a separate Discord bot (own token, own presence)
  - [ ] Can run as a brain in the multi-brain daemon OR as a standalone daemon
  - [ ] Persona prompts scraped/reverse-engineered from real chat history
  - [ ] Per-clone memory context (key facts, relationships, opinions from their real messages)
  - [ ] Bot-to-bot interaction — clones react to each other's messages, not just the user
  - [ ] Conversation triggering — clones initiate topics based on time of day, shared interests
- [ ] Message scraping pipeline — automated extraction of speech patterns from Discord history
  - [ ] Vocabulary frequency analysis
  - [ ] Typo pattern detection
  - [ ] Response timing/length profiling
  - [ ] Topic/interest extraction
- [ ] Simulation modes
  - [ ] Passive — clones chat among themselves, user observes
  - [ ] Active — user participates alongside clones
  - [ ] Scenario — seed a topic and watch clones react
- [ ] Bento-ya orchestration — use bento-ya to manage sim bot development in parallel
  - [ ] Each sim bot as a task, agents build them concurrently
  - [ ] Pipeline: scrape → train persona → deploy bot → monitor

## Brain Library (On hold)

Per-mode working rules for brains that have modes, plus a lessons memory, so one-shot tasks come out right more often. The content exists (`plugins/waymond/library/`); nothing sends it yet.

- [ ] Move the library to a top-level `library/`: `core/`, `checklists/`, `lessons/`, `ref/` are not brain-specific. Brain-specific wording (sandbox limits, tool fetch, `mesh_check.py`) stays with the brain
- [ ] Router sends `core/shared` + `core/<mode>` + `checklists/<mode>` + that mode's lessons on a chat's first message in a mode, and again only on a mode change (like a `/pipeline` thread's note). Never in the per-message frame. `ref/*` fetched on demand from a pinned commit, per `INDEX.md`
- [ ] Lessons as archival memories tagged `lesson,<mode>` (private, in the data dir; searchable by every brain; `/memory forget` removes one). A brain adds one by ending a reply with `Lesson: …`; Choomfie strips that line
- [ ] Claude sessions get nothing pushed (CLAUDE.md, skills and memory already cover it; resident tokens cost every turn); they find lessons via `search_memory`
- [ ] Before keeping it: rerun the code/cad benchmark with and without the library. No measurable change → don't ship the tokens
- No per-brain overrides or separate package until a second brain with modes uses it

## Smart Memory (Ongoing)

- [ ] Cross-session recall — auto-search archival when context seems relevant
- [x] Vector embeddings for semantic archival search — `OllamaEmbeddingProvider` + cosine similarity in `lib/memory.ts`, on by default (`CHOOMFIE_EMBEDDINGS=off` to disable). Dormant unless Ollama is installed; falls back to keyword search
- [ ] Memory decay — auto-archive stale core memories

## Testing & CI

> See [testing.md](testing.md) for full strategy

Current: 345 tests across 45 files, all in-process — no test spawns a real
supervisor, worker, or Discord connection. That gap is what the E2E items below
are for.

- [ ] E2E tests — spawn server, verify startup/shutdown/PID lifecycle (`boot.test.ts` and `regression/pid-guard.test.ts` cover the logic in-process; neither spawns)
- [ ] E2E tests — MCP tool round-trips over stdio (`mcp-proxy.test.ts` duck-types the proxy; no stdio transport)
- [ ] E2E tests — Discord message flow (test bot + test server)
- [x] Unit tests — time (`time.test.ts`), config/settings (`settings.test.ts`), reminder timezones (`reminder-timezone.test.ts`)
- [ ] Unit tests — memory and conversation still uncovered
- [x] Plugin tests — tutor (12 files) and browser (`browser-url-validation.test.ts`)
- [ ] Plugin tests — voice and socials are covered only at load/registration level (`plugins.test.ts`, `regression/plugin-load.test.ts`, `regression/tools-register.test.ts`); no behavior tests
- [x] CI pipeline — run tests + type-check + lint on PRs (`.github/workflows/ci.yml`)
- [ ] Merge gates — block PR on test/lint failure. `main` has branch protection, but `required_status_checks.contexts` is empty, so CI runs without gating a merge

## Non-Goals (For Now)

- **Multi-user isolation** — Choomfie is a personal assistant
- **Custom model training** — use Claude as-is
