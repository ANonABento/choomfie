/**
 * Discord tools — reply (with embeds), react, edit, fetch, search, threads, pin/unpin, polls.
 */

import {
  ChannelType,
  EmbedBuilder,
  PollLayoutType,
  type TextChannel,
  type ThreadChannel,
} from "discord.js";
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import type { ToolDef } from "../types.ts";
import { text, err } from "../types.ts";
import { onReplySent } from "../typing.ts";
import { refreshChannel } from "../conversation.ts";
import { ASK_ONLY_REPLY, getAskRelay, isAskChatId } from "../ask-relay.ts";
import { chunkForDiscord } from "../brain-router.ts";
import { gifKey, gifMessage, searchGif } from "../gif.ts";

/**
 * Allowed prefixes for files attached via the reply tool.
 * Without this allowlist, prompt-injected Claude could attach arbitrary
 * local files (e.g. ~/.ssh/id_rsa) and exfiltrate them through Discord.
 */
function allowedAttachmentRoots(dataDir: string): string[] {
  return [
    resolve(dataDir, "inbox"),
    resolve(dataDir, "browser/screenshots"),
    resolve(dataDir, "socials"),
    resolve(tmpdir()),
  ];
}

export interface AttachmentValidation {
  ok: boolean;
  resolved: string;
  reason: string;
}

/**
 * Validate that filePath resolves to a file inside one of the allowed roots.
 * Uses realpath to defeat symlink escape.
 */
export function validateAttachmentPath(
  filePath: string,
  dataDir: string
): AttachmentValidation {
  if (typeof filePath !== "string" || !filePath.trim()) {
    return { ok: false, resolved: "", reason: "Attachment path must be a non-empty string." };
  }

  const absolute = resolve(filePath);

  let canonical: string;
  try {
    canonical = realpathSync(absolute);
  } catch (e) {
    return {
      ok: false,
      resolved: "",
      reason: `Attachment not accessible: ${(e as Error).message}`,
    };
  }

  const roots = allowedAttachmentRoots(dataDir);
  for (const root of roots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = realpathSync(root);
    } catch {
      // Root may not exist yet (e.g. inbox before first attachment); skip it.
      continue;
    }
    if (canonical === canonicalRoot || canonical.startsWith(canonicalRoot + sep)) {
      return { ok: true, resolved: canonical, reason: "" };
    }
  }

  return {
    ok: false,
    resolved: "",
    reason: `Attachment path is outside allowed roots (DATA_DIR/inbox, DATA_DIR/browser/screenshots, DATA_DIR/socials, tmpdir): ${filePath}`,
  };
}

/** Discord embed color constants */
const COLORS = {
  blue: 0x5865f2,
  green: 0x57f287,
  yellow: 0xfee75c,
  orange: 0xf0883e,
  red: 0xed4245,
  purple: 0x9b59b6,
  pink: 0xeb459e,
  grey: 0x95a5a6,
} as const;

interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

interface EmbedInput {
  title?: string;
  description?: string;
  color?: string | number;
  fields?: EmbedField[];
  footer?: string;
  thumbnail?: string;
  url?: string;
}

function buildEmbed(input: EmbedInput): EmbedBuilder {
  const embed = new EmbedBuilder();
  if (input.title) embed.setTitle(input.title);
  if (input.description) embed.setDescription(input.description);
  if (input.color) {
    const c = typeof input.color === "string"
      ? COLORS[input.color as keyof typeof COLORS] ?? parseInt(input.color.replace("#", ""), 16)
      : input.color;
    embed.setColor(c);
  }
  if (input.fields) {
    for (const f of input.fields) {
      embed.addFields({ name: f.name, value: f.value, inline: f.inline ?? false });
    }
  }
  if (input.footer) embed.setFooter({ text: input.footer });
  if (input.thumbnail) embed.setThumbnail(input.thumbnail);
  if (input.url) embed.setURL(input.url);
  return embed;
}

const tools: ToolDef[] = [
  {
    definition: {
      name: "reply",
      description:
        "Reply to a Discord message. Pass chat_id from the inbound message. Use embeds for structured content (status, lists, summaries); plain text for casual chat. Use keep_typing: true when you plan to do more work and send another message. Use edit_message for progress updates (no push notification).",
      inputSchema: {
        type: "object" as const,
        properties: {
          chat_id: { type: "string", description: "Discord channel ID" },
          text: {
            type: "string",
            description: "Message text (markdown OK; any length — over 2000 characters is split into several messages). Optional if embeds are provided.",
          },
          reply_to: {
            type: "string",
            description:
              "Message ID to thread under (omit for normal reply)",
          },
          files: {
            type: "array",
            items: { type: "string" },
            description: "Absolute file paths to attach",
          },
          keep_typing: {
            type: "boolean",
            description:
              "Keep the typing indicator active after sending (default false). Use when you plan to send follow-up messages after doing more work.",
          },
          embeds: {
            type: "array",
            description: "Rich embeds to include. Each embed has: title, description, color (name like 'blue'/'green'/'orange'/'red'/'purple' or hex '#5865f2' or int), fields (array of {name, value, inline?}), footer, thumbnail, url.",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                description: { type: "string" },
                color: { type: "string", description: "Color name (blue, green, yellow, orange, red, purple, pink, grey) or hex string" },
                fields: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      value: { type: "string" },
                      inline: { type: "boolean" },
                    },
                    required: ["name", "value"],
                  },
                },
                footer: { type: "string" },
                thumbnail: { type: "string" },
                url: { type: "string" },
              },
            },
          },
        },
        required: ["chat_id"],
      },
    },
    handler: async (args, ctx) => {
      const opts: Record<string, unknown> = {};

      // Text content (can be omitted if embeds are provided). Over Discord's
      // 2000 characters it goes out as several messages: the model used to get
      // an error and write the whole answer again.
      const content = args.text as string | undefined;
      const chunks = content ? chunkForDiscord(content) : [];
      const leading = chunks.slice(0, -1);
      if (chunks.length) opts.content = chunks[chunks.length - 1];

      if (!content && (!args.embeds || !Array.isArray(args.embeds) || (args.embeds as unknown[]).length === 0)) {
        return err("Must provide text or embeds (or both).");
      }

      // Rich embeds
      if (args.embeds && Array.isArray(args.embeds)) {
        opts.embeds = (args.embeds as EmbedInput[]).map(buildEmbed);
      }

      if (args.files && Array.isArray(args.files)) {
        const validated: { attachment: string }[] = [];
        for (const f of args.files as unknown[]) {
          if (typeof f !== "string") {
            return err(`Invalid file path entry: ${typeof f}`);
          }
          const v = validateAttachmentPath(f, ctx.DATA_DIR);
          if (!v.ok) return err(v.reason);
          validated.push({ attachment: v.resolved });
        }
        opts.files = validated;
      }

      // An /choomfie from a chat the bot isn't in: answer through the interaction.
      if (isAskChatId(args.chat_id)) {
        const relay = getAskRelay(args.chat_id as string);
        if (!relay) return err("This /choomfie can't be answered any more — Discord closes it after 15 minutes.");
        for (const part of leading) await relay.send({ content: part } as never);
        const sent = (await relay.send(opts as never)) as { id?: string } | undefined;
        ctx.messageStats.sent += leading.length + 1;
        return text(`sent (id: ${sent?.id ?? "?"})`);
      }

      const channel = await ctx.discord.channels.fetch(
        args.chat_id as string
      );
      if (!channel?.isTextBased())
        return err("Channel not found or not text-based");

      const textChannel = channel as TextChannel | ThreadChannel;

      if (args.reply_to) {
        try {
          const replyMsg = await textChannel.messages.fetch(
            args.reply_to as string
          );
          opts.reply = { messageReference: replyMsg };
        } catch {
          // Message not found, send as normal
        }
      }

      // The reference goes on the first message, files and embeds on the last.
      let reference = opts.reply;
      for (const part of leading) {
        await textChannel.send({ content: part, ...(reference ? { reply: reference } : {}) } as any);
        reference = undefined;
      }
      if (!reference) delete opts.reply;
      const sent = await textChannel.send(opts as any);
      ctx.messageStats.sent += leading.length + 1;

      // Refresh conversation timeout — bot replies count as activity
      refreshChannel(ctx.activeChannels, args.chat_id as string);

      // Transition typing to cooldown — unless keep_typing is set
      if (!args.keep_typing) {
        onReplySent(args.chat_id as string);
      }

      return text(`sent (id: ${sent.id})`);
    },
  },
  {
    definition: {
      name: "react",
      description: "Add an emoji reaction to a Discord message.",
      inputSchema: {
        type: "object" as const,
        properties: {
          chat_id: { type: "string" },
          message_id: { type: "string" },
          emoji: {
            type: "string",
            description: 'Emoji character or name (e.g. "\ud83d\udc4d")',
          },
        },
        required: ["chat_id", "message_id", "emoji"],
      },
    },
    handler: async (args, ctx) => {
      const channel = await ctx.discord.channels.fetch(
        args.chat_id as string
      );
      if (!channel?.isTextBased()) return err("Channel not found");
      const msg = await (channel as TextChannel).messages.fetch(
        args.message_id as string
      );
      await msg.react(args.emoji as string);
      return text("reacted");
    },
  },
  {
    definition: {
      name: "send_gif",
      description: "Post a GIF found by a short search (KLIPY). Needs KLIPY_API_KEY.",
      inputSchema: {
        type: "object" as const,
        properties: {
          chat_id: { type: "string" },
          query: { type: "string", description: "Two to four search words" },
        },
        required: ["chat_id", "query"],
      },
    },
    handler: async (args, ctx) => {
      if (!gifKey()) return err("GIFs are off: no KLIPY_API_KEY in the data dir's .env");
      const channel = await ctx.discord.channels.fetch(args.chat_id as string);
      if (!channel?.isTextBased() || !("send" in channel)) return err("Channel not found");
      const url = await searchGif(String(args.query ?? ""), { who: args.chat_id as string }).catch((e: unknown) => {
        throw new Error(`GIF search failed: ${e instanceof Error ? e.message : String(e)}`);
      });
      if (!url) return err(`No GIF found for "${args.query}"`);
      await (channel as TextChannel).send({ content: gifMessage(url), allowedMentions: { parse: [] } });
      onReplySent(args.chat_id as string);
      return text("sent");
    },
  },
  {
    definition: {
      name: "edit_message",
      description: "Edit a previously sent bot message.",
      inputSchema: {
        type: "object" as const,
        properties: {
          chat_id: { type: "string" },
          message_id: { type: "string" },
          text: { type: "string" },
        },
        required: ["chat_id", "message_id", "text"],
      },
    },
    handler: async (args, ctx) => {
      const channel = await ctx.discord.channels.fetch(
        args.chat_id as string
      );
      if (!channel?.isTextBased()) return err("Channel not found");
      const msg = await (channel as TextChannel).messages.fetch(
        args.message_id as string
      );
      await msg.edit(args.text as string);
      return text("edited");
    },
  },
  {
    definition: {
      name: "fetch_messages",
      description:
        "Fetch recent messages from a Discord channel with optional filters.",
      inputSchema: {
        type: "object" as const,
        properties: {
          chat_id: { type: "string" },
          limit: {
            type: "number",
            description: "Number of messages (default 20, max 100)",
          },
          before: {
            type: "string",
            description: "Fetch messages before this message ID",
          },
          after: {
            type: "string",
            description: "Fetch messages after this message ID",
          },
          user_id: {
            type: "string",
            description:
              "Filter to only show messages from this user ID",
          },
        },
        required: ["chat_id"],
      },
    },
    handler: async (args, ctx) => {
      const channel = await ctx.discord.channels.fetch(
        args.chat_id as string
      );
      if (!channel?.isTextBased()) return err("Channel not found");
      const limit = Math.min((args.limit as number) || 20, 100);
      const fetchOpts: Record<string, unknown> = { limit };
      if (args.before) fetchOpts.before = args.before as string;
      if (args.after) fetchOpts.after = args.after as string;

      let messages = await (channel as TextChannel).messages.fetch(
        fetchOpts
      );

      if (args.user_id) {
        messages = messages.filter(
          (m) => m.author.id === (args.user_id as string)
        );
      }

      const formatted = messages
        .reverse()
        .map(
          (m) =>
            `[${m.author.username} ${m.createdAt.toISOString()}] ${m.content}`
        )
        .join("\n");
      return text(formatted || "(no messages matching filters)");
    },
  },
  {
    definition: {
      name: "search_messages",
      description:
        "Search channel history for messages by user, keyword, or both. Paginates through up to 500 messages.",
      inputSchema: {
        type: "object" as const,
        properties: {
          chat_id: {
            type: "string",
            description: "Channel ID to search",
          },
          user_id: {
            type: "string",
            description: "Filter by Discord user ID",
          },
          keyword: {
            type: "string",
            description:
              "Search for messages containing this text (case-insensitive)",
          },
          max_results: {
            type: "number",
            description: "Max results to return (default 10, max 50)",
          },
          max_scan: {
            type: "number",
            description:
              "Max messages to scan (default 500, max 1000)",
          },
        },
        required: ["chat_id"],
      },
    },
    handler: async (args, ctx) => {
      const channel = await ctx.discord.channels.fetch(
        args.chat_id as string
      );
      if (!channel?.isTextBased()) return err("Channel not found");

      const maxResults = Math.min(
        (args.max_results as number) || 10,
        50
      );
      const maxScan = Math.min(
        (args.max_scan as number) || 500,
        1000
      );
      const userId = args.user_id as string | undefined;
      const keyword = (
        args.keyword as string | undefined
      )?.toLowerCase();

      const results: string[] = [];
      let lastId: string | undefined;
      let scanned = 0;

      while (results.length < maxResults && scanned < maxScan) {
        const fetchOpts: Record<string, unknown> = { limit: 100 };
        if (lastId) fetchOpts.before = lastId;

        const batch = await (channel as TextChannel).messages.fetch(
          fetchOpts
        );
        if (batch.size === 0) break;

        for (const [, msg] of batch) {
          scanned++;
          const matchesUser = !userId || msg.author.id === userId;
          const matchesKeyword =
            !keyword ||
            msg.content.toLowerCase().includes(keyword);

          if (matchesUser && matchesKeyword) {
            results.push(
              `[${msg.author.username} ${msg.createdAt.toISOString()}] ${msg.content}`
            );
            if (results.length >= maxResults) break;
          }
        }

        lastId = batch.last()?.id;
      }

      if (results.length === 0) {
        return text(
          `No messages found (scanned ${scanned} messages).`
        );
      }
      return text(
        `Found ${results.length} messages (scanned ${scanned}):\n${results.join("\n")}`
      );
    },
  },
  {
    definition: {
      name: "create_thread",
      description:
        "Create a Discord thread from a message. Use for long or complex conversations to keep channels clean.",
      inputSchema: {
        type: "object" as const,
        properties: {
          chat_id: {
            type: "string",
            description: "Channel ID",
          },
          message_id: {
            type: "string",
            description: "Message ID to start the thread from",
          },
          name: {
            type: "string",
            description: "Thread name (max 100 chars)",
          },
        },
        required: ["chat_id", "message_id", "name"],
      },
    },
    handler: async (args, ctx) => {
      const channel = await ctx.discord.channels.fetch(
        args.chat_id as string
      );
      if (
        !channel?.isTextBased() ||
        channel.type !== ChannelType.GuildText
      ) {
        return err("Channel not found or not a text channel");
      }
      const msg = await (channel as TextChannel).messages.fetch(
        args.message_id as string
      );
      const thread = await msg.startThread({
        name: (args.name as string).slice(0, 100),
      });
      return text(
        `Thread created: ${thread.name} (id: ${thread.id})`
      );
    },
  },
  {
    definition: {
      name: "pin_message",
      description: "Pin a message in a Discord channel.",
      inputSchema: {
        type: "object" as const,
        properties: {
          chat_id: { type: "string" },
          message_id: { type: "string" },
        },
        required: ["chat_id", "message_id"],
      },
    },
    handler: async (args, ctx) => {
      const channel = await ctx.discord.channels.fetch(
        args.chat_id as string
      );
      if (!channel?.isTextBased()) return err("Channel not found");
      const msg = await (channel as TextChannel).messages.fetch(
        args.message_id as string
      );
      await msg.pin();
      return text("pinned");
    },
  },
  {
    definition: {
      name: "unpin_message",
      description: "Unpin a message in a Discord channel.",
      inputSchema: {
        type: "object" as const,
        properties: {
          chat_id: { type: "string" },
          message_id: { type: "string" },
        },
        required: ["chat_id", "message_id"],
      },
    },
    handler: async (args, ctx) => {
      const channel = await ctx.discord.channels.fetch(
        args.chat_id as string
      );
      if (!channel?.isTextBased()) return err("Channel not found");
      const msg = await (channel as TextChannel).messages.fetch(
        args.message_id as string
      );
      await msg.unpin();
      return text("unpinned");
    },
  },
  {
    definition: {
      name: "create_poll",
      description:
        "Create a Discord native poll. Use when the user asks for opinions, votes, or decisions.",
      inputSchema: {
        type: "object" as const,
        properties: {
          chat_id: {
            type: "string",
            description: "Channel ID to post poll in",
          },
          question: {
            type: "string",
            description: "The poll question (max 300 chars)",
          },
          options: {
            type: "array",
            items: { type: "string" },
            description: "Poll options (2-10 choices, each max 55 chars)",
          },
          duration_hours: {
            type: "number",
            description: "How long the poll runs in hours (1-168, default 24)",
          },
          multi_select: {
            type: "boolean",
            description: "Allow selecting multiple options (default false)",
          },
        },
        required: ["chat_id", "question", "options"],
      },
    },
    handler: async (args, ctx) => {
      const channel = await ctx.discord.channels.fetch(
        args.chat_id as string
      );
      if (!channel?.isTextBased())
        return err("Channel not found or not text-based");

      const options = args.options as string[];
      if (options.length < 2 || options.length > 10) {
        return err("Polls need 2-10 options.");
      }

      const duration = Math.min(Math.max((args.duration_hours as number) || 24, 1), 168);

      const sent = await (channel as TextChannel).send({
        poll: {
          question: { text: (args.question as string).slice(0, 300) },
          answers: options.map((o) => ({
            text: o.slice(0, 55),
          })),
          duration,
          allowMultiselect: (args.multi_select as boolean) ?? false,
          layoutType: PollLayoutType.Default,
        },
      });

      ctx.messageStats.sent++;
      onReplySent(args.chat_id as string);
      return text(`Poll created (id: ${sent.id}): "${args.question}" with ${options.length} options, ${duration}h duration`);
    },
  },
];

/**
 * Every tool but `reply` addresses a real channel. Given an `ask:` chat id —
 * a chat the bot isn't in — say so plainly instead of a fetch error.
 */
export const discordTools: ToolDef[] = tools.map((t) =>
  t.definition.name === "reply"
    ? t
    : {
        ...t,
        handler: async (args, ctx, caller) =>
          isAskChatId(args?.chat_id) ? err(ASK_ONLY_REPLY) : t.handler(args, ctx, caller),
      }
);
