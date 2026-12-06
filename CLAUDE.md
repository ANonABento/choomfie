# Choomfie — Claude Code Instructions

## Project Overview

Choomfie is a Claude Code plugin — an MCP server that bridges Discord to Claude Code with persistent memory, switchable personas, reminders, Discord interactions (buttons/slash commands/modals), GitHub integration, and more. It runs as a subprocess inside Claude Code via `--plugin-dir`. Version is defined in root `package.json` and read via `packages/shared/version.ts`.

**Runtime:** Bun · **Language:** TypeScript · **Protocol:** MCP over stdio · **DB:** SQLite via bun:sqlite · **Discord:** discord.js v14 · **Framework:** @modelcontextprotocol/sdk

## Reference Docs

This file holds the architecture and the rules that constrain changes. Inventories and walkthroughs live in `docs/` — read them when you need them rather than assuming:

| Doc | What's in it |
|---|---|
| [docs/tools.md](docs/tools.md) | Every MCP tool by name; embeds, polls, reminder system |
| [docs/commands.md](docs/commands.md) | Slash commands, modals, interaction dispatch, shared handler utils |
| [docs/configuration.md](docs/configuration.md) | `config.json` shape, every adjustable setting, `/config` and `/model` |
| [docs/daemon.md](docs/daemon.md) | Daemon mode, `/usage` reporting, the control channel |
| [docs/architecture.md](docs/architecture.md), [docs/supervisor-architecture.md](docs/supervisor-architecture.md) | Full supervisor/worker design |
| [docs/voice-plugin.md](docs/voice-plugin.md) | Voice providers, audio pipeline, setup |
| [docs/activity.md](docs/activity.md) | The Discord Activity: avatar in a voice call, hosting, URL mappings |
| [docs/plugin-api.md](docs/plugin-api.md), [docs/plugins.md](docs/plugins.md) | Writing plugins |
| [docs/webbrain.md](docs/webbrain.md) | Web brains: site adapters, the tab pool, stealth launch, login |
| [docs/harness.md](docs/harness.md) | Harness brains: coding-agent CLIs (Antigravity `agy`) as brains |
| [docs/free-brain.md](docs/free-brain.md), [docs/brains-plan.md](docs/brains-plan.md) | `/brain free`: providers, routing, keys, adding a provider; brain decisions and what's next |
| [docs/multi-host.md](docs/multi-host.md) | A second computer: its own Discord bot, fully independent |
| [docs/testing.md](docs/testing.md), [docs/roadmap.md](docs/roadmap.md) | How to run tests; the one list of open work and the plan |
| [docs/comparison.md](docs/comparison.md) | Choomfie vs OpenClaw, Hermes, official channels and other bridges; subscription-policy notes |

## Project Structure

```
packages/
  shared/      # @choomfie/shared — types, time utils, paths, atomic writes,
               #   interaction registries, worker-health + daemon-control contracts
  core/        # @choomfie/core — supervisor.ts, worker.ts, daemon.ts
    daemon/    #   Agent SDK session runtime, handoffs, rate limits, health checks
    lib/       #   types.ts (AppContext), config, memory, reminders, discord,
               #   interactions.ts (dispatch), register.ts (typed wrappers),
               #   plugins.ts (explicit workspace package map), tools/, handlers/
    test/, scripts/, skills/
  webbrain/    # @choomfie/webbrain — kit that turns a chat website into a brain
               #   (adapter contract, tab pool, Patchright launch); see docs/webbrain.md
  apibrain/    # @choomfie/apibrain — kit that turns OpenAI-compatible APIs into brains
               #   (keys, cooldowns, quota, router, classifier); see docs/free-brain.md
  harness/     # @choomfie/harness — kit that turns coding-agent CLIs (agy, …) into brains;
               #   see docs/harness.md
plugins/       # voice, browser, tutor, socials, waymond, webbrains, free, harnesses — workspace packages, each an
               #   index.ts exporting a Plugin
               #   (activity: a Discord Activity — VRM avatar in voice — standalone server, not a Plugin; docs/activity.md)
docs/          # reference docs; _archive/ = plans that were built or dropped, _research/ = old research. Neither describes the code
.claude-plugin/, .mcp.json
```

## Architecture

**Supervisor/Worker model:**

```
Claude Code ← MCP stdio → supervisor.ts (immortal)
                              ↕ Bun IPC
                          worker.ts (disposable)
```

- **Supervisor** owns the MCP server + `restart` tool. Never restarts — the MCP connection stays alive.
- **Worker** owns Discord + plugins + tools. Killed and respawned on restart (fresh code, clean state).
- IPC: tool calls routed supervisor → worker; notifications forwarded worker → supervisor → Claude.
- `McpProxy` in the worker duck-types the MCP Server interface so discord.ts/permissions.ts/plugins work unchanged.

Shared state flows through a single `AppContext` (`packages/core/lib/types.ts`, extends `PluginContext` from `@choomfie/shared`). Tools colocate their JSON schema definition + handler in one file as `ToolDef[]` arrays.

**Boot:** Claude Code loads the plugin and spawns `supervisor.ts` → supervisor acquires the PID file and spawns `worker.ts` via `Bun.spawn({ ipc })` → worker builds AppContext, calls `registerAllHandlers()`, loads plugins, connects Discord, starts its heartbeat → worker sends `{ type: "ready", tools, instructions }` → supervisor creates the MCP server with real instructions + tools and connects stdio → Claude Code calls `initialize` and gets the correct persona, security rules and tool list.

**Steady state:** Discord message → worker → IPC notification → supervisor → MCP → Claude Code. Tool call → supervisor → IPC `tool_call` → worker → handler → IPC `tool_result` → supervisor → Claude.

**Restart:** supervisor sends shutdown to worker → worker cleans up and exits → supervisor spawns a fresh worker → sends `tools/list_changed`.

**Crash recovery:** supervisor detects a non-zero worker exit and auto-respawns with exponential backoff, giving up after **5 crashes in 60s**.

**Shutdown** (SIGINT/SIGTERM/stdin close): supervisor tells the worker to shut down → cleans up the PID file → exits.

### Daemon Mode (`choomfie --daemon`)

```
daemon.ts → daemon/hub.ts (always running)
  ├→ WorkerHost → worker.ts (Discord, tools)        same lib/worker-host.ts as the supervisor
  ├→ loopback MCP endpoint (every tool)
  └→ SessionPool → ChatSession × N (Agent SDK)      one per thread / channel / DM, up to daemon.maxSessions
```

`daemon.ts` is a thin CLI entry point; the runtime lives in `packages/core/daemon/`. The daemon runs the worker itself and keeps one Agent SDK session per location. Sessions load **no plugin** (its supervisor would log in to Discord a second time) and reach the tools through the loopback endpoint, whose instructions are the worker's. A session compacts when context gets heavy (~120k tokens or 80 turns) — once it is idle, unless a 180k hard ceiling forces it — capturing a handoff summary and carrying on in a fresh session on the same chat. Full detail in [docs/daemon.md](docs/daemon.md).

### Inbound messages: two routes, one per process

Foreground mode receives Discord messages as `claude/channel` MCP notifications, which needs `--dangerously-load-development-channels server:choomfie` in `bin/choomfie` — without it every message is dropped. **An Agent SDK session can never register that capability** (the automatic registration only runs on the interactive MCP-connect path; `Query.enableChannel()` refuses anything not marketplace-sourced). That is why daemon mode was once deaf: bot online, typing indicator on, zero turns.

So a daemon-launched worker writes each message to `meta/incoming/` and the daemon pushes it into the location's session (`packages/shared/daemon-incoming.ts` → `daemon/incoming.ts`).

- **Exactly one route per process**, chosen by `isDaemonOwnedProcess()`. A daemon-launched worker writes the file and sends **no** notification.
- The injected prompt is byte-identical to Claude Code's `<channel …>` block, pinned by a test. Changing that shape changes how the persona behaves, invisibly.

### Two launch paths, one behaviour

`packages/core/daemon/session-core.ts` (`createSession`) and `bin/choomfie` start the same bot two different ways, and **anything that decides how a session behaves has to be set in both.** This has drifted three times — the channels flag, `daemon.model` vs top-level `model`, and permission mode — each time producing a bot that looked fine and quietly wouldn't do its job.

| | Daemon | Foreground |
|---|---|---|
| Inbound messages | pushed by the daemon from `meta/incoming/` | `--dangerously-load-development-channels` |
| Tools + persona | loopback MCP endpoint (`mcpServers`) | the plugin (`--plugin-dir`) |
| Settings, cwd | project settings only; cwd = the chat's, default `chatHomeDir` (never under `~/.claude/`) | yours; the terminal's cwd |
| Model | top-level `model` from config.json | `--model` via `scripts/resolve-model.ts` |
| Permission mode | `bypassPermissions` | `--permission-mode auto` (override: `CHOOMFIE_PERMISSION_MODE`, or pass your own) |
| Effort | `effort` from config.json (default `medium`) | `--effort` via `scripts/resolve-model.ts effort` |
| Plain-text answer | final message auto-posted to the chat (one model call) | `reply` tool (the terminal isn't Discord) |

Permission mode differs **deliberately**: a terminal session has a human in front of it who can still be asked about genuinely destructive things; a daemon answering Discord at 3am does not. Plain-text answers differ because foreground text lands in the terminal, not Discord. Model and effort must match.

### Plugin System

Plugins live in `plugins/<name>/index.ts` as workspace packages and export a `Plugin`: `tools` (ToolDef[]), `instructions` (string[], appended to the system prompt), `intents`, `userTools` (declared, **not enforced** — nothing reads it at call time; see roadmap), `init(ctx)`, `onMessage(msg, ctx)`, `onInteraction(interaction, ctx)`, `destroy()`.

They import shared types from `@choomfie/shared`, never relative `../../lib/` paths. The loader (`packages/core/lib/plugins.ts`) uses an explicit workspace package map; `discoverPlugins()` returns the names from that map. Plugin tool names are collision-checked during load — a plugin with a duplicate name is skipped before registration.

Enable via `/plugins` from Discord, or `"plugins": ["voice", "socials"]` in config.json.

## Rules That Bite

Shapes and constraints that don't announce themselves. Getting one wrong compiles, or fails somewhere far away.

**Object shapes**
- `ToolDef` is `{ definition: { name, description, inputSchema }, handler }`. The name is at `t.definition.name`, **not** `t.name`.
- `CommandDef` is `{ data: RESTPostAPIChatInputApplicationCommandsJSONBody, handler, autocomplete? }`. The field is `data`, **not** `definition`.

**Interaction system** (full detail in [docs/commands.md](docs/commands.md))
- Registries (`registerButtonHandler`, `registerModalHandler`, `registerCommand`) live in `@choomfie/shared` so plugins can self-register without importing core.
- **AppContext-typed wrappers live in `packages/core/lib/register.ts` — handler modules import from there, never from `interactions.ts`.** Keeping them separate is what prevents the import cycle: handlers need `registerX` at import time, and the router needs the handlers.
- Dispatch (`handleInteraction`, `safeHandle`) lives in `lib/interactions.ts` and has no import side effects. Call `registerAllHandlers()` once at boot — done in `worker.ts` and `scripts/deploy-commands.ts`.
- **Autocomplete is the exception to `safeHandle()`.** An AutocompleteInteraction has no `reply()`/`editReply()`, only `respond()`, so routing it through `safeHandle` throws inside the error handler. Its own catch responds with an empty list. Suggesters get 3 seconds and one response: synchronous work over in-memory data, never a network call.
- **Every command declares `where` it works** (`server` / `dm` / `group`, or `EVERYWHERE` / `BOT_PLACES`); it's required. Discord's install settings come from it and dispatch refuses anything else — don't add "not in a DM" checks to handlers. `group` means the bot isn't in the chat (answer through the interaction). The table in docs/commands.md is generated: `bun run command-places --write`.
- Discord requires a response within 3 seconds — `deferReply()` for async work. `showModal()` must be the first response to an interaction (cannot defer first).

**Slash command deployment**
- Commands deploy **globally**. Guild-scoped deployment is deliberately not used: Discord keeps the two scopes as separate lists and a guild command *shadows* a global one of the same name, so a leftover guild copy silently pins that guild to a stale definition. Every global deploy therefore also calls `clearGuildCommands()`.
- Auto-deploys on startup when the definition hash changes (the hash is prefixed with the scope, so switching scope self-migrates). `--guild=<id>` is a dev-only escape hatch; it shadows global in that guild until you run `--clear-guilds`.
- Trade-off: a newly added or renamed global command can take up to an hour to appear. Edits to an existing command's description or options are usually immediate.

**State on disk**
- All JSON state (`config.json`, `access.json`, `meta/*.json`) is written atomically via `writeJsonAtomic` / `writeJsonAtomicSync` from `@choomfie/shared` — temp file + `rename(2)`. Never write these with a bare `writeFile`; a crash mid-write truncates them.
- **All SQLite datetimes use space-separated format (`YYYY-MM-DD HH:MM:SS`), never ISO 8601 with `T`/`Z`.** Use `@choomfie/shared` time utilities (`toSQLiteDatetime`, `dateToSQLite`, `nowUTC`).
- Single instance enforced via `choomfie.pid` (supervisor) and `meta/meta.pid` (daemon). Re-running `choomfie` replaces a stale foreground instance, but **refuses** while the daemon runs — it owns the Discord worker. Process identity comes from `@choomfie/shared`'s `pid-utils.ts`, not ad-hoc `ps` greps.
- **Chats are routing, not access.** `chats` / `chat_bindings` (SQLite, `lib/chats/`) say which conversation is live at a (location, brain); `brainChannels` says which brain answers; access.json says who may talk at all. Three separate things — never let one stand in for another. Every brain, Claude included, has one chat per location; for Claude the worker binds it before the daemon sees the message.
- `Config` carries a `[key: string]: unknown` index signature, so a removed key survives `...saved` unless actively stripped. `REMOVED_CONFIG_KEYS` in `lib/config.ts` does that, and `ConfigManager` rewrites the file once on load when it finds one.

**Process boundaries**
- Optional `remoteMcp` HTTP endpoint (whichever process owns the worker, loopback + bearer token, read-only tool allowlist) — see [docs/configuration.md](docs/configuration.md). Remote calls run with owner authority; the allowlist is the only boundary. Its `/f/<token>/<name>` route serves brain files too big for Discord without the bearer (the random token is the key), only when `remoteMcp.publicUrl` is set.
- **Console output goes to stderr — stdout is the MCP stdio transport.** Entry point is `packages/core/supervisor.ts`.
- **Hot-reload boundary:** worker code in `packages/core/` and all plugin packages are hot-reloadable via worker restart. Supervisor code (`supervisor.ts`, IPC types, MCP server) requires a full session restart (exit + re-run `choomfie`). `packages/shared/` changes require a worker restart at minimum.
- Auto-restart triggers: persona switch, plugin enable/disable, voice config change — all send `request_restart` IPC → supervisor restarts worker → confirmation to the Discord channel.
- Daemon ↔ worker state goes through files, so the worker's handlers are the same in every mode. `meta/worker-health.json` carries the heartbeat up; `meta/incoming/` carries inbound Discord messages up; `meta/control.json` carries `/compact`, `/clear`, `/stop` and `/resume` requests down; `meta/daemon-state.json` carries daemon state down (read by `/status`, `/usage`, and the rate-limit alerter).

**Settings**
- `model` / `fallbackModel` are **top level, not under `daemon`** — they are not daemon-specific. Both the daemon (via the Agent SDK) and foreground/`--tmux` (via `bin/choomfie` → `scripts/resolve-model.ts`) read the same value. They used to live at `daemon.model`, which meant `/model` silently did nothing in foreground mode; `mergeConfig` migrates the old key forward and drops it.
- Settings are declared once in `packages/core/lib/settings.ts` with their parser, bounds, suggestions and when the change takes effect. Add one there and `/config` picks it up automatically. `suggestions` are hints, not an allowlist.
- **Do not add a `ConfigManager` setter without a caller**, or a config key nothing reads. `setRateLimitMs` and `setDaemonConfig` sat uncalled for a long time while this file claimed settings were adjustable, and they weren't; `autoSummarize` was a switch read by nothing until it was removed. A switch that does nothing is worse than no switch. (Known remaining case: `voice.pipeline` / `realtime` / `dailyLimits` / `blockCloudInPrivate` are validated but not yet wired into the voice manager — see roadmap.)

**Rate limits and usage**
- The SDK's `rate_limit_event` payload **does not match the SDK's own types.** `SDKRateLimitInfo` declares one flat window; some builds instead send an undeclared `unifiedWindows` object holding every window, with the flat fields describing only the tightest. `parseRateLimitInfo` prefers `unifiedWindows` and falls back; `/usage` labels a lone window "binding window only".
- **The snapshot only updates on a turn.** An idle session's figures stop moving and go stale — observed 10.9h old, still rendering a window that had reset hours earlier. `isRateLimitStale` / `viewRateLimitWindows` in `lib/daemon-status.ts` are the single source of truth for "is this still true"; both `/usage` and the alerter go through them.
- `modelUsage` and `total_cost_usd` on a result are **session-cumulative** (verified: a model's `inputTokens` climbs across results), so they are assigned, not accumulated. `usage` (input + cache read + cache write — `input_tokens` alone is ~2 per call once cached) and the turn count (one per result; `num_turns` is round-trips within one prompt) are per-turn and *are* accumulated. Getting these backwards silently double-counts.
- `state.rateLimit` is account-level and deliberately **not** reset by `startSession`. `state.modelUsage` is per-session and is reset.

## Key Details

- Owner auto-detected from Discord app info on first startup (`lib/discord.ts`) and added to the allowlist
- Permission relay: owner receives tool approval requests via DM, replies `yes/no <code>`
- State lives in `~/.claude/plugins/data/choomfie-inline/` (token, access list, database, inbox)
- Memory auto-compactor: core memories capped at 20; oldest auto-archived with `[auto-archived]` prefix and `auto-archived,core-memory` tags
- DMs require `Partials.Channel` + `Partials.Message` in discord.js
- Attachments downloaded to `…/choomfie-inline/inbox/` (`file_path` = first, `file_paths` = all, semicolon-separated)
- GitHub integration shells out to `gh` via `lib/handlers/github.ts` (15s timeout)
- Servers: only responds when @mentioned or replied to; an @mention in a text channel opens a thread (auto-thread, `/brain status threads:false` to opt out), and in its own threads it answers everything. DMs: always responds. @mentions stripped before forwarding
- Rate limit configurable in config.json (`rateLimitMs` default 5s per user — the owner is exempt, others get a ⏳). Always-on per channel with `/listen` (docs/commands.md)
- Typing indicator: state machine in `lib/typing.ts`. `keep_typing: true` on `reply` holds it between multi-message workflows. Safety timeout 2 min; not shown for always-on looks
- Allowlist loaded at startup from access.json; `allow_user`/`remove_user` update in-memory + persist (no restart). Manual file edits require a restart
- Personas stored in config.json, switchable from Discord (auto-restarts worker)
- `search_messages` paginates up to 1000 messages for user/keyword filtering
- Owner-only: `/persona switch|new`, `/memory save|forget`, `/plugins`, `/config`, `/model`, `/mode`, `/access`, `/compact`, `/clear`, `/brain`, `/stop`, `/restart`, `/resume`, `/check`, `/listen`, `/pipeline`, `/voice`. Tool calls are **not** bound to the calling Discord user (only `delegate` checks `callerIsOwner`); "owner only" on other tools, the birthday tools included, is a prompt rule, not code

## Token Budget

This file is loaded into every daemon session's context and re-read from cache on every turn, as is `docs/` content you open. Measured: at 31.7KB it was ~7,900 tokens — roughly a quarter of the session's entire resident context, for documentation a Discord persona never needs. Keep it to rules and architecture; put inventories, walkthroughs and examples in `docs/`.

The same applies to plugins: their tool schemas and instructions are resident too (voice ~511, browser ~844, tutor ~2,211, socials ~4,232 tokens; waymond, webbrains, free and harnesses 0 — they are brains, not tools). Enable only what's in use.
