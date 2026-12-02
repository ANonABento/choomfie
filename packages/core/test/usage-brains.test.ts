import { describe, expect, test } from "bun:test";
import type { Brain, UsageGroup } from "@choomfie/shared";
import { accountLine, collectUsage, fitFields, groupField, meterText } from "../lib/handlers/usage-brains.ts";
import { usageEmbeds } from "../lib/handlers/usage-command.ts";
import { messagesSince, webUsageGroup } from "../../webbrain/usage.ts";
import { Quota } from "../../apibrain/quota.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const brain = (id: string, groups?: UsageGroup[] | (() => Promise<UsageGroup[]>)): Brain =>
  ({ id, label: id, send: async () => ({ text: "" }), ...(groups ? { usage: typeof groups === "function" ? groups : async () => groups } : {}) }) as Brain;
const group = (id: string, state: "ready" | "out" | "cooling" | "off" = "ready"): UsageGroup => ({ id, label: id, accounts: [{ name: "key 1", state }] });

describe("/usage lines", () => {
  test("a meter with a limit draws a bar and its reset; without one it's a count", () => {
    expect(meterText({ label: "requests today", used: 250, limit: 1000, resetsAt: NOW + 3_600_000 }, NOW)).toBe(
      `\`███░░░░░░░\` 250 / 1,000 requests today · resets <t:${(NOW + 3_600_000) / 1000}:R>`,
    );
    expect(meterText({ label: "messages today", used: 12 }, NOW)).toBe("12 messages today");
  });

  test("an account says whether it's out, of what, and until when", () => {
    expect(accountLine({ name: "account 2", state: "out", until: NOW + 60_000 }, NOW)).toBe(`**account 2** ⛔ out until <t:${(NOW + 60_000) / 1000}:R>`);
    expect(accountLine({ name: "account 1", state: "ready", outOf: "music", until: NOW + 60_000, meters: [{ label: "messages today", used: 3 }] }, NOW)).toBe(
      `**account 1** ✅ ready · out of music until <t:${(NOW + 60_000) / 1000}:R> · 3 messages today`,
    );
    expect(accountLine({ name: "no key", state: "off", meters: [{ label: "x", used: 1 }] }, NOW)).toBe("**no key** — not set up");
  });

  test("a field stays under Discord's 1,024 characters", () => {
    const many: UsageGroup = { id: "g", label: "Big", accounts: Array.from({ length: 60 }, (_, i) => ({ name: `key ${i}`, state: "ready" as const })) };
    expect(groupField(many, false, NOW).value.length).toBeLessThanOrEqual(1024);
  });

  test("fields stop before the whole message passes the budget", () => {
    const fields = Array.from({ length: 10 }, (_, i) => ({ name: `f${i}`, value: "x".repeat(900) }));
    const { fields: kept, dropped } = fitFields(fields, 2_000, 5_800);
    expect(kept.length).toBe(4);
    expect(dropped).toBe(6);
  });
});

describe("collecting usage", () => {
  test("the brain here comes first; the rest worst-off first; a provider reported twice is kept once, under the brain here", async () => {
    const u = await collectUsage(
      [brain("claude"), brain("waymond", [group("web:waymond")]), brain("groq", [group("api:groq", "out")]), brain("free", [group("api:groq"), group("api:gemini")]), brain("silent")],
      "free",
    );
    expect(u.here.map((g) => g.id)).toEqual(["api:groq", "api:gemini"]);
    expect(u.others.map((g) => g.id)).toEqual(["web:waymond"]);
    expect(u.silent).toEqual(["silent"]);
  });

  test("a brain that throws or hangs is named, not fatal", async () => {
    const u = await collectUsage([brain("broken", async () => Promise.reject(new Error("x"))), brain("slow", () => new Promise(() => {})), brain("ok", [group("a")])], "ok", 50);
    expect(u.failed.sort()).toEqual(["broken", "slow"]);
    expect(u.here.map((g) => g.id)).toEqual(["a"]);
  });

  test("embeds: here first, then Claude, then the others", () => {
    const usage = { here: [group("api:groq")], others: [group("web:waymond")], silent: [], failed: [] };
    const { EmbedBuilder } = require("discord.js");
    const claude = new EmbedBuilder().setTitle("Claude");
    expect(usageEmbeds({ hereId: "free", hereLabel: "Free brain", claude, usage, now: NOW }).map((e) => e.data.title)).toEqual(["Free brain · here", "Claude", "Other brains"]);
    expect(usageEmbeds({ hereId: "claude", hereLabel: "Claude", claude, usage, now: NOW }).map((e) => e.data.title)).toEqual(["Claude", "Other brains"]);
  });
});

describe("what brains report", () => {
  test("web brain: one account per profile, messages today from the turn log, out or out of one kind", () => {
    const today = new Date(NOW).toISOString();
    const log = [
      { at: today, event: "start", profile: 2 },
      { at: today, event: "start" },
      { at: today, event: "end", profile: 2 },
      { at: "2020-01-01T00:00:00Z", event: "start" },
    ].map((e) => JSON.stringify(e)).join("\n");
    expect([...messagesSince(log, NOW - 3_600_000)]).toEqual([[2, 1], [1, 1]]);
    const g = webUsageGroup({ id: "gemini-web", label: "Gemini", profiles: [1, 2], outUntil: new Map([["1#music", NOW + 1000], ["2", NOW + 5000]]), logFile: "/nonexistent", now: NOW });
    expect(g.accounts.map((a) => [a.name, a.state, a.outOf, a.until])).toEqual([
      ["account 1", "ready", "music", NOW + 1000],
      ["account 2", "out", undefined, NOW + 5000],
    ]);
  });

  test("API quota: today's units under a key, and the reset in the provider's zone", () => {
    const q = new Quota(null, () => NOW);
    q.zone("gemini", "America/Los_Angeles");
    q.record("gemini#1:flash", 10);
    q.record("gemini#1:flash", 10);
    q.record("gemini#1:lite", 5);
    q.record("gemini#2:flash", 1);
    expect(q.unitsToday("gemini#1").map((u) => [u.unit, u.requests]).sort()).toEqual([["gemini#1:flash", 2], ["gemini#1:lite", 1]]);
    // 12:00 UTC is 04:00 in Los Angeles: the day starts over in 20 hours.
    expect(q.resetsAt("gemini#1:flash") - NOW).toBe(20 * 3_600_000);
  });
});
