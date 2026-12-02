/**
 * `/listen` — always-on mode for this channel (owner only).
 *
 *   /listen on [chattiness]   follow this channel without an @mention
 *   /listen off               back to @mentions and replies only
 *   /listen status            on or off, chattiness, this hour's looks and replies, shushed
 *
 * The timing and brakes live in lib/listen.ts; the brain that looks is the
 * channel's own (`/brain`).
 */

import { MessageFlags, SlashCommandBuilder } from "discord.js";
import { brainLabel } from "@choomfie/shared";
import { parentChannelId, resolveBrainId } from "../brain-router.ts";
import { getListener } from "../listen-dispatch.ts";
import { LEVEL_CAPS, type ListenLevel } from "../listen.ts";
import { registerCommand } from "../register.ts";
import type { AppContext } from "../types.ts";
import { requireOwner } from "./shared.ts";

const CHATTINESS = [
  { name: "quiet — rarely joins in (2 replies an hour)", value: "quiet" },
  { name: "normal — 5 replies an hour (default)", value: "normal" },
  { name: "chatty — 15 replies an hour", value: "chatty" },
] as const;

/** What `/listen status` says about a channel. */
export function listenStatusText(ctx: AppContext, channelId: string, parentId: string | null): string {
  const level = ctx.config.getListen(channelId);
  if (!level) return "Always-on is **off** here: I answer @mentions and replies only. `/listen on` to follow the chat.";
  const brain = brainLabel(resolveBrainId(channelId, parentId, (id) => ctx.config.getChannelBrain(id), ctx.config.getDefaultBrain()));
  const caps = LEVEL_CAPS[level];
  const listener = getListener(ctx);
  const spent = listener.spent(channelId);
  const paused = listener.pausedUntil(channelId);
  return [
    `👂 Always-on is **on** here (**${level}**): ${brain} follows the chat and replies, reacts or stays quiet.`,
    `This hour: ${spent.turns}/${caps.turnsPerHour} looks, ${spent.replies}/${caps.repliesPerHour} replies.`,
    paused
      ? `Shushed until <t:${Math.floor(paused / 1000)}:t>. \`/listen on\` wakes it.`
      : 'Say "shush" to pause it for an hour · `/listen off` to stop.',
  ].join("\n");
}

registerCommand("listen", {
  data: new SlashCommandBuilder()
    .setName("listen")
    .setDescription("Always-on: follow this channel without an @mention (owner only)")
    .addSubcommand((s) =>
      s
        .setName("on")
        .setDescription("Follow this channel: reply, react or stay quiet as the chat goes")
        .addStringOption((o) => o.setName("chattiness").setDescription("How often it joins in (default normal)").addChoices(...CHATTINESS)),
    )
    .addSubcommand((s) => s.setName("off").setDescription("Back to @mentions and replies only"))
    .addSubcommand((s) => s.setName("status").setDescription("Is it on here, and what has it spent this hour"))
    .toJSON(),
  handler: async (interaction, ctx) => {
    if (await requireOwner(interaction, ctx)) return;
    const reply = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    const channelId = interaction.channelId;
    const parentId = parentChannelId(interaction.channel);
    const sub = interaction.options.getSubcommand();

    if (sub === "status") return void (await reply(listenStatusText(ctx, channelId, parentId)));
    if (!interaction.guildId || interaction.channel?.isDMBased()) {
      return void (await reply("Always-on is for server channels and threads — in a DM every message is answered already."));
    }
    if (sub === "off") {
      ctx.config.setListen(channelId, null);
      getListener(ctx).drop(channelId);
      return void (await reply("Always-on is off here: I answer @mentions and replies only."));
    }
    const level = (interaction.options.getString("chattiness") ?? ctx.config.getListen(channelId) ?? "normal") as ListenLevel;
    ctx.config.setListen(channelId, level);
    getListener(ctx).resume(channelId);
    await reply(listenStatusText(ctx, channelId, parentId));
  },
});
