# Roadmap

The one list of open work. Consolidated 2026-12-06 from the old phase list, `brains-plan.md`, the voice and activity plans, the May security audit and a full docs-vs-code review. Shipped history is in [CHANGELOG.md](../CHANGELOG.md); how Choomfie compares to the alternatives is in [comparison.md](comparison.md).

When you finish an item, delete it here and add a CHANGELOG line. Don't keep `[x]` lists.

## Standing decisions

These were decided with the owner. Don't re-open them inside a task.

- **Personal assistant, one owner.** Multi-user isolation as a product is a non-goal; not letting other allowlisted users do owner things *is* a goal (see Fix first).
- **Manual over automatic.** `/check`-style commands and buttons, not agents that act on their own. Automatic hand-off on failure was dropped.
- **Fail hard, no fallback to Claude** when every free provider is out. Say so.
- **No requests spent on probes.** Learn whether a model answers from the first real call.
- **Web brains run on spare accounts only.** No main Google account, so "Google through a brain" is parked.
- **Memory work is paused** after the context store was built: nothing writes to or reads from it until the owner picks it up again.
- **No custom model training.** Claude as-is.
- **Don't ship a switch that does nothing**, and don't ship resident tokens without measuring that they help (Brain Library).

## What exists

Enough to orient; the reference docs have the detail.

| Area | State | Doc |
|---|---|---|
| Supervisor / worker, hot reload, crash recovery | Shipped | [architecture.md](architecture.md) |
| Daemon: one Agent SDK session per location, compaction with handoff, `/usage`, rate-limit alerts | Shipped | [daemon.md](daemon.md) |
| Discord: threads as chats, `/clear` `/resume`, always-on `/listen`, 25 slash commands, buttons, modals | Shipped | [commands.md](commands.md) |
| Memory (core + archival, optional embeddings), reminders, birthdays, personas, GitHub checks | Shipped | [memory.md](memory.md), [tools.md](tools.md) |
| Brains: `/brain`, free API router (19 providers), web brains (Waymond, Gemini), harnesses (Antigravity, OpenCode), `delegate`, hand-offs, `/check` | Shipped | [brains-plan.md](brains-plan.md), [free-brain.md](free-brain.md), [webbrain.md](webbrain.md), [harness.md](harness.md) |
| Plans, task boards, review, CI → Merge, pipelines, remote MCP endpoint | Shipped | [commands.md](commands.md), [configuration.md](configuration.md) |
| Plugins: voice, browser, tutor (Japanese, Chinese, Korean, Spanish, French), socials (YouTube, Reddit, LinkedIn, X) | Shipped | [plugin-api.md](plugin-api.md), [voice-plugin.md](voice-plugin.md) |
| Voice pipelines (cascaded / realtime Gemini Live), avatar Activity | Built and tested, **not wired into voice calls** | [voice-plugin.md](voice-plugin.md), [activity.md](activity.md) |
| Context store, Brain Library | Built, **nothing uses them** | [brains-plan.md](brains-plan.md) |

Tests: 1,004 passing across 113 files, all in-process. Type-check and lint are clean.

## Plan of action

In order. Each step is small enough for one PR unless it says otherwise.

### 1. Fix first: things that are wrong today

Found in the December review. All are "looks fine, quietly doesn't do its job".

1. **An empty allowlist lets everyone in** (`isAllowed` in `lib/access.ts`). Fail closed instead: empty means owner only, and no owner means nobody. `/access revoke` already warns about this; remove the footgun.
2. **`!pair` is a dead end.** The bot replies with a code (`lib/discord.ts`), stores it in the worker's memory, and nothing ever reads `pendingPairings`. Either finish it (an owner-only **Approve** button DM'd to the owner, like the permission relay) or delete the `!pair` branch and the map. Recommended: the button; it is the onboarding every rival has.
3. **Terminal skills may not load.** They live in `packages/core/skills/`, the plugin root is the repo root, and `.claude-plugin/plugin.json` names no skills path. Check `/choomfie:configure` in a foreground session; if it's missing, add `"skills": "./packages/core/skills"` to the manifest (or move the folder back to `skills/`).
4. **Voice config that does nothing.** `voice.pipeline`, `realtime`, `realtimeModel`, `dailyLimits` and `blockCloudInPrivate` are validated and never read. Do step 4 below, or reject them at load until it is done. `blockCloudInPrivate: true` not blocking anything is the worst of these.
5. **`access.json`'s `policy` field** is written by default and read by nothing. Stop writing it.
6. **Agent SDK is behind the installed Claude Code** (the daemon warns at start: bundled 2.1.283 vs installed 2.1.337), so model aliases can resolve differently in daemon and foreground. `bun update @anthropic-ai/claude-agent-sdk` in `packages/core`, restart, and re-run the pinned `<channel>` prompt test.
7. **Branch protection requires no checks**, so CI runs without gating a merge (not re-verified in December). Add the CI job to `required_status_checks`.

### 2. Security: bind tools to the caller

The open findings from [security-audit-2026-05-04.md](security-audit-2026-05-04.md), plus what was added since.

1. **Tool calls are not bound to the Discord user** (F-PERM-4, F-DOCS-1). `Plugin.userTools` is declared by four plugins and read by nothing; "owner only" on the birthday, access and persona tools is a sentence in the prompt. `ToolCaller` and `callerIsOwner` (`lib/caller.ts`) already exist and guard `delegate`. Extend that: one check in the worker's tool dispatch that refuses any tool not in the core user set or a plugin's `userTools` unless `callerIsOwner`. Then the docs can say "owner only" truthfully.
2. **Isolate the daemon.** It runs `bypassPermissions` on the host for whoever is on the allowlist. In order of cost: (a) non-owner chats get a restricted permission mode and tool list in `createSession`; (b) Claude Code's sandbox settings for daemon sessions, with writes limited to the chat's cwd; (c) a container per chat, only if (a) and (b) prove too weak. Decide (a) vs (b) with the owner before building.
3. **Audit the two endpoints that postdate the audit**: the loopback MCP endpoint and `remoteMcp` both act with owner authority; the remote one is fenced only by its tool allowlist and the `/f/<token>/` route.
4. Small ones: sanitise the persona key in the modal (F-MODAL-1, `handlers/modals.ts`); replace `spawnSync("curl")` for embeddings with `fetch` (F-SHELL-2, `lib/memory.ts`); run `bun audit` and deal with `rettiwt-api` (F-DEP-1).
5. Keep provider keys and browser profiles unreadable from brains that run commands (harness cwd, web-brain local tools).

### 3. Make the code easier to change

No behaviour change. Good first tasks for an agent.

1. **Split the big files along their existing seams.** `lib/commands.ts` (1,082 lines): move the ten remaining commands to `lib/handlers/*-command.ts` like the newer fifteen. `lib/handlers/brain-command.ts` (1,010): task board, review/merge and land/patch-PR out of the `/brain` file. `lib/memory.ts` (840): core, archival, reminders, birthdays. `lib/config.ts`: voice and socials validation out of `ConfigManager`.
2. **One helper each** in `@choomfie/shared` for `sleep` (18 inline copies), `clip`/truncate (7), and use the existing `errorMessage` (48 inline copies) and `formatDuration` (3).
3. **Process identity through `pid-utils`**: `daemon/pid.ts` and `scripts/reset.ts` still shell out to `ps` themselves.
4. **Drop `export` from ~278 symbols used only in their own file**, so unused code shows up in lint. Then add `knip` (or eslint's unused-exports) to CI so dead files can't pile up again; December's cleanup removed about 3,500 dead lines by hand.
5. **Dependencies**: move third-party deps from the root `package.json` into the workspace that imports them; decide on `opusscript` (never imported; `@discordjs/opus` is what runs).
6. **`.env.example`** is missing ~15 variables the code reads (`KLIPY_API_KEY`, `YOUTUBE_API_KEY`, `KOKORO_VOICE`, `CHOOMFIE_EMBEDDINGS`, `CHOOMFIE_BROWSER_ALLOW_PRIVATE`, …), and `ANTHROPIC_TRANSLATE_MODEL` defaults to an old alias (`lib/translation.ts`).
7. **Cut a release.** `package.json` says 0.6.0 and the CHANGELOG has eight stacked "Unreleased" sections; the Dec 1–2 work (#141–#143) isn't in it.
8. **Unwired content**: `plugins/tutor/modules/french/lessons/index.ts` (458 lines) is imported by nothing; wire it into the French module or delete it. `createMcpServer` is only used by `boot.test.ts`, so that test exercises a path production doesn't; point it at the real one.
9. The `incoming_webhooks` table and its `reset` scope are leftovers of a removed webhook server; reuse them for step 5.2 or drop them.

### 4. Finish voice

1. **Wire `manager.ts` / `listening.ts` through `VoicePipeline`**, with the budget and cloud-audio guards. This makes the five config keys real and is the precondition for everything below.
2. Start the avatar bus from the voice manager and point `toBrain` at the worker; a `set_emotion` tool wired to `CascadedPipeline.setEmotion`; send `room_action` results back with `sendToolResult`; apply `look_at` in the client.
3. Sentence-streamed audio chunks in the cascaded pipeline; buffer audio during a Gemini reconnect.
4. A real Discord launch of the Activity and a live Gemini smoke test on the owner's machine (not yet done; the portal labels in `activity.md` were written from docs).
5. Latency: a persistent Kokoro process (it spawns Python per sentence today), lower `PLAYBACK_FINISH_TIMEOUT` (120 s, a band-aid), `voice.maxSpeakers` as config (hard-coded 4), an STT worker pool.
6. Later, if wanted: partial transcripts before speech ends, a persona `voiceStyle`, voice auto-rejoin after a worker restart, a real emotion classifier.

### 5. Proactivity

The largest feature gap against the alternatives.

1. **Scheduled actions**: a repeating schedule that sends a prompt to a brain in a chat (reminders already repeat). Add a **script gate**: an optional command that runs first and decides whether to wake the brain at all, so a quiet schedule costs nothing. A daily digest (reminders, open PRs, plan limits) is the first one. Build when there is a first real use.
2. **Inbound webhooks**: a signed HTTP endpoint (the remote MCP server already listens) that turns a CI result, alert or GitHub event into a message in a chosen chat.
3. Extended GitHub from Discord: create issues, comment on and merge PRs (only `check_github` exists).

### 6. Memory, when un-paused

1. Wire the context store into brains: `Remember:` lines, extraction at summary time, decay.
2. Recall archival memories automatically when a message looks related; full-text search over past sessions.
3. Decay stale core memories instead of archiving only on overflow; automatic conversation summaries.
4. **Brain Library** (per-mode rules plus a lessons memory; content is in `plugins/waymond/library/`, nothing sends it): move to a top-level `library/`; send `core/shared` + `core/<mode>` + that mode's lessons on a chat's first message in a mode, never per message; lessons as archival memories tagged `lesson,<mode>`, added by a reply ending `Lesson: …`. **First** rerun the code/CAD benchmark with and without it; no measurable gain means it doesn't ship.

### 7. Brains

1. More free members, in the order ranked in brains-plan: Hugging Face (Inference Providers; Spaces as tool members), ChatGPT, Meta AI, Perplexity, Claude.ai, DeepSeek, Grok; candidates Ollama Cloud, Agnes AI, Pollinations, GitHub Models. Gemini web still lacks Deep Research, video and Task mode.
2. Local tools for free's API models: one tool loop shared with web brains; git helpers that know the repo.
3. Ranking from evidence: `doctor --rank`, implicit signals, bandit ordering, once the turn log has a few weeks of routes. Classifier accuracy measured on real chats. Lazy probing.
4. Persistent cooldowns; a sticky proxy per web-brain profile.
5. Non-LLM freemium behind the same router: image generation, TTS/STT, search, embeddings.
6. Always-on (`/listen`): get KLIPY's written OK for server-side use, then tune on real chats.
7. Modes rework (parked in brains-plan).

### 8. Tests

1. An end-to-end test that spawns a real supervisor and worker: startup, `ready`, a tool call over stdio, shutdown, PID file. Nothing spawns either today.
2. Unit tests for memory and conversation; behaviour tests for socials (only load and registration are covered).
3. A Discord round trip against a test bot in a test server, opt-in like the Gemini smoke test.

## Parked

Kept so the ideas aren't lost; none is scheduled.

- **Google** (calendar, mail, Sheets backup of memories, contacts → birthdays): spec in [google-integration-spec.md](google-integration-spec.md). Parked with the spare-accounts decision; if revived, use claude.ai connectors for Claude. A `/birthdays` slash command is independent of Google and small.
- **Tutor**: onboarding and placement, XP and achievements, word of the day, pronunciation practice in voice, HSK 2–6, cross-module SRS.
- **Socials**: LinkedIn carousel and video posts, drafts, best-time suggestions ([linkedin-spec.md](linkedin-spec.md)); Instagram; Bluesky.
- **Quality of life**: per-server personas, mood adaptation, bot avatar and presence, bookmarks by reaction, todo lists with buttons, auto-reactions, a quote database.
- **More chat platforms** (Telegram, Slack, a web UI). Not a gap worth closing now; see comparison.md.
- **Simulation** (several persona bots talking to each other) and the Bento-ya task-board bridge.
- **Track the official channel contract**, so foreground mode could drop `--dangerously-load-development-channels` if custom channels are ever allowed.
- Per-user cost caps and an audit log, only if non-owners stay on the allowlist after step 2.

## Dropped

- A `BrainPoolManager` with config-driven routing: replaced by `SessionPool` (one session per location) and `/brain`.
- A complexity classifier choosing Haiku / Sonnet / Opus per message for Claude: `/model` per chat and `delegate to: free` cover it.
- An event bus between brains: `delegate` and hand-off buttons instead.
- Fallback to Claude when free is exhausted; automatic hand-off on failure; a Jev-style classifier; the OpenAI-compatible endpoint; the local Ollama chat runtime; the 5-minute conversation mode.
