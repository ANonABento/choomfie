# Choomfie

A personal Discord agent that runs through your [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI plan — persistent memory, switchable personas, reminders, Discord interactions (buttons/slash commands/modals), GitHub integration, and voice/tutor/social plugins.

## Contents

- [Quick Start](#quick-start) · [Lifecycle](#lifecycle)
- [Requirements](#requirements) · [Install](#install)
- [Running Choomfie](#running-choomfie) · [Discord Access](#discord-access)
- [Usage & Commands](#usage--commands)
- [Cost & Session Controls](#cost--session-controls)
- [Architecture](#architecture) · [Plugins](#plugins)
- [Project Structure](#project-structure) · [Troubleshooting](#troubleshooting) · [Docs](#docs)

## Quick Start

```bash
git clone https://github.com/ANonABento/choomfie.git
cd choomfie
./install.sh          # installs deps, prompts for Discord token, installs CLI to ~/.local/bin

choomfie               # foreground session, via your Claude Code plan
```

## Lifecycle

There is no separate gateway service — Choomfie runs for as long as its process does.

| Action | Command |
| --- | --- |
| Start (foreground) | `choomfie` |
| Start in tmux | `choomfie --tmux` |
| Start always-on (tmux + caffeinate) | `choomfie --always-on` |
| Start autonomous daemon | `choomfie --daemon` |
| Stop | quit the CLI (`Ctrl+C` / `/exit`), `tmux kill-session -t choomfie-claude-code`, or `bun run daemon --stop` for the daemon |
| Start at login (macOS) | `bun run install:launchd` |
| Wipe stored state | `bun packages/core/scripts/reset.ts [scope]` |

## Requirements

[Bun](https://bun.sh) · [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) with a signed-in account/plan · a Discord bot token ([setup guide](docs/discord-setup.md))

## Install

```bash
git clone https://github.com/ANonABento/choomfie.git
cd choomfie
./install.sh
```

The installer installs Bun deps, prompts for a Discord token, writes Choomfie data under `~/.claude/plugins/data/choomfie-inline`, and installs `choomfie` into `~/.local/bin`. Reload your shell if `~/.local/bin` is not on your `PATH`.

## Running Choomfie

```bash
choomfie            # foreground session
choomfie --tmux     # run in a detached tmux session
choomfie --daemon   # Discord-only daemon backed by Agent SDK sessions (auto-restart, session cycling)
```

Internally this launches `claude --plugin-dir . --dangerously-load-development-channels server:choomfie` (or `bun packages/core/daemon.ts` for `--daemon`). On first run, if the installer didn't set the token, run `/choomfie:configure <discord-bot-token>` from inside Claude Code. Data lives under `~/.claude/plugins/data/choomfie-inline`.

## Discord Access

Restrict Choomfie to trusted users. **Never set an open allow-all policy** unless you intend anyone reachable by the bot to drive an agent with tool access.

Access is stored in `~/.claude/plugins/data/choomfie-inline/access.json`.

The owner (whoever created the Discord application) is detected on first start and added automatically. To let someone else in, run `/access allow @user` in Discord (`/access revoke` to remove, `/access list` to see who's in). An empty allowlist means anyone can talk to the bot — keep at least yourself on it.

## Usage & Commands

In servers, `@mention` the bot and it opens a thread for the conversation, answering everything there without a mention (`/brain status threads:false` to answer inline in a channel instead). In DMs, just talk. In group DMs (where the bot isn't a member), use `/choomfie <prompt>` or right-click a message → Apps → Ask Choomfie.

Your first message starts a chat, titled after what you said. `/clear` starts a new one and `/resume` brings an old one back. Each thread, DM and group DM is its own chat.

| Command | Description |
| --- | --- |
| `/remind add` · `list` · `cancel <id>` | Set / list / cancel reminders |
| `/memory list` · `search` · `save` · `forget` | List, search, save, delete memories |
| `/github <check>` | Check PRs, issues, notifications |
| `/persona list` · `switch` · `new` | List, switch, create personas |
| `/clear [cwd]` · `/resume [chat]` | Start a new chat (optionally in another project) / list, rename or bring back a chat |
| `/compact` · `/stop` | Free up context keeping a summary / interrupt the reply in progress |
| `/access list` · `allow` · `revoke` | Who can talk to the bot |
| `/plugins` | List, enable, or disable plugins |
| `/voice` | Voice provider setup |
| `/lesson` · `/progress` | Start a lesson / show learning progress |
| `/status` · `/usage` | Bot status / plan-limit windows, cost and tokens |
| `/config` · `/model` | Change a setting / pick the model (owner) |
| `/listen on\|off\|status` | Let the bot follow a server channel without being mentioned |
| `/restart` | Restart on the code on disk (owner, daemon mode) |
| `/help` | Show all commands and capabilities |

**Claude Code terminal skills** (run in the CLI, not Discord):

| Skill | Description |
| --- | --- |
| `/choomfie:configure <token>` | Set Discord bot token |
| `/choomfie:access` | Manage access policy and allowlist |
| `/choomfie:memory` | View/manage memories |
| `/choomfie:status` | Full config overview |

## Cost & Session Controls

`choomfie --daemon` cycles Claude sessions automatically when context gets heavy (~120k tokens or 80 turns), capturing a handoff summary first — see [Daemon Mode](CLAUDE.md#daemon-mode-choomfie---daemon).

`/clear`, `/compact` and `/resume` from Discord need the daemon, which owns the session. In a foreground session, type them in the terminal instead.

`/clear cwd:<dir>` starts the new chat in another project. Allowed directories are listed in `chatRoots` in `~/.claude/plugins/data/choomfie-inline/config.json`, e.g. `"chatRoots": ["~/projects"]`.

## Architecture

Immortal supervisor over a disposable worker, connected to Claude Code over MCP stdio:

```text
Claude Code ←MCP stdio→ supervisor.ts (immortal)
                          │ Bun IPC
                        worker.ts (disposable) → Discord + plugins + tools
```

**Daemon mode** (`choomfie --daemon`) — Discord-only autonomous operation:

```text
daemon.ts → worker.ts (Discord + tools, same worker as above)
          → one Agent SDK session per thread / channel / DM, compacted with a handoff summary when heavy
```

See [docs/architecture.md](docs/architecture.md), [docs/supervisor-architecture.md](docs/supervisor-architecture.md) and [docs/daemon.md](docs/daemon.md).

## Plugins

| Plugin | Description |
| --- | --- |
| **Voice** | Full-duplex voice chat: local STT/TTS, VAD, interruption handling, streaming, multi-speaker. |
| **Browser** | Playwright browsing: navigate, click, type, screenshot, evaluate JS. |
| **Tutor** | Language learning: structured lessons, SRS, quizzes, module tools. |
| **Socials** | YouTube, Reddit, LinkedIn, X workflows. |

**Voice setup** — `brew install whisper-cpp` (local STT), `pip install kokoro-onnx soundfile` (local TTS). Cloud providers via API keys in the runtime env. See [docs/voice-plugin.md](docs/voice-plugin.md). Avatar Activity in voice calls: [docs/activity.md](docs/activity.md) (`bun run activity:dev`).

## Project Structure

```text
bin/choomfie                # launcher (foreground / --tmux / --daemon)
packages/
  shared/                   # @choomfie/shared — types + utils
  core/                     # supervisor / worker / daemon + lib/, skills/, scripts/, test/
plugins/                    # voice/, browser/, tutor/, socials/
docs/
```

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Discord ignores you | `/access list` (or check `allowed` in `access.json`, then restart). |
| No owner detected | Owner is auto-detected from Discord app info on startup; re-run once the bot token is set. |
| Bot token not set | Run `/choomfie:configure <token>` from Claude Code, or re-run `./install.sh`. |
| `choomfie legacy` / `choomfie claude-code` don't work | Removed — just run `choomfie`. |

## Docs

- [Discord Setup](docs/discord-setup.md)
- [Architecture](docs/architecture.md) · [Daemon](docs/daemon.md) · [Commands](docs/commands.md) · [Tools](docs/tools.md) · [Configuration](docs/configuration.md)
- [Writing plugins](docs/plugin-api.md) · [Voice Plugin](docs/voice-plugin.md)
- [Roadmap](docs/roadmap.md) · [How it compares](docs/comparison.md)

## License

[MIT](LICENSE)
