# How Choomfie compares

Researched 2026-12-06 from each project's own pages. Star counts are as read that day. **[unverified]** marks anything that came only from secondary sources. This file dates quickly: re-check before relying on a row.

## Short version

- **Nothing found combines what Choomfie does**: Discord-native UI (buttons, modals, slash commands, threads as chats), one Claude session per location with handoff compaction, a hot-reloadable worker, and other "brains" (chat websites, free API tiers, other coding CLIs) behind the same chat.
- **The baseline to beat is Anthropic's own Discord channel plugin.** It is legitimate and maintained, and today it is one session with reply / react / edit / history / threads and nothing else. If Anthropic extends it, Choomfie's Claude-side value shrinks to memory, personas, voice, the daemon and the UI.
- **The biggest gap against every serious rival is isolation.** The daemon runs `bypassPermissions` on the host, and tool calls are not bound to the Discord user who caused them. NanoClaw, Hermes and cc-connect all isolate per session or per user.
- **The second gap is proactivity.** Rivals have general scheduled jobs and inbound webhooks; Choomfie has reminders.
- **Breadth is not a gap worth closing.** OpenClaw covers 25+ chat platforms and paid for it with a poor security record.

## Policy: running on a Claude subscription

Read on Anthropic's pages (Claude Code legal page, Agent SDK overview, Help Center "Use the Claude Agent SDK with your Claude plan"):

- Subscription sign-in is for "ordinary use of Claude Code and other native Anthropic applications". Signing in to the unmodified Claude Code binary with your own subscription is allowed.
- Third-party developers may not offer claude.ai login in their own products, route requests through plan credentials on behalf of users, or collect or intermediate Claude credentials. Products built on the Agent SDK "should use API key authentication".
- Advertised limits "assume ordinary, individual usage of Claude Code and the Agent SDK". Anthropic may enforce without notice.
- As of the 15 June and 7 October 2026 notices: Agent SDK and `claude -p` usage on a plan sign-in still draws from subscription limits. Max, Ultra and Team plans include monthly API credits that cover the Agent SDK only when it runs with a Console API key.

Press timeline: on 4 April 2026 Anthropic stopped subscriptions powering OpenClaw and similar harnesses; a partial reversal with a metered credit was announced in May and then paused.

What this means here:

- Choomfie never touches Claude credentials (it launches Claude Code, or the Agent SDK on the local login), which is the right side of the clearest line.
- One person's own bot is the tolerated case. **A 24/7 daemon answering several allowlisted people on one subscription is the pattern April's enforcement targeted.** Keep the allowlist small, or run the daemon on a Console API key (which the included plan credits can now cover).
- Separate from Anthropic: driving chat websites through a stealth browser and rotating free-tier keys can breach those providers' terms. `webbrain sites` records each site's terms; spare accounts only (already the rule).

Sources: <https://code.claude.com/docs/en/legal-and-compliance> · <https://code.claude.com/docs/en/agent-sdk/overview> · <https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan>

## Matrix

| | Choomfie | OpenClaw | NanoClaw | Hermes Agent | Official Discord channel | cc-connect | claude-code-telegram |
|---|---|---|---|---|---|---|---|
| Chat platforms | Discord | 25+ | ~19, added by skills | 7–21 | Telegram, Discord, iMessage | 12+ | Telegram |
| Claude on a subscription | Yes (Claude Code / SDK login) | `claude-cli` backend; contested | Not stated | Contested, reported buggy | Yes, first-party | Yes (local CLI login) | Yes, or API key |
| Other models | Chat websites, free APIs, other CLIs | Many, incl. local | Codex, Cursor, OpenCode | Many | No | 10+ CLIs, any ACP agent | No |
| Memory | SQLite: 20 core + archival, optional embeddings | Local files | Per agent group | Files, full-text session search, user model | None | Not stated | Session persistence |
| Scheduling | Reminders (cron, nag) | Automations | Tasks with script gates | Cron, delivered anywhere | Separate cloud tasks | Natural-language cron | Cron + webhooks |
| Voice | STT/TTS in voice channels, avatar Activity | Companion apps | Not stated | Voice memos, TTS | No | STT/TTS | Transcription |
| Extensions | 8 in-repo plugins | ClawHub (large; was poisoned) | Skills that edit the code | Self-written skills | Claude Code plugins | Not stated | Not stated |
| Isolation | **None; `bypassPermissions` in the daemon** | Opt-in sandbox | Container per session, credential vault | 6 sandbox backends | Claude Code permission modes | Optional OS user per project | Directory sandbox |
| Access control | Allowlist, owner approval by DM | DM pairing | Mounts | Pairing, command approval | Pairing, allowlist, permission relay | Not stated | Allowlist, per-user cost caps |
| Rich chat UI | Buttons, slash commands, modals, threads | Canvas, apps | Not stated | Not found | Text, reactions, threads | Not stated | Not stated |
| Licence / stars | MIT | MIT / 395.7k | MIT / 31.2k | MIT / 268.7k | Anthropic plugin repo | MIT / 16.6k | MIT / 2.8k |

## The alternatives

**OpenClaw** (<https://github.com/openclaw/openclaw>) — a Node gateway on your own hardware with the widest reach: chat platforms, device apps, a skills marketplace. Its record is the cautionary tale: a one-click RCE (CVE-2026-25253), hundreds of malicious marketplace skills, tens of thousands of exposed instances. Better on breadth and community; worse on security, size and a contested Claude subscription path.

**NanoClaw** (<https://github.com/qwibitai/nanoclaw>) — small host that routes each session to a Docker container running the Agent SDK; credentials sit behind a vault gateway so agents never see keys; scheduled tasks have a cheap "script gate" that decides whether to wake the model. Better on isolation and auditability; no voice, personas or rich UI, and customising means editing code.

**Hermes Agent** (<https://github.com/NousResearch/hermes-agent>) — self-improving agent: writes its own skills after hard tasks, searches past sessions, models the user, runs cron jobs, six sandbox backends, imports from other agents. Better on memory depth and autonomy; poor fit for Claude subscribers and not Discord-native.

**Anthropic first-party** — *Channels* (research preview; <https://code.claude.com/docs/en/channels>): an MCP server pushes chat events into a running Claude Code session, with official Telegram, Discord and iMessage plugins, pairing and an allowlist. Events only arrive while the session is open; one session; no memory, personas, voice or slash commands. Custom channels (Choomfie in foreground mode) need the development flag. *Remote Control* drives a local session from the Claude apps. *Cloud scheduled tasks* run agents on Anthropic's infrastructure. *Claude Tag* is Slack-only for Team and Enterprise. *Managed Agents* is API-billed hosting. None of the hosted ones run on a personal subscription.

**cc-connect** (<https://github.com/chenhg5/cc-connect>) — one Go binary relaying local agent CLIs (Claude Code, Codex, Gemini, OpenCode, any ACP agent) to a dozen chat platforms, with cron, voice and per-project OS-user isolation. A relay, not an assistant: no personas or memory found.

**Coding remotes** — Happy (<https://github.com/slopus/happy>, mobile/web client with an encrypted relay), CloudCLI (<https://github.com/siteboon/claudecodeui>, web UI, AGPL), claude-code-telegram (<https://github.com/RichardAtCT/claude-code-telegram>: cron, a webhook server with GitHub signature checks, per-user cost caps, audit log), claude-code-discord (<https://github.com/zebbern/claude-code-discord>: role-based access, branch-to-channel mapping). Narrower than Choomfie; ahead on webhooks, cost caps and role-based access.

**Routers** — LiteLLM, OpenRouter, claude-code-router, and free-tier aggregators (FreeLLMAPI, LLM-API-Key-Proxy) do what `@choomfie/apibrain` does, as standalone infrastructure. LiteLLM's PyPI package was compromised in March 2026 (credential theft), which argues for keeping routing in-repo with few dependencies, as it is.

Not checked: Omnara, Conductor, ccbot, Letta, n8n. Reported but unverified: OpenCode losing Claude subscription login; Gemini CLI closing to consumers in favour of Antigravity; Vibe Kanban's parent shutting down.

## Worth borrowing

Ranked by how much each closes a real gap. Each is an item in [roadmap.md](roadmap.md).

1. **Isolation for the daemon** — per-chat sandboxing and binding tool calls to the calling user (NanoClaw, Hermes, cc-connect).
2. **Scheduled actions with a script gate** — a cron that runs a cheap check first and only wakes a brain when there is something to do (NanoClaw). Saves plan quota.
3. **Inbound webhooks** — CI results, alerts and GitHub events as messages to a chat (official channels' webhook receiver, claude-code-telegram).
4. **Search over past sessions** and self-written lessons (Hermes). Choomfie's Brain Library and context store are the half-built versions of this.
5. **Working pairing** for adding users, as the official plugins and OpenClaw have; Choomfie's `!pair` is currently a dead end.
6. **Per-user caps and an audit log**, if anyone but the owner stays on the allowlist (claude-code-telegram).
7. **Track the official channel contract**, so foreground mode could drop the development flag if custom channels are ever allowed.
8. **Key handling**: keep provider keys and browser profiles out of reach of brains that run commands (NanoClaw's vault idea, scaled down).

Not worth it now: more chat platforms, a public skills marketplace, device apps.
