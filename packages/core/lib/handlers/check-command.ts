/**
 * `/check` — a second opinion without moving the thread (like Claude Code's
 * `/btw`). The thread stays on its brain; another brain reads what it said
 * and answers here, marked as a check, with a button to pass the answer back.
 *
 *   Waymond: (a plan)
 *   /check gemini-web does this fit? → Gemini web answers in the thread
 *   [Send to Waymond] → Waymond gets it as the owner's next message
 *
 * What the checker sees: the message being checked (the thread brain's last
 * answer, or the one right-clicked with "Check with…"), the plan's task list
 * when the thread has one, the few messages before it, and what you typed.
 * It runs under its own conversation key (`check:<thread>`), so it doesn't
 * wait for the thread's brain to finish, and a second /check in the same
 * thread continues the checker's conversation.
 *
 * Default checker: free. Start the text with a brain's id to pick another
 * (`/check gemini-web …`), or use the `brain` option.
 */

import {
  ActionRowBuilder,
  ApplicationCommandType,
  ButtonBuilder,
  ButtonStyle,
  ContextMenuCommandBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
} from "discord.js";
import { join } from "node:path";
import { BOT_PLACES, brainChoices, brainLabel, CLAUDE_BRAIN, getBrain, listBrainIds } from "@choomfie/shared";
import { isOwner } from "../access.ts";
import { chunkForDiscord, decideRoute, dispatchToBrain, latestBoardIn, NO_MENTIONS, parentChannelId, resolveBrainId, type SendableChannel } from "../brain-router.ts";
import { delegate } from "../delegate.ts";
import { forwardToClaude } from "../inbound.ts";
import { registerButtonHandler, registerCommand, registerMessageMenu, registerModalHandler } from "../register.ts";
import type { AppContext } from "../types.ts";

export const CHECK_MENU_NAME = "Check with…";
export const DEFAULT_CHECKER = "free";
/** Marks a check's answer, so the next /check doesn't take it for the thread brain's answer. */
export const CHECK_MARK = "-# 🔎 /check";
const CONTEXT_MESSAGES = 6;
const CHECKED_MAX = 6_000;
const CONTEXT_MAX = 600;
const WAIT_MS = 10 * 60_000;

/** `"gemini-web is this right?"` → that brain and the rest; otherwise the default and all of it. */
export function pickChecker(text: string, brainOption: string | null, known: string[] = listBrainIds()): { brain: string; ask: string } {
  const ask = text.trim();
  if (brainOption) return { brain: brainOption, ask };
  const [first, ...rest] = ask.split(/\s+/);
  const id = first?.toLowerCase().replace(/[:,]$/, "");
  if (id && id !== CLAUDE_BRAIN && known.includes(id)) return { brain: id, ask: rest.join(" ") };
  return { brain: DEFAULT_CHECKER, ask };
}

export interface ThreadMessage {
  id: string;
  author: string;
  bot: boolean;
  content: string;
}

const isAnswer = (m: ThreadMessage) => m.bot && !!m.content.trim() && !m.content.includes(CHECK_MARK);

/**
 * The thread brain's latest answer (not a check's), and the messages just
 * before it, oldest first. `messages` is newest first. A long answer arrives
 * as several messages in a row: they're joined back into one.
 */
export function pickChecked(messages: ThreadMessage[]): { checked?: ThreadMessage; before: ThreadMessage[] } {
  const i = messages.findIndex(isAnswer);
  if (i < 0) return { before: [] };
  let j = i;
  while (j + 1 < messages.length && isAnswer(messages[j + 1])) j++;
  const parts = messages.slice(i, j + 1).reverse();
  const checked = { ...parts[parts.length - 1], content: parts.map((m) => m.content).join("\n") };
  return { checked, before: messages.slice(j + 1, j + 1 + CONTEXT_MESSAGES).reverse() };
}

/** Status lines ("-# via Groq") are for people, not for the checker. */
const clean = (s: string) =>
  s
    .split("\n")
    .filter((l) => !l.startsWith("-# "))
    .join("\n")
    .trim();

export function checkPrompt(opts: { threadBrain: string; checked: string; before: ThreadMessage[]; tasks?: string[]; ask: string }): string {
  const parts = [
    `The owner is working with ${opts.threadBrain} in a Discord thread and wants a quick second opinion from you on its answer. You are not taking over the work: check it and reply briefly.`,
  ];
  if (opts.before.length) {
    parts.push("What came just before:", ...opts.before.map((m) => `${m.bot ? opts.threadBrain : m.author}: ${clip(clean(m.content), CONTEXT_MAX)}`));
  }
  parts.push(`${opts.threadBrain}'s answer being checked:`, "<<<", clip(clean(opts.checked), CHECKED_MAX), ">>>");
  if (opts.tasks?.length) parts.push("The plan's tasks:", ...opts.tasks.map((t, i) => `${i + 1}. ${t}`));
  parts.push(
    opts.ask
      ? `The owner asks: ${opts.ask}`
      : "Check it for mistakes, gaps, risks and anything that doesn't fit. Say plainly if it's fine. Be brief.",
  );
  return parts.join("\n");
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** What a Send button passes on: kept in memory (a restart expires the button). */
const pending = new Map<string, { text: string; checker: string; channelId: string; at: number }>();
const PENDING_TTL_MS = 24 * 3_600_000;

export function footer(checker: string, threadBrain: string, model?: string): string {
  return `${CHECK_MARK} · ${checker}${model ? ` (${model})` : ""} · this thread stays on ${threadBrain}`;
}

interface Target {
  channel: SendableChannel & { messages?: { fetch(o: { limit: number }): Promise<Map<string, RawMessage>> } };
  channelId: string;
  parentId: string | null;
}
interface RawMessage {
  id: string;
  author: { bot: boolean; username: string; globalName?: string | null };
  member?: { displayName?: string } | null;
  content: string;
}

async function recentMessages(target: Target): Promise<ThreadMessage[]> {
  const got = await target.channel.messages?.fetch({ limit: 30 }).catch(() => null);
  return [...(got?.values() ?? [])].map((m) => ({
    id: m.id,
    author: m.member?.displayName ?? m.author.globalName ?? m.author.username,
    bot: m.author.bot,
    content: m.content,
  }));
}

/** Run a check and post it. `checkedId`: a right-clicked message instead of the latest answer. */
async function runCheck(
  interaction: ChatInputCommandInteraction | ModalSubmitInteraction,
  ctx: AppContext,
  opts: { text: string; brainOption: string | null; model?: string; ephemeral: boolean; checked?: ThreadMessage },
): Promise<void> {
  const channel = interaction.channel as Target["channel"] | null;
  if (!channel) {
    await interaction.reply({ content: "Can't read this chat.", flags: MessageFlags.Ephemeral });
    return;
  }
  const target: Target = { channel, channelId: interaction.channelId!, parentId: parentChannelId(interaction.channel) };
  const { brain: checkerId, ask } = pickChecker(opts.text, opts.brainOption);
  const checker = getBrain(checkerId);
  if (!checker || checkerId === CLAUDE_BRAIN) {
    await interaction.reply({ content: `No brain "${checkerId}" to check with. Loaded: ${listBrainIds().filter((id) => id !== CLAUDE_BRAIN).join(", ")}`, flags: MessageFlags.Ephemeral });
    return;
  }
  const threadBrainId = resolveBrainId(target.channelId, target.parentId, (id) => ctx.config.getChannelBrain(id), ctx.config.getDefaultBrain());
  const threadBrain = brainLabel(threadBrainId);

  let checked = opts.checked;
  let before: ThreadMessage[] = [];
  if (!checked) {
    ({ checked, before } = pickChecked(await recentMessages(target)));
  } else {
    const all = await recentMessages(target);
    const i = all.findIndex((m) => m.id === checked!.id);
    before = i >= 0 ? all.slice(i + 1, i + 1 + CONTEXT_MESSAGES).reverse() : [];
  }
  if (!checked) {
    await interaction.reply({ content: "Nothing to check here yet — no answer from a brain in this chat.", flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferReply(opts.ephemeral ? { flags: MessageFlags.Ephemeral } : {});
  const board = latestBoardIn(target.channelId) ?? (target.parentId ? latestBoardIn(target.parentId) : undefined);
  const task = checkPrompt({ threadBrain, checked: checked.content, before, tasks: board?.board.tasks.map((t) => `[${t.mode}] ${t.title}`), ask });
  try {
    const r = await delegate(
      {
        to: checker.id,
        task,
        conversation: `check:${target.channelId}`,
        saveTo: join(ctx.DATA_DIR, "brain-files", checker.id, `check-${interaction.id}`),
        from: interaction.user.username,
        waitMs: WAIT_MS,
        ...(opts.model ? { model: opts.model } : {}),
        askedFrom: target.channelId,
      },
      ctx,
    );
    const text = `${r.text || `(${r.label} sent no text)`}${r.stillWorking ? `\n\n-# ${r.label} is still working; the rest lands in its own chat.` : ""}`;
    const key = interaction.id;
    pending.set(key, { text: r.text, checker: r.label, channelId: target.channelId, at: Date.now() });
    for (const [k, v] of pending) if (Date.now() - v.at > PENDING_TTL_MS) pending.delete(k);
    const canSend = threadBrainId !== checker.id && !opts.ephemeral && !!r.text;
    const row = canSend
      ? [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`check:send:${key}`).setLabel(`Send to ${threadBrain}`).setStyle(ButtonStyle.Primary))]
      : [];
    const chunks = chunkForDiscord(`${text}\n${footer(r.label, threadBrain, opts.model)}`);
    const files = r.files.slice(0, 10).map((attachment) => ({ attachment }));
    for (const [i, chunk] of chunks.entries()) {
      const last = i === chunks.length - 1;
      const body = { content: chunk, allowedMentions: NO_MENTIONS, ...(last ? { components: row, files } : {}) };
      if (i === 0) await interaction.editReply(body);
      else await interaction.followUp({ ...body, ...(opts.ephemeral ? { flags: MessageFlags.Ephemeral } : {}) });
    }
  } catch (e) {
    await interaction.editReply({ content: `${checker.label} couldn't check it: ${e instanceof Error ? e.message : String(e)}` });
  }
}

registerCommand("check", {
  where: BOT_PLACES,
  data: {
    ...new SlashCommandBuilder()
      .setName("check")
      .setDescription("A second opinion on this chat's last answer from another brain — the chat stays put")
      .addStringOption((o) =>
        o.setName("ask").setDescription("What to check (start with a brain id to pick one: gemini-web …; default free)").setRequired(false).setMaxLength(2000),
      )
      .addStringOption((o) => o.setName("brain").setDescription("Who checks (default: free)").setAutocomplete(true))
      .addStringOption((o) => o.setName("model").setDescription("That brain's model, for this check only").setAutocomplete(true))
      .addBooleanOption((o) => o.setName("private").setDescription("Only you see the answer"))
      .toJSON(),
  },
  autocomplete: async (interaction) => {
    const focused = interaction.options.getFocused(true);
    if (focused.name === "brain") {
      await interaction.respond(brainChoices(focused.value).filter((c) => c.value !== CLAUDE_BRAIN));
      return;
    }
    const brain = getBrain(interaction.options.getString("brain") ?? pickChecker(interaction.options.getString("ask") ?? "", null).brain);
    const q = focused.value.toLowerCase();
    const models = (brain?.models?.() ?? []).filter((m) => m.id.toLowerCase().includes(q)).slice(0, 25);
    await interaction.respond(models.map((m) => ({ name: `${m.id}${m.description ? ` — ${m.description}` : ""}`.slice(0, 100), value: m.id.slice(0, 100) })));
  },
  handler: async (interaction, ctx) => {
    if (!isOwner(ctx, interaction.user.id)) {
      await interaction.reply({ content: "This command is owner-only~", flags: MessageFlags.Ephemeral });
      return;
    }
    await runCheck(interaction, ctx, {
      text: interaction.options.getString("ask") ?? "",
      brainOption: interaction.options.getString("brain"),
      model: interaction.options.getString("model") ?? undefined,
      ephemeral: interaction.options.getBoolean("private") ?? false,
    });
  },
});

// --- Check with… (message menu): check a specific message ---

const menuTargets = new Map<string, { message: ThreadMessage; at: number }>();

registerMessageMenu(CHECK_MENU_NAME, {
  where: BOT_PLACES,
  data: new ContextMenuCommandBuilder().setName(CHECK_MENU_NAME).setType(ApplicationCommandType.Message).toJSON(),
  handler: async (interaction, ctx) => {
    if (!isOwner(ctx, interaction.user.id)) {
      await interaction.reply({ content: "This is owner-only~", flags: MessageFlags.Ephemeral });
      return;
    }
    const now = Date.now();
    for (const [k, v] of menuTargets) if (now - v.at > 15 * 60_000) menuTargets.delete(k);
    const m = interaction.targetMessage;
    menuTargets.set(interaction.id, { message: { id: m.id, author: m.author.username, bot: m.author.bot, content: m.content }, at: now });
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId(`check:menu:${interaction.id}`)
        .setTitle("Check with another brain")
        .addLabelComponents(
          new LabelBuilder()
            .setLabel("What to check (optional)")
            .setDescription("Start with a brain id to pick one (gemini-web, antigravity …); default free")
            .setTextInputComponent(new TextInputBuilder().setCustomId("ask").setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(2000)),
        ),
    );
  },
});

registerModalHandler("check", async (interaction, parts, ctx) => {
  if (parts[0] !== "menu") return;
  const target = menuTargets.get(parts[1]);
  menuTargets.delete(parts[1]);
  if (!target) {
    await interaction.reply({ content: "That expired — right-click the message again.", flags: MessageFlags.Ephemeral });
    return;
  }
  await runCheck(interaction, ctx, { text: interaction.fields.getTextInputValue("ask") ?? "", brainOption: null, ephemeral: false, checked: target.message });
});

// --- Send to <thread brain> ---

/** The check's answer as the owner's next message to the thread's brain. */
export function sendBackText(checker: string, text: string): string {
  return `Another agent (${checker}) checked your last answer. Its notes:\n\n${text}\n\nTake what's right into account and say what you'd change.`;
}

registerButtonHandler("check", async (interaction, parts, ctx) => {
  if (parts[0] !== "send") return;
  if (!isOwner(ctx, interaction.user.id)) {
    await interaction.reply({ content: "Only the owner can send this on.", flags: MessageFlags.Ephemeral });
    return;
  }
  const p = pending.get(parts[1]);
  if (!p) {
    await interaction.reply({ content: "That check expired (a restart, or a day old) — copy what you want into the chat instead.", flags: MessageFlags.Ephemeral });
    return;
  }
  pending.delete(parts[1]);
  const channel = interaction.channel as SendableChannel | null;
  const route = decideRoute({
    channelId: p.channelId,
    parentId: parentChannelId(interaction.channel),
    channelBrain: (id) => ctx.config.getChannelBrain(id),
    defaultBrain: ctx.config.getDefaultBrain(),
    isOwner: true,
    access: "owner",
  });
  const content = sendBackText(p.checker, p.text);
  const meta: Record<string, string> = {
    chat_id: p.channelId,
    message_id: interaction.id,
    user: interaction.user.username,
    user_id: interaction.user.id,
    ts: new Date().toISOString(),
    is_dm: interaction.guildId ? "false" : "true",
    role: "owner",
  };
  const label = route.kind === "brain" ? route.brain.label : brainLabel(CLAUDE_BRAIN);
  await interaction.update({
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId("check:sent").setLabel(`Sent to ${label}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
      ),
    ],
  });
  if (route.kind === "brain" && channel) {
    void dispatchToBrain(ctx, route.brain, channel, { chatKey: p.channelId, content, meta, filePaths: [] });
  } else if (route.kind === "claude") {
    await forwardToClaude(ctx, content, meta, `Check from ${p.checker}`);
  } else {
    await interaction.followUp({ content: `Couldn't reach this chat's brain (${route.kind}).`, flags: MessageFlags.Ephemeral });
  }
});
