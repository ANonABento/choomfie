/**
 * Slash commands — definition + handlers.
 *
 * Commands are registered once via `deployCommands()` (run separately or on startup).
 * Handlers are called from interactions.ts when a ChatInputCommand interaction arrives.
 *
 * All commands respond directly (no Claude roundtrip) for instant response.
 */

import {
  SlashCommandBuilder,
  EmbedBuilder,
  MessageFlags,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type ChatInputCommandInteraction,
} from "discord.js";
import type { AppContext } from "./types.ts";
import { AUTOCOMPLETE_LIMIT, BOT_PLACES, CLAUDE_BRAIN, EVERYWHERE, getBrain } from "@choomfie/shared";
import { brainAt, chatStateLines, liveChat } from "./chats/here.ts";
import { parentChannelId, resolveBrainId } from "./brain-router.ts";
import { VERSION } from "./version.ts";
import { registerCommand, registerButtonHandler } from "./register.ts";
import { formatContextUsage, isDaemonMode, readDaemonStatus } from "./daemon-status.ts";
import { McpProxy } from "./mcp-proxy.ts";
import { formatDuration, fromSQLiteDatetime } from "./time.ts";
import { isOwner, requireOwner } from "./handlers/shared.ts";
import { brainModelReply } from "./handlers/brain-model.ts";
import { brainStatus, fieldText } from "./handlers/brain-usage.ts";
import { buildGhArgs, runGh } from "./handlers/github.ts";
import { discoverPlugins } from "./plugins.ts";
import {
  MODEL_SETTING_KEY,
  SETTINGS,
  findSetting,
  parseModel,
  suggestValues,
} from "./settings.ts";
import {
  buildReminderModal,
  buildPersonaModal,
  buildMemoryModal,
} from "./handlers/modals.ts";

// --- Command definitions ---

// /remind add|list|cancel — reminders in one place
async function listReminders(interaction: ChatInputCommandInteraction, ctx: AppContext) {
  const active = ctx.memory.getActiveReminders(interaction.user.id);
  const unacked = ctx.memory.getUnackedReminders(interaction.user.id);

  if (active.length === 0 && unacked.length === 0) {
    await interaction.reply({
      content: "No active reminders. `/remind add` to set one.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const embed = new EmbedBuilder().setColor(0xf0883e).setTitle("Your Reminders");

  if (unacked.length > 0) {
    const lines = unacked.map((r) => `⚠️ **#${r.id}** — ${r.message}`);
    embed.addFields({ name: "Nagging", value: lines.join("\n") });
  }
  if (active.length > 0) {
    const lines = active.map((r) => {
      const ts = Math.floor(fromSQLiteDatetime(r.dueAt).getTime() / 1000);
      const cron = r.cron ? ` · ${r.cron}` : "";
      const timezone = r.timezone ? ` · ${r.timezone}` : "";
      return `⏰ **#${r.id}** — ${r.message} · <t:${ts}:R>${timezone}${cron}`;
    });
    embed.addFields({ name: "Pending", value: lines.join("\n") });
  }

  embed.setFooter({ text: `${active.length + unacked.length} total · /remind cancel <id> to remove` });

  await interaction.reply({
    embeds: [embed],
    flags: MessageFlags.Ephemeral,
  });
}

async function cancelReminder(interaction: ChatInputCommandInteraction, ctx: AppContext) {
  const id = interaction.options.getInteger("id", true);
  const reminder = ctx.memory.getReminder(id);

  if (!reminder) {
    await interaction.reply({
      content: `Reminder #${id} not found.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (reminder.userId !== interaction.user.id && !isOwner(ctx, interaction.user.id)) {
    await interaction.reply({
      content: "That's not your reminder.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  ctx.memory.cancelReminder(id);
  ctx.reminderScheduler.clearTimer(id);
  ctx.reminderScheduler.clearNagTimer(id);

  await interaction.reply({
    content: `Cancelled reminder **#${id}**: ${reminder.message}`,
    flags: MessageFlags.Ephemeral,
  });
}

registerCommand("remind", {
  where: BOT_PLACES,
  data: new SlashCommandBuilder()
    .setName("remind")
    .setDescription("Set, list, or cancel reminders")
    .addSubcommand((s) => s.setName("add").setDescription("Set a reminder (form)"))
    .addSubcommand((s) => s.setName("list").setDescription("List your active reminders"))
    .addSubcommand((s) =>
      s
        .setName("cancel")
        .setDescription("Cancel a reminder by ID")
        .addIntegerOption((o) =>
          o.setName("id").setDescription("Reminder ID (from /remind list)").setRequired(true)
        )
    )
    .toJSON(),
  handler: async (interaction, ctx) => {
    switch (interaction.options.getSubcommand()) {
      case "add":
        // showModal must be the first response — nothing before it.
        await interaction.showModal(buildReminderModal());
        return;
      case "cancel":
        await cancelReminder(interaction, ctx);
        return;
      default:
        await listReminders(interaction, ctx);
    }
  },
});

// /memory list|search|save|forget — memories in one place
registerCommand("memory", {
  where: BOT_PLACES,
  data: new SlashCommandBuilder()
    .setName("memory")
    .setDescription("List, search, save, or forget memories")
    .addSubcommand((s) => s.setName("list").setDescription("List core memories"))
    .addSubcommand((s) =>
      s
        .setName("search")
        .setDescription("Search core and archival memories")
        .addStringOption((o) => o.setName("query").setDescription("Search term").setRequired(true))
    )
    .addSubcommand((s) => s.setName("save").setDescription("Save something to memory (form, owner only)"))
    .addSubcommand((s) =>
      s
        .setName("forget")
        .setDescription("Delete a core memory (owner only)")
        .addStringOption((o) =>
          o.setName("key").setDescription("Core memory key").setRequired(true).setAutocomplete(true)
        )
    )
    .toJSON(),
  // Suggests keys that actually exist, so `forget` can't be a guess at a
  // spelling. In-memory read, well inside Discord's 3-second budget.
  autocomplete: async (interaction, ctx) => {
    const typed = interaction.options.getFocused().toLowerCase();
    await interaction.respond(
      ctx.memory
        .getCoreMemory()
        .filter((m) => m.key.toLowerCase().includes(typed))
        .slice(0, AUTOCOMPLETE_LIMIT)
        .map((m) => ({ name: m.key.slice(0, 100), value: m.key })),
    );
  },
  handler: async (interaction, ctx) => {
    const sub = interaction.options.getSubcommand();

    if (sub === "save") {
      if (await requireOwner(interaction, ctx)) return;
      await interaction.showModal(buildMemoryModal());
      return;
    }

    if (sub === "forget") {
      if (await requireOwner(interaction, ctx)) return;
      const forget = interaction.options.getString("key", true);
      const deleted = ctx.memory.deleteCoreMemory(forget);
      await interaction.reply({
        content: deleted
          ? `Forgot **${forget}**.`
          : `No core memory called **${forget}**. \`/memory list\` shows what's there.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === "search") {
      const search = interaction.options.getString("query", true);
      const core = ctx.memory.getCoreMemory().filter(
        (m) => m.key.includes(search) || m.value.toLowerCase().includes(search.toLowerCase())
      );
      const archival = ctx.memory.searchArchival(search, 5);

      if (core.length === 0 && archival.length === 0) {
        await interaction.reply({
          content: `No memories matching "${search}".`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const embed = new EmbedBuilder().setColor(0x5865f2).setTitle(`Memory Search: "${search}"`);

      if (core.length > 0) {
        const lines = core.map((m) => `**${m.key}** — ${m.value.slice(0, 100)}`);
        embed.addFields({ name: "Core", value: lines.join("\n").slice(0, 1024) });
      }
      if (archival.length > 0) {
        const lines = archival.map((m) => `${m.content.slice(0, 100)}`);
        embed.addFields({ name: "Archival", value: lines.join("\n").slice(0, 1024) });
      }

      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      return;
    }

    const core = ctx.memory.getCoreMemory();
    if (core.length === 0) {
      await interaction.reply({
        content: "No core memories saved yet. `/memory save` to add one.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("Core Memories")
      .setDescription(
        core.map((m) => `**${m.key}** — ${m.value.slice(0, 80)}`).join("\n").slice(0, 4000)
      )
      .setFooter({ text: `${core.length} memories · /memory search to search` });

    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
});

// /help — show all commands and capabilities
registerCommand("help", {
  where: BOT_PLACES,
  data: new SlashCommandBuilder()
    .setName("help")
    .setDescription("Show all commands and what I can do")
    .toJSON(),
  handler: async (interaction) => {
    const embed = new EmbedBuilder()
      .setColor(0x9b59b6)
      .setTitle("Choomfie Commands")
      .addFields(
        {
          name: "Reminders",
          value: [
            "`/remind add` — set a reminder (form)",
            "`/remind list` — list active reminders",
            "`/remind cancel <id>` — cancel a reminder",
          ].join("\n"),
          inline: false,
        },
        {
          name: "Memory",
          value: [
            "`/memory list` — list core memories",
            "`/memory search <term>` — search memories",
            "`/memory save` — save a memory (form)",
            "`/memory forget <key>` — delete a core memory",
          ].join("\n"),
          inline: false,
        },
        {
          name: "Personas",
          value: [
            "`/persona list` — list all personas",
            "`/persona switch <key>` — switch persona",
            "`/persona new` — create a persona (form)",
          ].join("\n"),
          inline: false,
        },
        {
          name: "Plugins",
          value: [
            "`/plugins` — list available plugins",
            "`/plugins enable:<name>` — enable a plugin",
            "`/plugins disable:<name>` — disable a plugin",
            "`/voice` — voice provider setup wizard",
          ].join("\n"),
          inline: false,
        },
        {
          name: "Settings",
          value: [
            "`/config` — view all settings and current values",
            "`/config setting:<name> value:<v>` — change one",
            "`/model [model]` — view or change the model I run on",
          ].join("\n"),
          inline: false,
        },
        {
          name: "Conversation (owner only) — follows the channel's brain",
          value: [
            "`/brain [name]` — who answers here (Claude, Waymond, …)",
            "`/stop` — interrupt the reply in progress",
            "`/clear [cwd]` — start a new chat here (Claude: daemon only; `cwd` picks the project)",
            "`/resume [chat]` — see this channel's chats, rename, or bring an old one back",
            "`/compact` — free up Claude's context, keep a summary",
            "_Saved memories and reminders survive all of these._",
          ].join("\n"),
          inline: false,
        },
        {
          name: "Access (owner only)",
          value: [
            "`/access list` — who can talk to me",
            "`/access allow @someone` — let them in",
            "`/access revoke @someone` — shut them out",
          ].join("\n"),
          inline: false,
        },
        {
          name: "Other",
          value: [
            "`/choomfie <prompt>` or right-click → Apps → Ask Choomfie — works in group DMs too",
            "`/github <check>` — PRs, issues, notifications",
            "`/status` — bot status, this channel's brain, session and context usage",
            "`/usage` — plan limits and what this session cost",
          ].join("\n"),
          inline: false,
        },
        {
          name: "In Chat",
          value:
            "You can also just talk to me! Ask me to set reminders, remember things, check GitHub, switch personas, or anything else.",
          inline: false,
        }
      )
      .setFooter({ text: "@ me in a server or DM me directly" });

    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
});

// /github <subcommand>
registerCommand("github", {
  where: BOT_PLACES,
  data: new SlashCommandBuilder()
    .setName("github")
    .setDescription("Check GitHub status")
    .addStringOption((o) =>
      o
        .setName("check")
        .setDescription("What to check")
        .setRequired(true)
        .addChoices(
          { name: "Open PRs", value: "prs" },
          { name: "Open Issues", value: "issues" },
          { name: "Notifications", value: "notifications" },
          { name: "Current PR Status", value: "pr_status" }
        )
    )
    .addStringOption((o) =>
      o.setName("repo").setDescription("Repository (owner/repo format, optional)")
    )
    .toJSON(),
  handler: async (interaction) => {
    await interaction.deferReply();

    const command = interaction.options.getString("check", true);
    const repo = interaction.options.getString("repo");
    const ghArgs = buildGhArgs(command, repo);

    if (!ghArgs) {
      await interaction.editReply({ content: `Unknown command: ${command}` });
      return;
    }

    try {
      const output = await runGh(ghArgs);
      await interaction.editReply({ content: `\`\`\`\n${output.slice(0, 1900)}\n\`\`\`` });
    } catch (e: any) {
      await interaction.editReply({ content: `GitHub CLI error: ${e.message}` });
    }
  },
});

/** Who answers in this channel, and for whom — the old `/brain status`. */
function brainHere(interaction: ChatInputCommandInteraction, ctx: AppContext): string {
  const parentId = parentChannelId(interaction.channel);
  const id = resolveBrainId(interaction.channelId, parentId, (c) => ctx.config.getChannelBrain(c), ctx.config.getDefaultBrain());
  if (id === CLAUDE_BRAIN) return "**Claude**";
  const brain = getBrain(id);
  const own = ctx.config.getChannelBrain(interaction.channelId) || !parentId ? "" : " (from parent channel)";
  const who = ctx.config.getBrainAccess() === "owner" ? "owner only" : "allowlist";
  return brain ? `**${brain.label}**${own} · ${who}` : `\`${id}\` ⚠️ not loaded`;
}

/** The brain answering here, plus the chat it holds: title, cwd, when it started. */
async function chatHere(interaction: ChatInputCommandInteraction, ctx: AppContext): Promise<string> {
  const lines = [brainHere(interaction, ctx)];
  const { brain, chat } = await liveChat(interaction, ctx);
  if (chat) {
    lines.push(...chatStateLines(ctx, brain, chat));
  } else if (brain === CLAUDE_BRAIN && !(await isDaemonMode(ctx.DATA_DIR))) {
    lines.push("Chat: the terminal session");
  } else {
    lines.push("Chat: none yet");
  }
  return lines.join("\n");
}

// /status
registerCommand("status", {
  data: {
    ...new SlashCommandBuilder()
      .setName("status")
      .setDescription("Show bot status and stats, and who answers here")
      .toJSON(),
  },
  // DMs and group DMs too: it's how you see which brain holds a chat there.
  where: EVERYWHERE,
  handler: async (interaction, ctx) => {
    const stats = ctx.memory.getStats();
    const uptime = ctx.startedAt ? formatDuration(Date.now() - ctx.startedAt) : "unknown";
    const persona = ctx.config.getActivePersona();
    const personas = ctx.config.listPersonas();
    const botUser = ctx.discord.user;

    // Plugin info (voice details folded in when enabled)
    const enabledPlugins = ctx.config.getEnabledPlugins();
    const voiceConfig = ctx.config.getVoiceConfig();
    const pluginStatus = enabledPlugins.length > 0
      ? enabledPlugins.map((p) => {
          const loaded = ctx.plugins.find((pl) => pl.name === p);
          const tools = loaded?.tools?.length ?? 0;
          if (p === "voice" && loaded) {
            return `voice (${tools}t) STT=${voiceConfig.stt} TTS=${voiceConfig.tts}`;
          }
          return loaded ? `${p} (${tools}t)` : `${p} ⚠️`;
        }).join("\n")
      : "none";

    const embed = new EmbedBuilder()
      .setColor(0x9b59b6)
      .setAuthor({
        name: `${botUser?.username ?? "Choomfie"} v${VERSION}`,
        iconURL: botUser?.displayAvatarURL() ?? undefined,
      })
      .addFields(
        { name: "Uptime", value: uptime, inline: true },
        { name: "Persona", value: `**${persona.name}**`, inline: true },
        { name: "Messages", value: `${ctx.messageStats.received} in / ${ctx.messageStats.sent} out`, inline: true },
        { name: "Memory", value: `${stats.coreCount} core · ${stats.archivalCount} archival`, inline: true },
        { name: "Reminders", value: `${stats.reminderCount} active`, inline: true },
        { name: "Access", value: `${ctx.allowedUsers.size} users`, inline: true },
        { name: "Plugins", value: pluginStatus, inline: true },
        { name: "Here", value: await chatHere(interaction, ctx), inline: true },
      );

    // The brain answering here reports on itself (providers, health, quota for API brains).
    const hereId = resolveBrainId(interaction.channelId, parentChannelId(interaction.channel), (c) => ctx.config.getChannelBrain(c), ctx.config.getDefaultBrain());
    const hereBrain = getBrain(hereId);
    const hereLines = hereBrain ? await brainStatus(hereBrain) : [];
    if (hereLines.length) embed.addFields({ name: `${hereBrain!.label} brain`, value: fieldText(hereLines) });

    // Daemon block — only when a daemon is actually supervising. In foreground
    // mode there is no session to report on, and an empty "Session: unknown"
    // field reads like something is broken.
    const daemon = await readDaemonStatus(ctx.DATA_DIR);
    if (daemon) {
      const sessionUptime =
        typeof daemon.sessionUptimeSeconds === "number"
          ? formatDuration(daemon.sessionUptimeSeconds * 1000)
          : "unknown";
      // The daemon's numbers are Claude's alone: label them so, whatever answers here.
      embed.addFields(
        {
          name: "Claude session",
          value:
            `${daemon.state ?? "unknown"} · ${sessionUptime}\n` +
            `Model: **${daemon.model ?? "Claude Code default"}**`,
          inline: true,
        },
        {
          name: "Claude context",
          value:
            `${formatContextUsage(daemon)}\n` +
            `Turns: ${daemon.turns?.current ?? "?"}/${daemon.turns?.threshold ?? "?"}`,
          inline: true,
        },
        {
          name: "Claude cycles",
          value:
            `${daemon.totalCycles ?? 0} · $${(daemon.costUsd ?? 0).toFixed(4)}\n` +
            (daemon.lastCycleReason ? `Last: ${daemon.lastCycleReason}` : "Last: —"),
          inline: true,
        },
      );
      // One session per location: which are running, and where.
      const sessions = daemon.sessions ?? [];
      embed.addFields({
        name: `Claude sessions (${sessions.length}/${daemon.maxSessions ?? "?"})`,
        value:
          sessions
            .map(
              (s) =>
                `${s.location === interaction.channelId ? "▶ " : ""}<#${s.location}> **${s.title}** · ` +
                `${s.turns} turns${s.contextTokens ? ` · ${Math.round(s.contextTokens / 1000)}k ctx` : ""}` +
                (s.busy ? " · busy" : "")
            )
            .join("\n")
            .slice(0, 1024) || "None running — the next message starts one.",
      });
    }

    embed.setFooter({
      text:
        `${daemon ? "Daemon mode" : "Foreground mode"} · ` +
        `Personas: ${personas.map((p) => p.active ? `[${p.key}]` : p.key).join(", ")}`,
    });

    await interaction.reply({
      embeds: [embed],
      flags: MessageFlags.Ephemeral,
    });
  },
});

// /persona list|switch|new — personas in one place
registerCommand("persona", {
  where: BOT_PLACES,
  data: new SlashCommandBuilder()
    .setName("persona")
    .setDescription("List, switch, or create personas")
    .addSubcommand((s) => s.setName("list").setDescription("List personas"))
    .addSubcommand((s) =>
      s
        .setName("switch")
        .setDescription("Switch persona (owner only, restarts)")
        .addStringOption((o) =>
          o.setName("key").setDescription("Persona key").setRequired(true).setAutocomplete(true)
        )
    )
    .addSubcommand((s) => s.setName("new").setDescription("Create a persona (form, owner only)"))
    .toJSON(),
  autocomplete: async (interaction, ctx) => {
    const typed = interaction.options.getFocused().toLowerCase();
    await interaction.respond(
      ctx.config
        .listPersonas()
        .filter((p) => p.key.toLowerCase().includes(typed) || p.persona.name.toLowerCase().includes(typed))
        .slice(0, AUTOCOMPLETE_LIMIT)
        .map((p) => ({ name: `${p.persona.name} (${p.key})`.slice(0, 100), value: p.key })),
    );
  },
  handler: async (interaction, ctx) => {
    const sub = interaction.options.getSubcommand();

    if (sub === "new") {
      if (await requireOwner(interaction, ctx)) return;
      await interaction.showModal(buildPersonaModal());
      return;
    }

    if (sub === "switch") {
      if (await requireOwner(interaction, ctx)) return;
      const switchTo = interaction.options.getString("key", true);
      const persona = ctx.config.switchPersona(switchTo);
      if (!persona) {
        const available = ctx.config
          .listPersonas()
          .map((p) => `\`${p.key}\``)
          .join(", ");
        await interaction.reply({
          content: `Persona "${switchTo}" not found. Available: ${available}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (ctx.mcp instanceof McpProxy) {
        ctx.mcp.requestRestart(`persona switch: ${switchTo}`, interaction.channelId);
      }
      await interaction.reply({
        content: `Switched to **${persona.name}**. Restarting...`,
      });
      return;
    }

    const personas = ctx.config.listPersonas();
    const lines = personas.map(
      (p) => `${p.active ? "→ " : "  "}\`${p.key}\` — **${p.persona.name}**`
    );
    await interaction.reply({
      content: `**Personas:**\n${lines.join("\n")}`,
      flags: MessageFlags.Ephemeral,
    });
  },
});

// /config — view and change runtime settings (owner only)
registerCommand("config", {
  where: BOT_PLACES,
  data: new SlashCommandBuilder()
    .setName("config")
    .setDescription("View or change settings (owner only)")
    .addStringOption((o) =>
      o
        .setName("setting")
        .setDescription("Setting to change (omit to list all)")
        .addChoices(
          ...SETTINGS.map((setting) => ({ name: setting.key, value: setting.key })),
        )
    )
    .addStringOption((o) =>
      o
        .setName("value")
        .setDescription("New value — or `default` to restore the built-in one")
        .setAutocomplete(true)
    )
    .toJSON(),
  // Suggests values for whichever setting is currently selected. Not owner-
  // gated: autocomplete only reveals the same static hints as the command
  // description, and a non-owner is refused at submit time anyway.
  autocomplete: async (interaction) => {
    const key = interaction.options.getString("setting");
    const setting = key ? findSetting(key) : undefined;
    if (!setting) {
      await interaction.respond([]);
      return;
    }
    const typed = interaction.options.getFocused();
    await interaction.respond(
      setting.suggest ? setting.suggest(typed) : suggestValues(setting, typed).map((value) => ({ name: value, value })),
    );
  },
  handler: async (interaction, ctx) => {
    if (await requireOwner(interaction, ctx)) return;

    const key = interaction.options.getString("setting");
    const value = interaction.options.getString("value");

    if (!key) {
      const lines = SETTINGS.map(
        (setting) =>
          `\`${setting.key}\` — **${setting.read(ctx.config)}**\n` +
          `⤷ ${setting.description}`
      );
      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("Settings")
        .setDescription(lines.join("\n\n"))
        .setFooter({ text: "/config setting:<name> value:<new value>" });
      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      return;
    }

    const setting = findSetting(key);
    if (!setting) {
      await interaction.reply({
        content: `Unknown setting \`${key}\`. Run \`/config\` to see the list.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (value === null) {
      await interaction.reply({
        content:
          `\`${setting.key}\` is currently **${setting.read(ctx.config)}**.\n` +
          `${setting.description}. Set it with \`value:\` — e.g. \`${setting.example}\`.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const previous = setting.read(ctx.config);
    const result = setting.write(ctx.config, value);
    if (!result.ok) {
      await interaction.reply({
        content: `Couldn't set \`${setting.key}\`: ${result.error}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const embed = new EmbedBuilder()
      .setColor(0x57f287)
      .setTitle(`Updated ${setting.key}`)
      .setDescription(`**${previous}** → **${result.value}**`)
      .setFooter({
        text:
          setting.scope === "immediately"
            ? "In effect now."
            : `Takes effect on ${setting.scope}.`,
      });
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
});

// /model — shortcut for the setting people change most (owner only)
//
// Everything here routes through the `model` Setting rather than touching
// config directly, so /config and /model cannot disagree about validation,
// bounds, or what "default" means.
// /model — this chat's model, or the default for every chat (owner only).
//
// In daemon mode each thread / channel / DM is its own Claude session, so a
// model can be set per chat (stored on the chat record; the daemon reopens
// that session on it at the next message). `everywhere:true`, foreground mode
// and channels answered by another brain change the default instead.
registerCommand("model", {
  data: {
    ...new SlashCommandBuilder()
    .setName("model")
    .setDescription("View or change the model for this chat, or every chat (owner only)")
    .addStringOption((o) =>
      o
        .setName("model")
        .setDescription("Model alias or id — or `default`")
        .setAutocomplete(true)
    )
    .addBooleanOption((o) =>
      o.setName("everywhere").setDescription("Change the default for every chat instead of this one")
    )
    .toJSON(),
  },
  // `/model auto` releases a chat another brain holds: needed wherever such a chat can be (group DMs too).
  where: EVERYWHERE,
  autocomplete: async (interaction, ctx) => {
    const here = brainAt(interaction, ctx);
    const brain = getBrain(here);
    if (brain) {
      const q = interaction.options.getFocused().toLowerCase();
      const models = (brain.models?.() ?? []).filter((m) => m.id.toLowerCase().includes(q)).slice(0, AUTOCOMPLETE_LIMIT);
      await interaction.respond(
        models.map((m) => ({ name: `${m.id}${m.description ? ` — ${m.description}` : ""}`.slice(0, 100), value: m.id.slice(0, 100) }))
      );
      return;
    }
    const setting = findSetting(MODEL_SETTING_KEY)!;
    await interaction.respond(
      suggestValues(setting, interaction.options.getFocused()).map((value) => ({
        name: value,
        value,
      })),
    );
  },
  handler: async (interaction, ctx) => {
    if (await requireOwner(interaction, ctx)) return;

    const setting = findSetting(MODEL_SETTING_KEY)!;
    const requested = interaction.options.getString("model");
    const fallback = setting.read(ctx.config);
    const reply = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

    // Another brain here: its own models, per chat (`everywhere` is Claude's default).
    const here = brainAt(interaction, ctx);
    if (here !== CLAUDE_BRAIN && !interaction.options.getBoolean("everywhere")) {
      await reply(brainModelReply(ctx, interaction.channelId, here, requested));
      return;
    }

    // A Claude chat with its own session here?
    const perChat =
      !interaction.options.getBoolean("everywhere") &&
      brainAt(interaction, ctx) === CLAUDE_BRAIN &&
      (await isDaemonMode(ctx.DATA_DIR));

    if (requested === null) {
      const chat = perChat ? ctx.chats.bound(interaction.channelId, CLAUDE_BRAIN) : null;
      await reply(
        (chat?.model ? `This chat runs on **${chat.model}** (default: ${fallback}).` : `Choomfie runs on **${fallback}**.`) +
          (perChat
            ? "\n`/model <name>` changes it for this chat; add `everywhere:true` for the default."
            : "\nApplies to every mode. Takes effect the next time Choomfie starts.")
      );
      return;
    }

    if (perChat) {
      const parsed = parseModel(requested);
      if ("error" in parsed) {
        await reply(`Couldn't set the model: ${parsed.error}`);
        return;
      }
      // An untitled chat if nobody has spoken here yet; the first message names it.
      const chat = ctx.chats.current(interaction.channelId, CLAUDE_BRAIN);
      ctx.chats.setModel(chat.id, parsed.value ?? null);
      await reply(
        parsed.value
          ? `This chat now runs on **${parsed.value}** — from your next message, with its history kept.`
          : `This chat is back on the default (**${fallback}**) from your next message.`
      );
      return;
    }

    const result = setting.write(ctx.config, requested);
    if (!result.ok) {
      await reply(`Couldn't set the model: ${result.error}`);
      return;
    }
    const embed = new EmbedBuilder()
      .setColor(0x57f287)
      .setTitle("Default model updated")
      .setDescription(`**${fallback}** → **${result.value}**`)
      .setFooter({ text: `Chats with their own model keep it. Takes effect on ${setting.scope}.` });
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
});

// /plugins — list, enable, disable plugins (owner only)
registerCommand("plugins", {
  where: BOT_PLACES,
  data: new SlashCommandBuilder()
    .setName("plugins")
    .setDescription("Manage plugins (owner only)")
    .addSubcommand((s) => s.setName("list").setDescription("Every plugin and whether it's on"))
    .addSubcommand((s) =>
      s
        .setName("enable")
        .setDescription("Turn a plugin on (restarts the worker)")
        .addStringOption((o) => o.setName("name").setDescription("Plugin").setRequired(true).setAutocomplete(true))
    )
    .addSubcommand((s) =>
      s
        .setName("disable")
        .setDescription("Turn a plugin off (restarts the worker)")
        .addStringOption((o) => o.setName("name").setDescription("Plugin").setRequired(true).setAutocomplete(true))
    )
    .toJSON(),
  // enable suggests what's off, disable what's on.
  autocomplete: async (interaction, ctx) => {
    const typed = interaction.options.getFocused().toLowerCase();
    const enabled = ctx.config.getEnabledPlugins();
    const enabling = interaction.options.getSubcommand() === "enable";
    await interaction.respond(
      discoverPlugins()
        .filter((p) => enabled.includes(p) !== enabling && p.includes(typed))
        .slice(0, AUTOCOMPLETE_LIMIT)
        .map((p) => ({ name: p, value: p }))
    );
  },
  handler: async (interaction, ctx) => {
    if (await requireOwner(interaction, ctx)) return;

    const sub = interaction.options.getSubcommand();
    const action = sub === "list" ? null : sub;
    const name = action ? interaction.options.getString("name", true) : null;

    const available = discoverPlugins();
    const enabled = ctx.config.getEnabledPlugins();

    if (!action) {
      // List plugins with status
      const lines = available.map((p) => {
        const inConfig = enabled.includes(p);
        const loadedPlugin = ctx.plugins.find((pl) => pl.name === p);
        const toolCount = loadedPlugin?.tools?.length;
        const tools = toolCount ? ` · ${toolCount} tools` : "";

        let status: string;
        if (loadedPlugin && inConfig) {
          status = `🟢 active${tools}`;
        } else if (inConfig && !loadedPlugin) {
          status = "🔴 enabled but failed to load";
        } else if (!inConfig && loadedPlugin) {
          status = "🟠 disabled (pending restart)";
        } else {
          status = "⚪ disabled";
        }
        return `${inConfig ? "→ " : "  "}\`${p}\` — ${status}`;
      });

      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("Plugins")
        .setDescription(lines.join("\n") || "No plugins found.")
        .setFooter({ text: "/plugins enable or /plugins disable to change" });

      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      return;
    }

    if (!name) {
      await interaction.reply({
        content: `Specify a plugin name: ${available.map((p) => `\`${p}\``).join(", ")}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!available.includes(name)) {
      await interaction.reply({
        content: `Plugin "${name}" not found. Available: ${available.map((p) => `\`${p}\``).join(", ")}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (action === "enable") {
      if (enabled.includes(name)) {
        await interaction.reply({
          content: `\`${name}\` is already enabled.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      ctx.config.setEnabledPlugins([...enabled, name]);
      if (ctx.mcp instanceof McpProxy) {
        ctx.mcp.requestRestart(`plugin enable: ${name}`, interaction.channelId);
      }
      const embed = new EmbedBuilder()
        .setColor(0x57f287)
        .setTitle(`Plugin Enabled: ${name}`)
        .setDescription("Restarting to activate...")
        .setFooter({ text: `Enabled: ${[...enabled, name].join(", ")}` });
      await interaction.reply({ embeds: [embed] });
    } else {
      if (!enabled.includes(name)) {
        await interaction.reply({
          content: `\`${name}\` is already disabled.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const remaining = enabled.filter((p) => p !== name);
      ctx.config.setEnabledPlugins(remaining);
      if (ctx.mcp instanceof McpProxy) {
        ctx.mcp.requestRestart(`plugin disable: ${name}`, interaction.channelId);
      }
      const embed = new EmbedBuilder()
        .setColor(0xed4245)
        .setTitle(`Plugin Disabled: ${name}`)
        .setDescription("Restarting to deactivate...")
        .setFooter({ text: remaining.length ? `Enabled: ${remaining.join(", ")}` : "No plugins enabled" });
      await interaction.reply({ embeds: [embed] });
    }
  },
});

// /voice setup — interactive provider wizard (owner only)
registerCommand("voice", {
  where: BOT_PLACES,
  data: new SlashCommandBuilder()
    .setName("voice")
    .setDescription("Voice plugin setup and status (owner only)")
    .toJSON(),
  handler: async (interaction, ctx) => {
    if (await requireOwner(interaction, ctx)) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    // Dynamically import to avoid loading voice code when plugin isn't enabled
    const { detectAllProviders } = await import(
      "../../../plugins/voice/providers/index.ts"
    );

    let reports;
    try {
      reports = await detectAllProviders();
    } catch (e: any) {
      await interaction.editReply({
        content: `Provider detection failed: ${e.message}. Check that ffmpeg and python3 are installed.`,
      });
      return;
    }
    const voiceConfig = ctx.config.getVoiceConfig();

    const sttReports = reports.filter((r) => r.kind === "stt");
    const ttsReports = reports.filter((r) => r.kind === "tts");

    const formatReport = (items: typeof reports) =>
      items
        .map((r) => {
          const icon = r.status.available ? "✅" : "❌";
          const active =
            voiceConfig.stt === r.name || voiceConfig.tts === r.name
              ? " ← active"
              : "";
          const install = r.status.install ? ` · \`${r.status.install}\`` : "";
          return `${icon} **${r.name}** — ${r.status.reason}${install}${active}`;
        })
        .join("\n");

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("Voice Setup")
      .setDescription(
        `Current: STT=\`${voiceConfig.stt}\` TTS=\`${voiceConfig.tts}\`\nPick providers below.`
      )
      .addFields(
        { name: "STT Providers", value: formatReport(sttReports) },
        { name: "TTS Providers", value: formatReport(ttsReports) }
      )
      .setFooter({ text: "Select a provider or use Auto to let the bot choose" });

    // STT buttons
    const sttRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("voice-setup:stt:auto")
        .setLabel("Auto")
        .setStyle(voiceConfig.stt === "auto" ? ButtonStyle.Success : ButtonStyle.Secondary),
      ...sttReports.map((r) =>
        new ButtonBuilder()
          .setCustomId(`voice-setup:stt:${r.name}`)
          .setLabel(r.name)
          .setStyle(
            voiceConfig.stt === r.name ? ButtonStyle.Success : ButtonStyle.Primary
          )
          .setDisabled(!r.status.available)
      )
    );

    // TTS buttons
    const ttsRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("voice-setup:tts:auto")
        .setLabel("Auto")
        .setStyle(voiceConfig.tts === "auto" ? ButtonStyle.Success : ButtonStyle.Secondary),
      ...ttsReports.map((r) =>
        new ButtonBuilder()
          .setCustomId(`voice-setup:tts:${r.name}`)
          .setLabel(r.name)
          .setStyle(
            voiceConfig.tts === r.name ? ButtonStyle.Success : ButtonStyle.Primary
          )
          .setDisabled(!r.status.available)
      )
    );

    await interaction.editReply({
      embeds: [embed],
      components: [sttRow, ttsRow],
    });
  },
});

// --- Voice setup button handler ---
registerButtonHandler("voice-setup", async (interaction, parts, ctx) => {
  if (!isOwner(ctx, interaction.user.id)) {
    await interaction.reply({
      content: "Only the owner can change voice settings.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const [, kind, provider] = parts; // voice-setup:stt:whisper or voice-setup:tts:edge-tts
  if (kind !== "stt" && kind !== "tts") return;

  ctx.config.setVoiceConfig({ [kind]: provider });
  if (ctx.mcp instanceof McpProxy) {
    ctx.mcp.requestRestart(`voice config: ${kind}=${provider}`, interaction.channelId);
  }
  const voiceConfig = ctx.config.getVoiceConfig();

  const embed = new EmbedBuilder()
    .setColor(0x57f287)
    .setTitle("Voice Config Updated")
    .addFields(
      { name: "STT", value: `\`${voiceConfig.stt}\``, inline: true },
      { name: "TTS", value: `\`${voiceConfig.tts}\``, inline: true }
    )
    .setFooter({ text: "Restarting to apply..." });

  await interaction.update({
    embeds: [embed],
    components: [],
  });
});
