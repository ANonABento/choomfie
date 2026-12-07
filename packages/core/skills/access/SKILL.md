---
name: access
description: Manage Choomfie Discord access — view/edit the allowlist and owner.
user-invocable: true
argument-hint: <list | add USER_ID | remove USER_ID | owner USER_ID>
allowed-tools:
  - Read
  - Write
  - Bash(ls *)
  - Bash(mkdir *)
---

Manage who can message Choomfie on Discord.

The access file is at `<data_dir>/access.json` (data dir = `CLAUDE_PLUGIN_DATA` env var, or `~/.claude/plugins/data/choomfie-inline/`). Format:
```json
{
  "owner": "discord_user_id_of_owner",
  "allowed": ["discord_user_id_1", "discord_user_id_2"]
}
```

The `owner` field designates which user has full control (can trigger dangerous tools like Bash, file operations, etc). All other allowlisted users can only chat, use memory, and set reminders — they cannot trigger system tools. The owner is detected from the Discord application on first start. An empty `allowed` list lets anyone message the bot, so never leave it empty.

Handle $ARGUMENTS:

**`list`** — Show all allowed user IDs and indicate which is the owner.

**`add <USER_ID>`** — Add a Discord user ID to the allowlist.

**`remove <USER_ID>`** — Remove a Discord user ID from the allowlist. Cannot remove the owner.

**`owner <USER_ID>`** — Transfer ownership to another allowlisted user.

Always create the directory and file if they don't exist. After changes, tell the user to restart Choomfie for changes to take effect (the file is read at startup; `/access allow|revoke` in Discord changes it live instead).
