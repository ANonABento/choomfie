/**
 * `/usage` — plan limits and what this session has spent.
 *
 * Mirrors Claude Code's `/usage`, which reports plan rate-limit windows. The
 * numbers come from the SDK's `rate_limit_event`, normalised by the daemon into
 * `meta/daemon-state.json` — the same data the CLI shows, not an estimate.
 *
 * Claude's numbers are daemon mode only, for the same reason `/compact` is:
 * in foreground mode the session belongs to the `claude` CLI, and nothing in
 * Discord observes it. The API brains (free, groq, …) report their own use
 * today in either mode.
 */

import {
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";
import { EVERYWHERE, CLAUDE_BRAIN, getBrain, listBrainIds, type Brain } from "@choomfie/shared";
import { registerCommand } from "../register.ts";
import {
  isDaemonMode,
  isRateLimitStale,
  peakUtilization,
  readDaemonStatus,
  viewRateLimitWindows,
  type DaemonSnapshot,
  type ModelUsageSnapshot,
  type RateLimitSnapshot,
  type RateLimitWindowView,
} from "../daemon-status.ts";
import type { AppContext } from "../types.ts";
import { parentChannelId, resolveBrainId } from "../brain-router.ts";
import { collectUsage, fitFields, groupField, type CollectedUsage } from "./usage-brains.ts";

/** Order the windows people actually care about first; anything new lands after. */
const WINDOW_ORDER = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"];

const WINDOW_LABELS: Record<string, string> = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  seven_day_opus: "Weekly (Opus)",
  seven_day_sonnet: "Weekly (Sonnet)",
};

const BAR_WIDTH = 12;

/** Utilization as a bar. Never renders empty at >0%, so "barely used" still shows. */
function bar(utilization: number): string {
  const clamped = Math.max(0, Math.min(1, utilization));
  const filled = clamped === 0 ? 0 : Math.max(1, Math.round(clamped * BAR_WIDTH));
  return "█".repeat(filled) + "░".repeat(BAR_WIDTH - filled);
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

function windowLabel(name: string): string {
  return WINDOW_LABELS[name] ?? name.replace(/_/g, " ");
}

function orderedWindows(
  rateLimit: RateLimitSnapshot,
  now: number = Date.now(),
): RateLimitWindowView[] {
  return viewRateLimitWindows(rateLimit, WINDOW_ORDER, now);
}

/**
 * Green under 60%, amber under 85%, red above — matched to the status text.
 *
 * Expired windows are excluded via `peakUtilization`: colouring the embed red
 * over a percentage from a window that has already rolled over is the same lie
 * the bars used to tell.
 */
function colorFor(
  rateLimit: RateLimitSnapshot | null | undefined,
  now: number = Date.now(),
): number {
  if (!rateLimit) return 0x5865f2;
  if (rateLimit.status === "rejected" && !isRateLimitStale(rateLimit, now)) {
    return 0xed4245;
  }
  const peak = peakUtilization(orderedWindows(rateLimit, now));
  if (peak === null) return 0x5865f2;
  if (peak >= 0.85) return 0xed4245;
  if (peak >= 0.6) return 0xfee75c;
  return 0x57f287;
}

function formatModelUsage(modelUsage: Record<string, ModelUsageSnapshot>): string {
  const entries = Object.entries(modelUsage).filter(
    ([, u]) => (u.inputTokens ?? 0) > 0 || (u.outputTokens ?? 0) > 0,
  );
  if (entries.length === 0) return "Nothing yet this session.";

  return entries
    .sort((a, b) => (b[1].costUSD ?? 0) - (a[1].costUSD ?? 0))
    .map(([model, u]) => {
      // Cache reads are most of the input on a long session and are billed
      // differently, so they are called out rather than folded into "in".
      const cached = u.cacheReadInputTokens ?? 0;
      const cachedText = cached > 0 ? ` · ${cached.toLocaleString()} cached` : "";
      return (
        `**${model.replace(/-\d{8}$/, "")}**\n` +
        `${(u.inputTokens ?? 0).toLocaleString()} in · ` +
        `${(u.outputTokens ?? 0).toLocaleString()} out${cachedText} · ` +
        `$${(u.costUSD ?? 0).toFixed(4)}`
      );
    })
    .join("\n");
}

function buildEmbed(daemon: DaemonSnapshot, now: number = Date.now(), here = false): EmbedBuilder {
  const rateLimit = daemon.rateLimit ?? null;
  const embed = new EmbedBuilder()
    .setColor(colorFor(rateLimit, now))
    .setTitle(`Claude${here ? " · here" : ""}`);

  if (rateLimit && Object.keys(rateLimit.windows ?? {}).length > 0) {
    const windows = orderedWindows(rateLimit, now);
    const stale = isRateLimitStale(rateLimit, now);
    const lines = windows.map((w) => {
      // resetsAt is unix *seconds* from the SDK — Discord's <t:> wants the same,
      // so it passes through unscaled.
      const stamp = w.resetsAt ? `<t:${Math.floor(w.resetsAt)}:R>` : null;
      if (w.expired) {
        // The percentage belongs to a window that has already rolled over.
        // Rendering it as a live figure is how this showed "97% · resets 7
        // hours ago" — a full bar for a limit that had reset overnight.
        return (
          `${windowLabel(w.name)} — **reset**${stamp ? ` ${stamp}` : ""}\n` +
          `\`${bar(0)}\` -# was ${(w.utilization * 100).toFixed(0)}% before it rolled over`
        );
      }
      return (
        `${windowLabel(w.name)} — **${(w.utilization * 100).toFixed(0)}%**` +
        `${stamp ? ` · resets ${stamp}` : ""}\n` +
        `\`${bar(w.utilization)}\``
      );
    });
    // Some CLI builds send every window (`unifiedWindows`), others only the
    // binding one. Showing a single bar without saying so would read as "this
    // is your whole usage picture", which it isn't.
    const partial =
      Object.keys(rateLimit.windows ?? {}).length === 1 && rateLimit.tightest;
    const notes: string[] = [];
    if (partial) {
      notes.push(
        "-# Only the limit you're closest to was reported. Others aren't visible from here.",
      );
    }
    if (stale) {
      // The daemon learns its utilization from a per-turn event, so an idle
      // session's numbers simply stop moving. Saying when they were last true
      // matters more than the numbers themselves.
      notes.push(
        `-# Last updated <t:${Math.floor(rateLimit.updatedAt! / 1000)}:R> — ` +
          "the daemon only hears about limits when it takes a turn, so an idle " +
          "session's figures go stale. Send a message to refresh.",
      );
    }
    embed.addFields({
      name: partial ? "Plan limits (binding window only)" : "Plan limits",
      value: [lines.join("\n"), ...notes].join("\n"),
      inline: false,
    });

    // A status is only worth announcing while the snapshot it came from still
    // describes the present — "rate limited right now" from an 11-hour-old
    // event is exactly the claim that sent people looking at this command.
    if (!stale && rateLimit.status === "rejected") {
      embed.setDescription("**Rate limited right now** — requests are being refused until the window resets.");
    } else if (!stale && rateLimit.status === "allowed_warning") {
      embed.setDescription("Approaching a limit. Still working, but worth pacing.");
    }

    if (rateLimit.isUsingOverage) {
      embed.addFields({
        name: "Overage",
        value: `Currently on overage credits (${rateLimit.overageStatus ?? "active"}).`,
        inline: false,
      });
    }
  } else {
    // An API-key account has no plan windows at all, and a session that has
    // only just started hasn't received its first event. Saying "0%" for either
    // would be a lie.
    embed.addFields({
      name: "Plan limits",
      value:
        "No rate-limit data yet — either the session just started, or this account " +
        "bills by API key rather than a plan (no windows to report).",
      inline: false,
    });
  }

  embed.addFields(
    {
      name: "This session",
      value:
        `$${(daemon.costUsd ?? 0).toFixed(4)} · ` +
        `${plural(daemon.turns?.current ?? 0, "turn")} · ` +
        `${plural(daemon.totalCycles ?? 0, "cycle")}\n` +
        `Model: **${daemon.model ?? "Claude Code default"}**` +
        (daemon.resolvedModel && daemon.resolvedModel !== daemon.model
          ? ` → \`${daemon.resolvedModel}\``
          : ""),
      inline: true,
    },
    {
      name: "Today",
      value: `${(daemon.tokenUsageToday?.inputTokens ?? 0).toLocaleString()} input tokens (incl. cached)`,
      inline: true,
    },
    {
      name: "By model (this session)",
      value: formatModelUsage(daemon.modelUsage ?? {}).slice(0, 1024),
      inline: false,
    },
  );

  if (rateLimit?.updatedAt) {
    embed.setFooter({ text: "Plan limits as of" }).setTimestamp(new Date(rateLimit.updatedAt));
  }

  return embed;
}

/** Embed colour from the worst account in these groups. */
function groupsColor(groups: CollectedUsage["here"]): number {
  const states = groups.flatMap((g) => g.accounts.map((a) => a.state));
  if (states.includes("out")) return 0xed4245;
  if (states.includes("cooling")) return 0xfee75c;
  return 0x57f287;
}

const size = (e: EmbedBuilder) => JSON.stringify(e.toJSON()).length;

/**
 * The brain here first, then Claude (when it isn't here), then every other
 * brain, worst-off first. One line per account: a key, a logged-in profile, a
 * CLI login.
 */
export function usageEmbeds(opts: { hereId: string; hereLabel: string; claude: EmbedBuilder | null; usage: CollectedUsage; now?: number }): EmbedBuilder[] {
  const { hereId, hereLabel, claude, usage } = opts;
  const now = opts.now ?? Date.now();
  const embeds: EmbedBuilder[] = [];
  if (hereId === CLAUDE_BRAIN) {
    if (claude) embeds.push(claude);
  } else if (usage.here.length) {
    const { fields } = fitFields(usage.here.map((g) => groupField(g, false, now)), 0, 3_000);
    embeds.push(new EmbedBuilder().setColor(groupsColor(usage.here)).setTitle(`${hereLabel} · here`).addFields(fields));
  }
  if (hereId !== CLAUDE_BRAIN && claude) embeds.push(claude);
  const used = embeds.reduce((s, e) => s + size(e), 0);
  const notes: string[] = [];
  if (usage.silent.length) notes.push(`No figures from: ${usage.silent.join(", ")}`);
  if (usage.failed.length) notes.push(`Couldn't report: ${usage.failed.join(", ")}`);
  const { fields, dropped } = fitFields(usage.others.map((g) => groupField(g, false, now)), used + notes.join(" · ").length + 200);
  if (dropped) notes.push(`${dropped} more not shown (Discord's size limit)`);
  if (fields.length || notes.length) {
    const others = new EmbedBuilder().setColor(groupsColor(usage.others)).setTitle("Other brains");
    if (fields.length) others.addFields(fields);
    if (notes.length) others.setFooter({ text: notes.join(" · ") });
    embeds.push(others);
  }
  return embeds;
}

registerCommand("usage", {
  data: {
    ...new SlashCommandBuilder()
      .setName("usage")
      .setDescription("What every brain has used and what's left, per account — the brain here first")
      .toJSON(),
  },
  // Ephemeral only: fine where the bot isn't a member (group DMs).
  where: EVERYWHERE,
  handler: async (interaction, ctx: AppContext) => {
    const hereId = resolveBrainId(interaction.channelId, parentChannelId(interaction.channel), (id) => ctx.config.getChannelBrain(id), ctx.config.getDefaultBrain());
    const brains = listBrainIds().map((id) => getBrain(id)).filter((b): b is Brain => !!b);
    const [usage, daemon] = await Promise.all([
      collectUsage(brains, hereId),
      isDaemonMode(ctx.DATA_DIR).then((on) => (on ? readDaemonStatus(ctx.DATA_DIR) : undefined)),
    ]);
    // Claude's figures exist only in daemon mode: in foreground the session belongs to the `claude` CLI.
    const claudeNote =
      daemon === undefined
        ? "Claude's usage is only visible in **daemon mode** — in foreground mode type `/usage` in the terminal."
        : daemon === null
          ? "Claude: the daemon hasn't written its state yet — try again in a moment."
          : undefined;
    const claude = daemon ? buildEmbed(daemon, Date.now(), hereId === CLAUDE_BRAIN) : null;
    const embeds = usageEmbeds({ hereId, hereLabel: getBrain(hereId)?.label ?? hereId, claude, usage });
    await interaction.reply({
      ...(claudeNote ? { content: claudeNote } : {}),
      ...(embeds.length ? { embeds } : { content: claudeNote ?? "No brain has anything to report." }),
      flags: MessageFlags.Ephemeral,
    });
  },
});

export { bar, buildEmbed, orderedWindows, colorFor, formatModelUsage };
