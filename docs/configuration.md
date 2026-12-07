# Configuration

`config.json` is the single settings source for every mode. It lives in the data directory (`~/.claude/plugins/data/choomfie-inline/`, or `CHOOMFIE_DATA_DIR` / `CLAUDE_PLUGIN_DATA` when set). Secrets live separately in that directory's `.env` (`DISCORD_TOKEN`, provider API keys).

## Config (config.json)

```json
{
  "activePersona": "takagi",
  "rateLimitMs": 5000,
  "plugins": [],
  "personas": { ... },
  "voice": { "stt": "auto", "tts": "auto", "ttsSpeed": 0.7 },
  "model": "opus",
  "fallbackModel": "sonnet",
  "daemon": {
    "tokenThreshold": 120000,
    "turnThreshold": 80
  }
}
```

`model` / `fallbackModel` are **top level, not under `daemon`** — they are not daemon-specific. Both optional; omitted means Claude Code's own default. Accepts an alias (`opus`, `sonnet`, `haiku`) or a full model id.

Two readers, one value:
- `--daemon` reads it in `packages/core/daemon.ts` and passes it to the Agent SDK
- foreground and `--tmux` resolve it in `bin/choomfie` (via `packages/core/scripts/resolve-model.ts`) and pass `--model` to the `claude` CLI

They used to live at `daemon.model`, which meant `/model` silently did nothing in foreground mode — you changed it, restarted, and got the old model back. `mergeConfig` migrates the old key forward and drops it, so there is only ever one place to look. `fallbackModel` still only applies to `--daemon`; the CLI has no equivalent.

`effort` (top level, every mode) is the reasoning effort: `low`, `medium`, `high`, `xhigh`, `max`. Unset means **`medium`** — measured on a Discord chat at Claude Code's default, over half the output tokens were thinking, small talk included. The daemon passes it to each session; `bin/choomfie` passes `--effort` (read through `scripts/resolve-model.ts effort`). `/config effort high` for heavier work.

`daemon.maxSessions` (default 3) caps how many Claude sessions — one per thread, channel and DM — run at once; idle ones close first ([daemon.md](daemon.md#chats-and-sessions)). In `/config`; takes effect on the next daemon start.

`daemon` otherwise holds the cycling thresholds — read at startup by `packages/core/daemon.ts` and threaded into daemon state, so `packages/core/daemon/` never has to import `lib/`. Changes take effect on the next daemon start.

### Changing settings

`/config` (owner only) lists every adjustable setting with its current value; `/config setting:<key> value:<v>` changes one, and `value:default` restores the built-in. `/model [model] everywhere:true` is a shortcut for `model`, the setting changed most often — it routes through the same `Setting` object (`parseModel`), so the two can't disagree about validation. Without `everywhere`, in daemon mode `/model` sets one chat's model instead ([commands.md](commands.md)).

Settings are declared once in `packages/core/lib/settings.ts` with their parser, bounds, suggestions, and when the change takes effect — add a setting there and `/config` picks it up automatically (Discord caps both the choice list and autocomplete suggestions at 25).

`suggestions` are hints, not an allowlist: `write()` still accepts anything valid, so a model id newer than the file is usable the day it ships. Whatever the user has typed is offered back as the first suggestion when it isn't already in the list — Discord gives no way to submit free text once a suggestion list is showing, so without that a valid-but-unlisted value looks rejected. A test asserts every suggestion a setting offers is one its own validator accepts.

Editing `config.json` by hand still works. `ConfigManager`'s setters are what `/config` calls; **do not add a setter without a caller**, or a key nothing reads — a switch that does nothing is worse than no switch (`autoSummarize` was one, removed Dec 2026 and now stripped from old files by `REMOVED_CONFIG_KEYS`).

### What `/config` can change

`rateLimitMs`, `model`, `fallbackModel`, `effort`, `defaultBrain`, `brainAccess`, `free.providersOff`, `free.footer`, `daemon.tokenThreshold`, `daemon.turnThreshold`, `daemon.maxSessions`. The list is `SETTINGS` in `lib/settings.ts`; `/config` with no value shows each one's current value and when a change takes effect.

### Keys set elsewhere or by hand

| Key | Set by | Notes |
|---|---|---|
| `activePersona`, `personas` | `/persona` | |
| `plugins` | `/plugins` | |
| `voice.stt`, `voice.tts`, `voice.ttsSpeed` | `/voice` | `ttsSpeed` defaults to 0.7 |
| `voice.pipeline`, `realtime`, `realtimeModel`, `dailyLimits`, `blockCloudInPrivate` | hand | Validated on load but **not wired into the voice manager yet** — see [voice-plugin.md](voice-plugin.md#switching-voice-pipelines) |
| `brainChannels`, `inlineChannels` | `/brain` | which brain answers where; channels that answer inline instead of threading |
| `chatRoots` | hand | directories `/clear cwd:` may start a chat in |
| `socials` | hand / the `*_auth` tools | per-network credentials and options |
| `pipelines`, `remoteMcp`, `free`, `harnesses` | hand | see the sections below, [free-brain.md](free-brain.md), [harness.md](harness.md) |

## Brains (`brainChannels`, `defaultBrain`, `brainAccess`)

`brainChannels` maps a channel or thread id to the brain that answers there, written by `/brain <name>`. Threads inherit their parent's entry unless set directly; anything with no entry gets `defaultBrain` (`/config`, default `claude`): set it to `free` and every new channel, thread and DM starts on the free brain. A default that isn't loaded (its plugin off) falls back to Claude. `/brain claude` under a non-Claude default stores an explicit `claude` entry; picking what a channel would inherit anyway clears its entry. each thread is its own backend conversation. `brainAccess` (`/config`, default `owner`) decides who a non-Claude brain answers: `owner`, or everyone on the allowlist. Anyone it turns away is answered by Claude as usual. `/config` also has `free.providersOff` and `free.footer` for the free brain (see [free-brain.md](free-brain.md)). Neither key is ever an access list: whether someone may talk to Choomfie at all is still access.json, checked first.

A server channel answers messages addressed to the bot (@mention, reply) unless `/listen` turned always-on on there (`listenChannels`, see [commands.md](commands.md)); then the channel's brain, whichever it is, also follows the rest of the chat.

## Free brain (`free`)

How `/brain free` routes across free API tiers and web brains: `strategy`, `priority`, optional per-bucket pins (otherwise buckets route by need from the providers' live model lists), the classifier (`classifier.targets` pin, `suggestAt`, the local `embeddings` stage), per-provider `models` pins/`limits`/`baseURL`/`enabled`, `footer` and `contextTokens`. All optional; invalid values fall back to the defaults with a warning. API keys never go in config.json — they're `<PROVIDER>_API_KEY` (and `_2`, `_3`… to pool more keys) in the data dir's `.env`. Full reference: [free-brain.md](free-brain.md).

## Pipelines (`pipelines`)

Local command-line tools a brain may run through the `pipeline` tool (see `docs/tools.md`). Edited by hand, like `chatRoots`, because each one widens what a chat, and the remote endpoint if the tools are on its allowlist, can do on this machine. Read at startup: restart after editing.

```json
"pipelines": {
  "lochara": {
    "dir": "~/lochara",
    "command": ["./lochara"],
    "allow": ["next", "requests", "concept", "part", "deliver", "build", "check", "render", "export"],
    "json": "--json",
    "about": "Makes anime 3D characters (VRM/GLB) for VRChat, VTubing and games. Start with [\"next\"]: it says what to run, pick or show."
  }
}
```

- **`dir`**: where it runs, and the only folder a path argument may point into (besides the job's own files folder).
- **`command`**: the program and fixed leading arguments, run without a shell.
- **`allow`**: subcommands a caller may give as the first argument. Keep it to what you'd let a remote caller run with your authority; leave out anything that writes where you don't want.
- **`json`** (optional): the flag that makes the tool print one JSON result on stdout; then its `show` pictures are posted and its `next` step is noted.
- **`about`** (optional, up to 300 characters): what the tool is for and how to start. A thread put on the pipeline (`/pipeline <name>`) tells its brain this once per chat, so a plain "make me a character" goes to the right tool there; nothing is added anywhere else.
- An entry that doesn't validate is left out and logged.

## Remote MCP endpoint (`remoteMcp`)

Lets a cloud agent — built for Ambition's Waymond, which only accepts remote MCP servers by URL — call a small allowlisted set of Choomfie tools over streamable HTTP. Code: `packages/core/lib/remote-mcp.ts`, started by the supervisor after stdio connects, or by the daemon. Off by default.

```json
"remoteMcp": {
  "enabled": true,
  "host": "127.0.0.1",
  "port": 4142,
  "tools": ["choomfie_status", "list_memories", "search_memory", "memory_stats", "list_reminders"]
}
```

- **Loopback only.** A non-loopback `host` is refused; expose it with a tunnel, e.g. `tailscale funnel 4142`, and give the agent `https://<machine>.<tailnet>.ts.net/mcp`.
- **Bearer token** in `<dataDir>/remote-mcp-token` (mode 0600), generated on first start. In Waymond: Integrations → MCP servers → "The server uses a token instead of a sign-in page".
- **The allowlist is the boundary.** Remote calls run with owner authority — an IPC tool call carries no Discord role — so the default is read-only. Tools not listed are neither listed nor callable. Adding `reply`, `save_memory` etc. gives the remote agent that power with no further check on Choomfie's side.
- **Links for files too big for Discord** (`"publicUrl": "https://<machine>.<tailnet>.ts.net"`, off when unset). A brain's reply file over 10 MB is first shrunk with ffmpeg (`fitForDiscord`); one that still doesn't fit is saved to `<dataDir>/shared-files/<token>/` and the reply carries `<publicUrl>/f/<token>/<name>`. That route needs no bearer — the 24-byte random token in the link is the key, so the link is as private as the Discord channel it's posted in. Shares expire after 7 days (swept hourly) and only work while this Mac and the tunnel are up. Read by the worker at start: `/restart` after setting it.
- Stateless: one `Server` + transport per POST, JSON responses, no SSE. Supervisor code, so changes need a full session restart; a bind failure (e.g. port held during a daemon session handoff) is logged and stdio carries on.
