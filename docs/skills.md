# Skills

Skills are slash commands run in the Claude Code terminal (foreground mode). They live in `packages/core/skills/`.

> **Check they load.** The skills were moved from a root `skills/` folder into `packages/core/skills/`, and the plugin is loaded with `--plugin-dir <repo root>`, where Claude Code looks for `<root>/skills/`. `.claude-plugin/plugin.json` declares no skills path. If `/choomfie:configure` doesn't autocomplete in a foreground session, that is why; the fix is on the [roadmap](roadmap.md). Everything they do can also be done from Discord or by editing the data directory.

## Built-in skills

| Skill | What it does | Discord equivalent |
|---|---|---|
| `/choomfie:configure <token>` | Save the Discord bot token to the data directory's `.env` | none (`./install.sh` also asks for it) |
| `/choomfie:access list \| add <id> \| remove <id> \| owner <id>` | Edit `access.json` by hand; needs a restart | `/access list \| allow \| revoke` (live, no restart) |
| `/choomfie:memory [list \| search <q>]` | Read memories from the database | `/memory list \| search \| save \| forget` |
| `/choomfie:status` | Config overview: persona, access, plugins, features | `/status`, `/config` |

Notes:

- There is no working pairing flow. `!pair` in a DM replies with a code, but nothing consumes it (the code only lives in the worker's memory). Use `/access allow @user`.
- `access.json` has no working `policy` switch. An empty `allowed` list means anyone; otherwise only the listed users.
- The memory skill's allowed tools are `Read` and `Bash(ls *)`, so it can show memories but not change them. Use `/memory save|forget` in Discord.

## Project skill

`.claude/skills/new-web-brain/` walks an agent through adding a chat website as a brain ([webbrain.md](webbrain.md)). It is a skill for working *on* Choomfie, not part of the plugin.

## Adding a skill

Add `packages/core/skills/<name>/SKILL.md`:

```markdown
---
name: my-skill
description: Does something cool.
user-invocable: true
argument-hint: <arg>
allowed-tools:
  - Read
  - Bash(echo *)
---

Instructions for Claude. $ARGUMENTS contains user input.
```

Skills are terminal commands the user runs; MCP tools ([tools.md](tools.md)) are what Claude calls during a conversation. A daemon session loads no plugin and so has no skills.
