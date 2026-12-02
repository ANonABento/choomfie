import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { Availability } from "../availability.ts";
import { Health } from "../health.ts";
import { discoverKeys } from "../keys.ts";
import { ApiMember } from "../member.ts";
import { defineProvider } from "../provider.ts";
import { Quota } from "../quota.ts";
import { fail, fakeFetch, ok } from "./fakes.ts";

const spec = defineProvider({
  id: "acme",
  label: "Acme",
  baseURL: "https://acme/v1",
  keyEnv: "ACME_API_KEY",
  fallbackModels: ["big", "small"],
  limits: { rpm: 2 },
});

function member(answer: Parameters<typeof fakeFetch>[0], env: Record<string, string> = { ACME_API_KEY: "k1", ACME_API_KEY_2: "k2" }, extra = {}) {
  const f = fakeFetch(answer);
  const health = new Health();
  const quota = new Quota();
  const m = new ApiMember({ ...spec, ...extra }, { env, health, quota, fetch: f });
  return { m, f, health, quota };
}

const msgs = [{ role: "user" as const, content: "hi" }];

test("discoverKeys pools numbered keys in order, without repeats", () => {
  const keys = discoverKeys("acme", "ACME_API_KEY", { ACME_API_KEY_10: "c", ACME_API_KEY: "a", ACME_API_KEY_2: "b", ACME_API_KEY_3: "a" });
  expect(keys.map((k) => [k.unit, k.value])).toEqual([
    ["acme#1", "a"],
    ["acme#2", "b"],
    ["acme#3", "c"],
  ]);
});

describe("ApiMember.complete", () => {
  test("a rate-limited key cools; the next key answers", async () => {
    const { m, f, health } = member((c) => (c.auth === "Bearer k1" ? fail(429, "rate limit", { "retry-after": "30" }) : ok("from k2")));
    const r = await m.complete(msgs);
    expect(r.text).toBe("from k2");
    expect(f.calls.map((c) => c.auth)).toEqual(["Bearer k1", "Bearer k2"]);
    expect(health.available("acme#1")).toBe(false);
    // Next call goes straight to the healthy key.
    await m.complete(msgs);
    expect(f.calls.at(-1)!.auth).toBe("Bearer k2");
  });

  test("a gone model is skipped for the next one", async () => {
    const { m, f, health } = member((c) => (c.body!.model === "big" ? fail(404, "model_not_found") : ok("small here")));
    expect((await m.complete(msgs)).text).toBe("small here");
    expect(f.calls.map((c) => c.body!.model)).toEqual(["big", "small"]);
    expect(health.available("acme:big")).toBe(false);
  });

  test("local rpm stops calls before the provider has to", async () => {
    const { m, f } = member(() => ok("x"), { ACME_API_KEY: "k1" });
    await m.complete(msgs);
    await m.complete(msgs);
    const e = await m.complete(msgs).catch((x) => x);
    expect(e.kind).toBe("rate_limit");
    expect(e.retryAfterMs).toBeGreaterThan(0);
    expect(f.calls.length).toBe(2);
    expect(m.waitMs()).toBeGreaterThan(0);
  });

  test("a paid model is refused, never called", async () => {
    const { m, f } = member(() => ok("x"), undefined, { isFree: (id: string) => id.endsWith(":free") });
    const e = await m.complete(msgs, { model: "gpt-paid" }).catch((x) => x);
    expect(e.kind).toBe("bad_request");
    expect(f.calls.length).toBe(0);
  });

  test("model scope: a 429 on one model leaves the key free for another", async () => {
    const { m, health } = member((c) => (c.body!.model === "big" ? fail(429, "rpm") : ok("ok")), { ACME_API_KEY: "k1" }, { limitScope: "model" });
    expect((await m.complete(msgs)).text).toBe("ok");
    expect(health.available("acme#1:big")).toBe(false);
    expect(health.available("acme#1")).toBe(true);
  });

  test("no key: not configured", async () => {
    const { m } = member(() => ok("x"), {});
    expect(m.configured).toBe(false);
    expect(m.waitMs()).toBe(Infinity);
    expect((await m.complete(msgs).catch((x) => x)).kind).toBe("auth");
  });

  test("catalog: models come from the live list — free chat models only, newest of each family, strongest first", async () => {
    const { m } = member(
      () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "x-8b:free" },
              { id: "x-70b:free" },
              { id: "y-2.5-flash:free" },
              { id: "y-3.1-flash:free" },
              { id: "z-embed-1b:free" },
              { id: "paid-400b" },
            ],
          })
        ),
      undefined,
      { isFree: (id: string) => id.endsWith(":free") }
    );
    await m.refreshCatalog(true);
    expect(m.models()).toEqual(["y-3.1-flash:free", "x-70b:free", "x-8b:free"]);
    expect(m.ranked("tiny")[0].id).toBe("x-8b:free");
  });
});

describe("models that think first", () => {
  const spec2 = defineProvider({ ...spec, limits: {} });
  const reasoning = (text: string) => ok(text, { choices: [{ message: { content: text, reasoning: "hmm" } }], usage: { prompt_tokens: 10, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 30 } } });

  test("are remembered, then asked to keep it brief on one-line calls", async () => {
    const f = fakeFetch(() => reasoning("ok"));
    const availability = new Availability();
    const m = new ApiMember(spec2, { env: { ACME_API_KEY: "k" }, health: new Health(), quota: new Quota(), fetch: f, availability });
    await m.complete(msgs, { model: "big", briefThinking: true });
    expect(f.calls[0].body?.reasoning_effort).toBeUndefined(); // not known yet
    expect(availability.get("acme:big")?.reasons).toBe(true);
    await m.complete(msgs, { model: "big", briefThinking: true });
    expect(f.calls[1].body?.reasoning_effort).toBe("low");
    await m.complete(msgs, { model: "big" });
    expect(f.calls[2].body?.reasoning_effort).toBeUndefined(); // only when asked
  });

  test("a model that refuses the field is asked again without it, and never sent it again", async () => {
    const f = fakeFetch((c) => (c.body?.reasoning_effort ? fail(400, "Model 'big' does not support reasoning.") : reasoning("ok")));
    const availability = new Availability();
    availability.note("acme:big", { reasons: true });
    const m = new ApiMember(spec2, { env: { ACME_API_KEY: "k" }, health: new Health(), quota: new Quota(), fetch: f, availability });
    expect((await m.complete(msgs, { model: "big", briefThinking: true })).text).toBe("ok");
    await m.complete(msgs, { model: "big", briefThinking: true });
    expect(f.calls.map((c) => c.body?.reasoning_effort)).toEqual(["low", undefined, undefined]);
  });

  test("an answer that was all thinking is a failure, except for a probe", async () => {
    const empty = () => ok("", { choices: [{ message: { content: null, reasoning: "1. Analyze the request" } }] });
    const m = new ApiMember(spec2, { env: { ACME_API_KEY: "k" }, health: new Health(), quota: new Quota(), fetch: fakeFetch(empty) });
    await expect(m.complete(msgs, { model: "big" })).rejects.toThrow("thinking");
    expect((await m.complete(msgs, { model: "small", purpose: "probe" })).text).toBe("");
  });

  test("rank below plain models for tiny jobs", () => {
    const availability = new Availability();
    const m = new ApiMember(defineProvider({ ...spec2, fallbackModels: ["think-20b", "plain-27b"] }), { env: { ACME_API_KEY: "k" }, health: new Health(), quota: new Quota(), fetch: fakeFetch(() => ok("x")), availability });
    availability.mark("acme:think-20b", true);
    availability.mark("acme:plain-27b", true);
    expect(m.ranked("tiny")[0].id).toBe("think-20b");
    availability.note("acme:think-20b", { reasons: true });
    expect(m.ranked("tiny")[0].id).toBe("plain-27b");
  });
});

describe("flaky models", () => {
  const spec2 = defineProvider({ ...spec, limits: {} });
  test("a model that keeps failing (busy, 5xx) ranks behind one that answers, until it answers again", () => {
    const availability = new Availability();
    const health = new Health();
    const m = new ApiMember(defineProvider({ ...spec2, fallbackModels: ["plain-27b", "plain-8b"] }), { env: { ACME_API_KEY: "k" }, health, quota: new Quota(), fetch: fakeFetch(() => ok("x")), availability });
    availability.mark("acme:plain-27b", true);
    availability.mark("acme:plain-8b", true);
    const first = m.ranked("tiny")[0].id;
    const other = first === "plain-8b" ? "plain-27b" : "plain-8b";
    for (let i = 0; i < 3; i++) health.fail(`acme:${first}`, "server");
    expect(m.ranked("tiny")[0].id).toBe(other);
    health.ok(`acme:${first}`);
    expect(m.ranked("tiny")[0].id).toBe(first);
  });
});

describe("benched keys across a restart", () => {
  const spec3 = defineProvider({ ...spec, limits: {} });
  test("a key that wants a card stays out after a restart, by fingerprint only; an answer clears it", async () => {
    const availability = new Availability();
    const card = () => fail(402, '{"error":{"code":"PAYMENT_METHOD_REQUIRED","message":"A payment method is required"}}');
    const before = new ApiMember(spec3, { env: { ACME_API_KEY: "secret-key" }, health: new Health(), quota: new Quota(), fetch: fakeFetch(card), availability });
    await expect(before.complete(msgs, { model: "big" })).rejects.toThrow();
    const saved = JSON.stringify(Object.fromEntries((availability as unknown as { checks: Map<string, unknown> }).checks));
    expect(saved).not.toContain("secret-key");
    expect(saved).toContain("key:acme:");

    // After a restart: fresh health, same file.
    const f = fakeFetch(() => ok("hi"));
    const after = new ApiMember(spec3, { env: { ACME_API_KEY: "secret-key" }, health: new Health(), quota: new Quota(), fetch: f, availability });
    after.restoreBenches();
    await expect(after.complete(msgs, { model: "big" })).rejects.toThrow("cooling");
    expect(f.calls.length).toBe(0);

    // The doctor (no restoreBenches) re-checks; an answer clears the bench.
    const doctor = new ApiMember(spec3, { env: { ACME_API_KEY: "secret-key" }, health: new Health(), quota: new Quota(), fetch: f, availability });
    expect((await doctor.complete(msgs, { model: "big" })).text).toBe("hi");
    const again = new ApiMember(spec3, { env: { ACME_API_KEY: "secret-key" }, health: new Health(), quota: new Quota(), fetch: f, availability });
    again.restoreBenches();
    expect((await again.complete(msgs, { model: "big" })).text).toBe("hi");
  });
});

describe("probe sweep", () => {
  test("two fresh models refused for limits in a row: stop; those two wait hours for a re-probe (not refused), the rest stay untested", async () => {
    const f = fakeFetch(() => fail(429, "API rate limit exceeded"));
    const av = new Availability(null);
    const m = new ApiMember(
      { ...spec, id: "anon", noKey: true, limitScope: "model", fallbackModels: ["a", "b", "c"], limits: {} },
      { env: {}, health: new Health(), quota: new Quota(), fetch: f, availability: av }
    );
    const seen: string[] = [];
    await m.probe({ onResult: (model, _ok, why) => seen.push(`${model} ${why}`) });
    expect(seen).toEqual(["a rate_limit", "b rate_limit"]);
    expect(["a", "b", "c"].map((x) => av.untested(`anon:${x}`))).toEqual([false, false, true]);
    expect(["a", "b"].map((x) => av.refused(`anon:${x}`))).toEqual([false, false]);
  });

  test("a verdict-less probe is remembered across restarts, re-probed after 6h, and never overwrites a verdict", () => {
    const file = join(mkdtempSync(join(tmpdir(), "av-")), "models.json");
    let now = 1_000_000;
    const av = new Availability(file, () => now);
    av.tried("p:busy", "server");
    av.mark("p:good", true);
    av.tried("p:good", "timeout");
    av.flush();
    const again = new Availability(file, () => now);
    expect(again.untested("p:busy")).toBe(false);
    expect(again.refused("p:busy")).toBe(false);
    expect(again.unproven("p:busy")).toBe(true);
    expect(again.get("p:good")?.ok).toBe(true);
    now += 6 * 3_600_000;
    expect(again.untested("p:busy")).toBe(true);
    again.mark("p:busy", true);
    expect(again.get("p:busy")).toMatchObject({ ok: true });
    expect(again.get("p:busy")?.pending).toBeUndefined();
  });
});

describe("evidence and context", () => {
  test("a model whose answer was redone by a bigger one ranks lower for a week, across restarts", () => {
    const file = join(mkdtempSync(join(tmpdir(), "av-")), "models.json");
    let now = 5_000_000;
    const av = new Availability(file, () => now);
    const s = defineProvider({ ...spec, fallbackModels: ["model-70b", "model-72b"] });
    const make = (a: Availability) => new ApiMember(s, { env: { ACME_API_KEY: "k" }, health: new Health(), quota: new Quota(), availability: a });
    const m = make(av);
    av.mark("acme:model-70b", true);
    av.mark("acme:model-72b", true);
    expect(m.models()[0]).toBe("model-72b");
    m.redone("model-72b");
    av.flush();
    const later = make(new Availability(file, () => now));
    expect(later.models()[0]).toBe("model-70b");
    now += 8 * 24 * 3_600_000;
    expect(make(new Availability(file, () => now)).models()[0]).toBe("model-72b");
  });

  test("a model with room for the whole chat gets the original turns, not the summary", async () => {
    const { Transcript } = await import("../transcript.ts");
    const { apiTurn } = await import("../define.ts");
    const t = new Transcript(":memory:");
    t.add("c", "user", "my cat is called Miso");
    const upto = t.add("c", "assistant", "cute name");
    t.add("c", "user", "she is 3");
    t.add("c", "assistant", "nice");
    t.setSummary("c", "- cat named Miso", upto);
    const sent: unknown[][] = [];
    const { m } = member((call) => {
      sent.push((call.body as { messages: unknown[] }).messages);
      return ok("ok");
    });
    const current = { content: "how old is she", record: "how old is she", tokens: 5 };
    await apiTurn({ member: m, transcript: t, chatId: "c", system: "sys", current, budget: 10_000 });
    expect(JSON.stringify(sent[0])).toContain("my cat is called Miso");
    expect(JSON.stringify(sent[0])).not.toContain("Summary of the conversation");
    await apiTurn({ member: m, transcript: t, chatId: "c", system: "sys", current, budget: 16 });
    expect(JSON.stringify(sent[1])).toContain("Summary of the conversation");
  });
});

describe("usage for /usage", () => {
  test("one account per key: today's requests against the daily limit, out when spent, cooling when benched", () => {
    const { m, quota, health } = member(() => ok("hi"), { ACME_API_KEY: "k1", ACME_API_KEY_2: "k2", ACME_API_KEY_3: "k3" }, { limits: { rpd: 2 } });
    quota.record("acme#1", 5);
    quota.record("acme#1", 5);
    quota.record("acme#2", 5);
    health.cool("acme#3", 60_000, "busy");
    const g = m.usageGroup();
    expect(g.id).toBe("api:acme");
    expect(g.accounts.map((a) => [a.name, a.state, a.meters?.[0].used, a.meters?.[0].limit])).toEqual([
      ["key 1", "out", 2, 2],
      ["key 2", "ready", 1, 2],
      ["key 3", "cooling", 0, 2],
    ]);
  });

  test("per-model limits: the busiest model is the meter, and the note says so", () => {
    const { m, quota } = member(() => ok("hi"), { ACME_API_KEY: "k1" }, { limits: { rpd: 100 }, limitScope: "model" });
    quota.record("acme#1:big", 1);
    quota.record("acme#1:big", 1);
    quota.record("acme#1:small", 1);
    const g = m.usageGroup();
    expect(g.accounts[0].meters?.[0]).toMatchObject({ label: "requests today (busiest model)", used: 2, limit: 100 });
    expect(g.note).toContain("per model");
  });

  test("no key: a single account that isn't set up", () => {
    const { m } = member(() => ok("hi"), {});
    expect(m.usageGroup().accounts).toEqual([{ name: "no key", state: "off" }]);
  });
});

describe("model list refresh", () => {
  test("a model that joins or leaves the list is logged; nothing is sent to the models themselves", async () => {
    let listed = ["alpha-1", "beta-1"];
    const f = fakeFetch(() => new Response(JSON.stringify({ data: listed.map((id) => ({ id })) }), { headers: { "content-type": "application/json" } }));
    const written: unknown[] = [];
    const log = { write: (e: unknown) => written.push(e) } as unknown as import("../calllog.ts").CallLog;
    const m = new ApiMember(spec, { env: { ACME_API_KEY: "k" }, health: new Health(), quota: new Quota(), fetch: f, log });
    await m.refreshCatalog(true);
    expect(written).toEqual([]); // the first list is a baseline, not news
    listed = ["alpha-1", "gamma-1"];
    await m.refreshCatalog(true);
    expect(written).toMatchObject([{ type: "catalog", provider: "acme", added: ["gamma-1"], removed: ["beta-1"] }]);
    expect(f.calls.every((c) => c.url.endsWith("/models"))).toBe(true);
  });
});
