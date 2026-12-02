/**
 * `/usage` for a web brain: one account per logged-in profile, whether it's
 * out (and of what, until when), and how many messages it was sent today.
 * Sites don't publish their limits, so the count has no cap to compare with.
 */

import { existsSync, readFileSync } from "node:fs";
import type { UsageAccount, UsageGroup } from "@choomfie/shared";

/** Messages started per profile since `since` (ms), from the site's turn log. A log line without `profile` is profile 1. */
export function messagesSince(log: string, since: number): Map<number, number> {
  const counts = new Map<number, number>();
  for (const line of log.split("\n")) {
    if (!line.includes('"event":"start"')) continue;
    try {
      const e = JSON.parse(line) as { at?: string; event?: string; profile?: number };
      if (e.event !== "start" || !e.at || Date.parse(e.at) < since) continue;
      const p = e.profile ?? 1;
      counts.set(p, (counts.get(p) ?? 0) + 1);
    } catch {
      // a torn line
    }
  }
  return counts;
}

/** Midnight today, local time. */
export function startOfToday(now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * `outUntil` keys: `"2"` for the whole account, `"2#music"` for one kind of
 * work. Whole-account out → `out`; only some kinds → still `ready`, with `outOf`.
 */
export function webUsageGroup(opts: {
  id: string;
  label: string;
  profiles: number[];
  outUntil: ReadonlyMap<string, number>;
  logFile: string;
  now?: number;
}): UsageGroup {
  const now = opts.now ?? Date.now();
  const counts = existsSync(opts.logFile) ? messagesSince(readFileSync(opts.logFile, "utf8"), startOfToday(now)) : new Map<number, number>();
  const accounts = opts.profiles.map((n): UsageAccount => {
    const out = [...opts.outUntil].filter(([k, until]) => until > now && (k === `${n}` || k.startsWith(`${n}#`)));
    const whole = out.find(([k]) => k === `${n}`);
    const kinds = out.filter(([k]) => k.includes("#"));
    const account: UsageAccount = {
      name: opts.profiles.length > 1 ? `account ${n}` : "account",
      state: whole ? "out" : "ready",
      meters: [{ label: "messages today", used: counts.get(n) ?? 0 }],
    };
    if (whole) account.until = whole[1];
    else if (kinds.length) {
      account.outOf = kinds.map(([k]) => k.split("#")[1]).join(", ");
      account.until = Math.min(...kinds.map(([, u]) => u));
    }
    return account;
  });
  return { id: `web:${opts.id}`, label: opts.label, accounts, note: "the site doesn't publish its limits" };
}
