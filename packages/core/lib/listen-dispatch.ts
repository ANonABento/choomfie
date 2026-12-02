/**
 * Always-on mode's turn: the channel's brain reads the recent conversation
 * (`listenPrompt`) and replies, reacts or stays quiet.
 *
 * - Claude gets it as a conversation-mode message, so nothing is auto-posted:
 *   it answers with `reply`, reacts with `react`, or ends with no text.
 * - Any other brain answers with text or a marker (`[react 😂]`, `[skip]`),
 *   read by `parseListenAnswer`.
 *
 * The turn runs as the last person who spoke: the owner's message gets the
 * owner's tools, anyone else's gets what a user gets.
 */

import { CLAUDE_BRAIN, getBrain } from "@choomfie/shared";
import { inConversation, NO_MENTIONS, parentChannelId, postBrainReply, resolveBrainId, type SendableChannel } from "./brain-router.ts";
import { forwardToClaude } from "./inbound.ts";
import { gifKey, gifMessage, searchGif } from "./gif.ts";
import { Listener, listenPrompt, parseListenAnswer, type HeardMessage } from "./listen.ts";
import type { AppContext } from "./types.ts";

let listener: Listener | null = null;

export function getListener(ctx: AppContext): Listener {
  listener ??= new Listener(
    (channelId, history, canReply) => runListenTurn(ctx, channelId, history, canReply),
    (channelId) => ctx.config.getListen(channelId),
  );
  return listener;
}

export function stopListener(): void {
  listener?.stop();
  listener = null;
}

function botName(ctx: AppContext): string {
  try {
    return ctx.config.getActivePersona().name || ctx.discord.user?.username || "the bot";
  } catch {
    return ctx.discord.user?.username ?? "the bot";
  }
}

export async function runListenTurn(ctx: AppContext, channelId: string, history: HeardMessage[], canReply: boolean): Promise<void> {
  const last = [...history].reverse().find((m) => !m.bot);
  if (!last) return;
  const channel = await ctx.discord.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased() || !("send" in channel)) return;

  const brainId = resolveBrainId(channelId, parentChannelId(channel), (id) => ctx.config.getChannelBrain(id), ctx.config.getDefaultBrain());
  const meta: Record<string, string> = {
    chat_id: channelId,
    message_id: last.id,
    user: last.author,
    user_id: last.authorId,
    ts: new Date(last.at).toISOString(),
    is_dm: "false",
    role: last.owner ? "owner" : "user",
    conversation_mode: "true",
    listen: "true",
  };

  if (brainId === CLAUDE_BRAIN) {
    const prompt = listenPrompt(history, { botName: botName(ctx), canReply, markers: false, gifs: !!gifKey() });
    await forwardToClaude(ctx, prompt, meta, "always-on");
    return;
  }

  const brain = getBrain(brainId);
  if (!brain) return;
  const prompt = listenPrompt(history, { botName: botName(ctx), canReply, markers: true, gifs: !!gifKey() });
  await inConversation(channelId, async () => {
    const reply = await brain.send({ chatKey: channelId, content: prompt, meta, filePaths: [] }, ctx);
    const answer = parseListenAnswer(reply.text);
    if (answer.kind === "skip" && !reply.files?.length) return;
    if (answer.kind === "react") {
      const msg = await (channel as SendableChannel & { messages: { fetch(id: string): Promise<{ react(e: string): Promise<unknown> }> } }).messages
        .fetch(last.id)
        .catch(() => null);
      await msg?.react(answer.emoji).catch(() => {});
      return;
    }
    if (!canReply) return;
    if (answer.kind === "gif") {
      const url = await searchGif(answer.query, { who: channelId }).catch((e: unknown) => {
        console.error(`[listen] GIF search failed: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      });
      if (url) await (channel as SendableChannel).send({ allowedMentions: NO_MENTIONS, content: gifMessage(url) }).catch(() => {});
      return;
    }
    const text = answer.kind === "reply" ? answer.text : "";
    await postBrainReply(channel as SendableChannel, brain.id, channelId, { ...reply, text }, undefined).catch(async () => {
      if (text) await (channel as SendableChannel).send({ allowedMentions: NO_MENTIONS, content: text.slice(0, 2000) }).catch(() => {});
    });
  });
}
