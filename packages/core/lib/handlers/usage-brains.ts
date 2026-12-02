/**
 * `/usage` for every brain that isn't Claude: each reports its accounts
 * (`Brain.usage()`), and this turns them into embed fields, one per brain or
 * provider, one line per account. Claude's own embed stays in usage-command.ts.
 */

import { CLAUDE_BRAIN, type Brain, type UsageAccount, type UsageGroup, type UsageMeter } from "@choomfie/shared";

const BAR = 10;
/** Discord: 1,024 per field value, 6,000 across every embed in a message. */
const FIELD_MAX = 1_024;

function bar(used: number, limit: number): string {
  const r = Math.max(0, Math.min(1, used / limit));
  const filled = r === 0 ? 0 : Math.max(1, Math.round(r * BAR));
  return `\`${"█".repeat(filled)}${"░".repeat(BAR - filled)}\``;
}

const when = (ms: number) => `<t:${Math.floor(ms / 1000)}:R>`;

export function meterText(m: UsageMeter, now = Date.now()): string {
  const reset = m.resetsAt && m.resetsAt > now ? ` · resets ${when(m.resetsAt)}` : "";
  if (m.limit) return `${bar(m.used, m.limit)} ${m.used.toLocaleString()} / ${m.limit.toLocaleString()} ${m.label}${reset}`;
  return `${m.used.toLocaleString()} ${m.label}`;
}

export function accountLine(a: UsageAccount, now = Date.now()): string {
  const until = a.until && a.until > now ? ` until ${when(a.until)}` : "";
  const state =
    a.state === "out" ? `⛔ out${until}` : a.state === "cooling" ? `⏳ cooling${until}` : a.state === "off" ? "— not set up" : a.outOf ? `✅ ready · out of ${a.outOf}${until}` : "✅ ready";
  const meters = a.state === "off" ? [] : (a.meters ?? []).map((m) => meterText(m, now));
  return [`**${a.name}** ${state}`, ...meters].join(" · ");
}

export function groupField(g: UsageGroup, here: boolean, now = Date.now()): { name: string; value: string } {
  const lines = [...g.accounts.map((a) => accountLine(a, now)), ...(g.note ? [`-# ${g.note}`] : [])];
  let value = "";
  for (const l of lines) {
    if (value.length + l.length + 1 > FIELD_MAX - 2) {
      value += "\n…";
      break;
    }
    value += (value ? "\n" : "") + l;
  }
  return { name: `${g.label}${here ? " · here" : ""}`, value: value || "—" };
}

/** Worst state first, so a spent account is what catches the eye. */
const RANK = { out: 0, cooling: 1, ready: 2, off: 3 } as const;
export function groupRank(g: UsageGroup): number {
  return Math.min(...g.accounts.map((a) => RANK[a.state]), 9);
}

export interface CollectedUsage {
  /** The brain answering here (its groups first). */
  here: UsageGroup[];
  others: UsageGroup[];
  /** Brains with no `usage()`. */
  silent: string[];
  /** Brains whose `usage()` threw or timed out. */
  failed: string[];
}

/**
 * Ask every brain (Claude left out: the daemon reports it) for its usage, at
 * most `timeoutMs` each, all at once. A group id seen twice (free and
 * `/brain groq` both report Groq) is kept once, under the brain here if either is.
 */
export async function collectUsage(brains: Brain[], hereId: string, timeoutMs = 3_000): Promise<CollectedUsage> {
  const out: CollectedUsage = { here: [], others: [], silent: [], failed: [] };
  const ordered = [...brains].filter((b) => b.id !== CLAUDE_BRAIN).sort((a, b) => Number(b.id === hereId) - Number(a.id === hereId));
  const results = await Promise.all(
    ordered.map(async (b) => {
      if (!b.usage) return { b, groups: null as UsageGroup[] | null, failed: false };
      try {
        const groups = await Promise.race([b.usage(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs))]);
        return { b, groups, failed: false };
      } catch {
        return { b, groups: null, failed: true };
      }
    }),
  );
  const seen = new Set<string>();
  for (const { b, groups, failed } of results) {
    if (failed) out.failed.push(b.label);
    else if (!groups) out.silent.push(b.label);
    for (const g of groups ?? []) {
      if (seen.has(g.id)) continue;
      seen.add(g.id);
      (b.id === hereId ? out.here : out.others).push(g);
    }
  }
  out.others.sort((a, b) => groupRank(a) - groupRank(b) || a.label.localeCompare(b.label));
  return out;
}

/** Fields that fit Discord's 6,000-character budget for the whole message, with `used` already taken. Returns how many were left out. */
export function fitFields(fields: { name: string; value: string }[], used: number, budget = 5_800): { fields: { name: string; value: string }[]; dropped: number } {
  const kept: { name: string; value: string }[] = [];
  let total = used;
  for (const f of fields.slice(0, 25)) {
    const size = f.name.length + f.value.length;
    if (total + size > budget) break;
    kept.push(f);
    total += size;
  }
  return { fields: kept, dropped: fields.length - kept.length };
}
