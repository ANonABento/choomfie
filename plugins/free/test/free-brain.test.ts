import { describe, expect, test } from "bun:test";
import { ApiMember, defineProvider, Health, Quota, Transcript, type Classification, type Classifier } from "@choomfie/apibrain";
import { QuotaReachedError, type Brain, type BrainMessage, type ChatRecord, type ChatsApi, type PluginContext } from "@choomfie/shared";
import { createFreeBrain, modeForMember } from "../brain.ts";
import { expandTargets, parseFreeConfig } from "../config.ts";
import { setupFree } from "../index.ts";

/** In-memory chat store with the same semantics as core's (one chat per location × brain). */
function fakeChats(): ChatsApi & { all: ChatRecord[] } {
  const all: ChatRecord[] = [];
  const bindings = new Map<string, string>();
  const make = (locationId: string, brain: string): ChatRecord => {
    const c = { id: `c${all.length + 1}`, brain, backendRef: null, title: "t", cwd: null, model: null, mode: null, locationId, createdAt: "", lastActiveAt: "" };
    all.push(c);
    bindings.set(`${locationId}|${brain}`, c.id);
    return c;
  };
  const get = (id: string) => all.find((c) => c.id === id) ?? null;
  return {
    all,
    get,
    bound: (loc, brain) => get(bindings.get(`${loc}|${brain}`) ?? ""),
    current: (loc, brain) => get(bindings.get(`${loc}|${brain}`) ?? "") ?? make(loc, brain),
    start: (loc, brain) => make(loc, brain),
    setBackendRef: () => {},
    touch: () => {},
    setMode: (id, mode) => void (get(id)!.mode = mode),
    setModel: (id, model) => void (get(id)!.model = model),
  };
}

type Script = (model: string, body: { messages: { role: string; content: unknown }[] }) => Response;

function apiMember(id: string, script: Script, health: Health, quota: Quota, model = `${id}-m`) {
  const spec = defineProvider({ id, label: id.toUpperCase(), baseURL: `https://${id}/v1`, keyEnv: `${id.toUpperCase()}_KEY`, fallbackModels: [model], listsModels: false });
  const calls: { model: string; messages: { role: string; content: unknown }[] }[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init!.body));
    calls.push(body);
    return script(body.model, body);
  }) as typeof fetch;
  return { member: new ApiMember(spec, { env: { [`${id.toUpperCase()}_KEY`]: "k" }, health, quota, fetch: fetchImpl }), calls };
}

const ok = (text: string) => new Response(JSON.stringify({ choices: [{ message: { content: text } }] }));

function fakeWeb(id: string, modes: string[] = []): Brain & { got: BrainMessage[]; resets: number; approvals: string[]; fail?: string } {
  const b = {
    fail: undefined as string | undefined,
    id,
    label: id[0].toUpperCase() + id.slice(1),
    modes: modes.map((m) => ({ id: m, label: m, description: `${m} mode`, ...(m === "code" ? { repo: true } : {}) })),
    got: [] as BrainMessage[],
    resets: 0,
    approvals: [] as string[],
    async send(m: BrainMessage) {
      b.got.push(m);
      if (b.fail) throw new Error(b.fail);
      return { text: `web did: ${m.content.split("\n").at(-1)}` };
    },
    async reset() {
      b.resets++;
    },
    async resolveApproval(_k: string, id: string) {
      b.approvals.push(id);
      return "ok";
    },
  };
  return b;
}

/** A classifier that answers what the test says. */
function scripted(): Classifier & { next: Partial<Classification> } {
  const c = {
    next: { bucket: "chat", confidence: 0.9 } as Partial<Classification>,
    async classify() {
      return { by: "zero-shot", reason: "test", ...c.next } as Classification;
    },
  };
  return c;
}

function setup(over: Record<string, unknown> = {}, extra: Brain[] = [], models: { fast?: string; smart?: string } = {}) {
  const health = new Health();
  const quota = new Quota();
  const transcript = new Transcript(":memory:");
  const fast = apiMember("fast", () => ok("fast answer"), health, quota, models.fast);
  const smart = apiMember("smart", () => ok("smart answer"), health, quota, models.smart);
  const web = fakeWeb("waymond", ["code", "cad"]);
  const classifier = scripted();
  const config = parseFreeConfig(
    {
      priority: ["fast", "smart"],
      buckets: { chat: ["fast", "smart"], quality: ["smart", "fast"], code: ["smart"], agentic: ["waymond", "@code"], research: ["waymond", "smart"] },
      footer: true,
      ...over,
    },
    () => {}
  );
  const chats = fakeChats();
  const ctx = { DATA_DIR: "/tmp", config: { getConfig: () => ({}), getActivePersona: () => ({ name: "Choomfie", personality: "Be fun." }) }, chats } as unknown as PluginContext;
  const members = new Map([
    ["fast", fast.member],
    ["smart", smart.member],
  ]);
  const brain = createFreeBrain(
    { config, members, unconfigured: [{ id: "nvidia", label: "NVIDIA NIM" }], classifier, transcript, health, lookupBrain: (id) => (id === "waymond" ? web : extra.find((b) => b.id === id)) },
    ctx
  );
  return { brain, fast, smart, web, classifier, transcript, chats, ctx, health };
}

const msg = (content: string, over: Partial<BrainMessage> = {}): BrainMessage => ({ chatKey: "chan", content, meta: { role: "owner", user: "kev" }, filePaths: [], ...over });

describe("free brain routing", () => {
  test("classifies, answers from the bucket's first target, footers the route, keeps a transcript", async () => {
    const t = setup();
    const r = await t.brain.send(msg("hey what's up"), t.ctx);
    expect(r.text).toBe("fast answer\n-# via FAST · fast-m · chat");
    t.classifier.next = { bucket: "quality", confidence: 0.95 };
    await t.brain.send(msg("compare these two essays"), t.ctx);
    // The second provider sees the first exchange: one transcript per chat.
    const sent = t.smart.calls[0].messages;
    expect(sent[0]).toMatchObject({ role: "system" });
    expect(String(sent[0].content)).toContain("You are Choomfie");
    expect(sent.slice(1).map((m) => m.content)).toEqual(["hey what's up", "fast answer", "compare these two essays"]);
  });

  test("fails over on a rate limit and remembers the cooldown", async () => {
    const limitedFast = setup();
    const fastCalls = () => limitedFast.fast.calls.length;
    // Swap in a member that is rate limited.
    const health = limitedFast.health;
    limitedFast.fast.member.complete = async () => {
      health.cool("fast#1", 60_000, "rate_limit");
      const { ProviderError } = await import("@choomfie/apibrain");
      throw new ProviderError("rate_limit", "429", 60_000);
    };
    const r = await limitedFast.brain.send(msg("hi there friend"), limitedFast.ctx);
    expect(r.text).toStartWith("smart answer");
    expect(fastCalls()).toBe(0);
    const status = await limitedFast.brain.status!();
    expect(status.join("\n")).toMatch(/FAST\*\* — cooling (1m|60s)/);
  });

  test("everything unavailable: a clear answer, not an error", async () => {
    const t = setup({ priority: ["fast"], buckets: { chat: ["fast"] } });
    t.health.cool("fast#1", 120_000, "quota");
    const r = await t.brain.send(msg("hello again friend"), t.ctx);
    expect(r.text).toContain("All free providers are limited");
    expect(r.text).toContain("~2m");
  });

  test("mid-chat, a web member is offered, not taken; accepting hands it over with a recap, and it then holds the chat", async () => {
    const t = setup();
    await t.brain.send(msg("what is a monad"), t.ctx);
    t.classifier.next = { bucket: "agentic", confidence: 0.9 };
    const r = await t.brain.send(msg("build it in my repo"), t.ctx);
    // API models answer mid-chat; the web member is a button.
    expect(r.text).toStartWith("smart answer");
    expect(r.choices).toEqual(["Hand this to Waymond"]);
    expect(t.web.got.length).toBe(0);

    // The click resends the message it was offered for, with what Waymond missed.
    const handed = await t.brain.send(msg("Hand this to Waymond"), t.ctx);
    expect(handed.text).toStartWith("web did: build it in my repo");
    expect(t.web.got[0].content).toContain("[Context from this Discord chat");
    expect(t.web.got[0].content).toContain("User: what is a monad\nAssistant (fast): fast answer");
    // Nothing here needs the Mac: no `#!run` guide for the web member.
    expect(t.web.got[0].meta.no_local_tools).toBe("true");
    expect(t.chats.bound("chan", "free")!.model).toBe("waymond");

    // It holds the chat: no classifier, no recap repeat, whatever the message looks like.
    t.classifier.next = { bucket: "chat", confidence: 1 };
    await t.brain.send(msg("ok continue"), t.ctx);
    expect(t.web.got.length).toBe(2);
    expect(t.web.got[1].content).toBe("ok continue");

    // `/model auto` releases it.
    t.chats.setModel!(t.chats.bound("chan", "free")!.id, null);
    expect((await t.brain.send(msg("thanks, explain it"), t.ctx)).text).toStartWith("fast answer");
  });

  test("a holding member's reply offers Hand back; clicking it returns the chat to the free models, who have its replies", async () => {
    const t = setup();
    t.classifier.next = { bucket: "agentic", confidence: 1 };
    const held = await t.brain.send(msg("make me a website"), t.ctx);
    expect(held.choices).toEqual(["Back to auto"]);
    await t.brain.send(msg("add a footer"), t.ctx);
    expect(t.web.got.length).toBe(2);

    // An older reply's button still works after another message.
    const back = await t.brain.send(msg("Back to auto"), t.ctx);
    expect(back.text).toStartWith("↩️ Back to auto");
    expect(t.web.got.length).toBe(2);
    expect(t.chats.bound("chan", "free")!.model).toBeNull();

    t.classifier.next = { bucket: "chat", confidence: 1 };
    expect((await t.brain.send(msg("what did it make?"), t.ctx)).text).toStartWith("fast answer");
    expect(JSON.stringify(t.fast.calls.at(-1))).toContain("web did: add a footer");
  });

  test("a weak guess offers nothing; a first message may go straight to the web member", async () => {
    const t = setup();
    t.classifier.next = { bucket: "agentic", confidence: 0.9 };
    expect((await t.brain.send(msg("make me a website"), t.ctx)).text).toStartWith("web did:");
    expect(t.chats.bound("chan", "free")!.model).toBe("waymond");

    const u = setup();
    await u.brain.send(msg("hey there"), u.ctx);
    u.classifier.next = { bucket: "agentic", confidence: 0.5 };
    expect((await u.brain.send(msg("maybe build something"), u.ctx)).choices).toBeUndefined();
  });

  test("a weak rule guess mid-chat continues the last turn's bucket and model; a sure one moves", async () => {
    const t = setup();
    t.classifier.next = { bucket: "quality", confidence: 0.9 };
    expect((await t.brain.send(msg("compare 3 laptops in a table"), t.ctx)).text).toEndWith("· quality");
    t.classifier.next = { bucket: "chat", confidence: 0.5, by: "rule" };
    expect((await t.brain.send(msg("5090 ones"), t.ctx)).text).toBe("smart answer\n-# via SMART · smart-m · quality");
    t.classifier.next = { bucket: "chat", confidence: 0.9, by: "zero-shot" };
    expect((await t.brain.send(msg("thanks, unrelated: how are you doing"), t.ctx)).text).toStartWith("fast answer");
  });

  test("a holding web member that fails doesn't move silently: Retry, or Answer with another model", async () => {
    const t = setup();
    t.classifier.next = { bucket: "agentic", confidence: 1 };
    await t.brain.send(msg("start the project"), t.ctx);
    t.web.fail = "site is down";
    const r = await t.brain.send(msg("now add tests"), t.ctx);
    expect(r.text).toStartWith("⚠️ Waymond couldn't answer: site is down");
    expect(r.choices).toEqual(["Retry", "Answer with another model"]);
    expect(t.smart.calls.length + t.fast.calls.length).toBe(0);

    const released = await t.brain.send(msg("Answer with another model"), t.ctx);
    expect(released.text).toStartWith("smart answer");
    expect(t.smart.calls[0].messages.at(-1)!.content).toBe("now add tests");
    expect(t.chats.bound("chan", "free")!.model).toBeNull();
  });

  test("a holding member out of quota is benched until its reset, and the chat is offered to one that does the same work", async () => {
    const agy = fakeWeb("antigravity");
    const oc = fakeWeb("opencode");
    const t = setup({}, [agy, oc]);
    t.classifier.next = { bucket: "local", confidence: 1 };
    expect((await t.brain.send(msg("check my disk space"), t.ctx)).text).toStartWith("web did:");
    agy.send = async () => {
      throw new QuotaReachedError("Antigravity", Date.now() + 3 * 3_600_000);
    };
    const r = await t.brain.send(msg("and the biggest folders?"), t.ctx);
    expect(r.text).toStartWith("⚠️ Antigravity is out of its free allowance (back in ~3h)");
    // Retrying won't help: no Retry button.
    expect(r.choices).toEqual(["Hand this to Opencode", "Answer with another model"]);
    expect((await t.brain.status!()).join("\n")).toMatch(/Antigravity\*\* — cooling 3h \(out of quota\)/);

    const handed = await t.brain.send(msg("Hand this to Opencode"), t.ctx);
    expect(handed.text).toStartWith("web did:");
    expect(oc.got.at(-1)!.content).toEndWith("and the biggest folders?");
    expect(t.chats.bound("chan", "free")!.model).toBe("opencode");
  });

  test("a media brain out of one kind (music) is benched for that kind only, and a text model's answer says why", async () => {
    const gem = { ...fakeWeb("gemini-web"), label: "Gemini web" };
    const t = setup({ buckets: { media: ["gemini-web", "fast"], chat: ["fast"] } }, [gem]);
    let calls = 0;
    gem.send = async (m) => {
      calls++;
      if (/song/.test(m.content)) throw new QuotaReachedError("Gemini web", undefined, "I can create more music as soon as your limit resets.", "music");
      return { text: "here's your cat", files: [{ name: "cat.png", data: new Uint8Array([1]) }] };
    };
    t.classifier.next = { bucket: "media", confidence: 0.95 };
    const r = await t.brain.send(msg("make me a song about robot hands"), t.ctx);
    expect(r.text).toBe("fast answer\n-# Gemini web is out of its free music allowance for now — answered by FAST, which can't make files or use tools.");
    // The next song doesn't try Gemini again, and still says why.
    const again = await t.brain.send(msg("ok another song then", { chatKey: "chan2" }), t.ctx);
    expect(calls).toBe(1);
    expect(again.text).toEndWith("-# Gemini web is out of its free music allowance for now — answered by FAST, which can't make files or use tools.");
    // A picture still goes to Gemini.
    const pic = await t.brain.send(msg("draw me a picture of a cat", { chatKey: "chan3" }), t.ctx);
    expect(pic.text).toStartWith("here's your cat");
    expect(calls).toBe(2);
    // Gemini now holds chan3: a song there is refused in place, with no Retry.
    const held = await t.brain.send(msg("now a song about it", { chatKey: "chan3" }), t.ctx);
    expect(held.text).toStartWith("⚠️ Gemini web is out of its free music allowance");
    expect(held.text).toContain("It still answers everything else.");
    expect(held.choices).toEqual(["Answer with another model"]);
  });

  test("a member's work record goes in the transcript, so the model after a hand-back knows what changed", async () => {
    const agy = fakeWeb("antigravity");
    agy.send = async () => ({ text: "fixed the test", record: "[changed: app.ts · did: ran `npm test`]" });
    const t = setup({}, [agy]);
    t.classifier.next = { bucket: "local", confidence: 1 };
    const r = await t.brain.send(msg("fix my failing test"), t.ctx);
    expect(r.text).not.toContain("changed:");
    const chat = t.chats.bound("chan", "free")!;
    expect(t.transcript.live(chat.id).at(-1)!.content).toBe("fixed the test\n[changed: app.ts · did: ran `npm test`]");
  });

  test("media goes by what's asked: a song only to brains that make music, a picture to any that draws, configured or not", async () => {
    const { registerBrain, unregisterBrain } = await import("@choomfie/shared");
    const gem = { ...fakeWeb("gemini-web"), label: "Gemini web", capabilities: ["image-gen", "music-gen"] as const };
    const drawer = { ...fakeWeb("drawer"), capabilities: ["image-gen"] as const };
    gem.send = async (m) => {
      if (/song/.test(m.content)) throw new QuotaReachedError("Gemini web", undefined, "music limit", "music");
      throw new QuotaReachedError("Gemini web");
    };
    let drew = 0;
    drawer.send = async () => (drew++, { text: "drawn", files: [{ name: "cat.png", data: new Uint8Array([1]) }] });
    registerBrain(gem as never);
    registerBrain(drawer as never);
    try {
      const t = setup({}, [gem as never, drawer as never]);
      t.classifier.next = { bucket: "media", confidence: 0.95 };
      const song = await t.brain.send(msg("make me a song"), t.ctx);
      expect(song.text).toContain("Gemini web is out of its free music allowance");
      expect(drew).toBe(0);
      const pic = await t.brain.send(msg("draw a cat", { chatKey: "chan2" }), t.ctx);
      expect(pic.text).toStartWith("drawn");
      expect(drew).toBe(1);
    } finally {
      unregisterBrain("gemini-web");
      unregisterBrain("drawer");
    }
  });

  test("a chat held by Waymond: a song goes to a brain that makes music, once, and the chat stays with Waymond", async () => {
    const { registerBrain, unregisterBrain } = await import("@choomfie/shared");
    const gem = { ...fakeWeb("gemini-web"), label: "Gemini web", capabilities: ["image-gen", "music-gen"] as const };
    gem.send = async () => ({ text: "here's your song", files: [{ name: "song.mp4", data: new Uint8Array([1]) }] });
    registerBrain(gem as never);
    try {
      const t = setup({ footer: false }, [gem as never]);
      Object.assign(t.web, { capabilities: ["agentic", "image-gen"] });
      t.classifier.next = { bucket: "agentic", confidence: 0.95 };
      await t.brain.send(msg("build me a site"), t.ctx);
      expect(t.web.got).toHaveLength(1);
      t.classifier.next = { bucket: "media", confidence: 0.95 };
      const song = await t.brain.send(msg("can i get a song about my cat"), t.ctx);
      expect(song.text).toStartWith("here's your song");
      expect(song.text).toContain("Waymond holds this chat but can't make music, so Gemini web took this one");
      expect(song.choices).toEqual(["Back to auto"]);
      expect(t.web.got).toHaveLength(1);
      // Still Waymond's chat: the next message goes there without classifying.
      t.classifier.next = { bucket: "chat", confidence: 0.95 };
      await t.brain.send(msg("now deploy the site"), t.ctx);
      expect(t.web.got).toHaveLength(2);
      // A picture Waymond can make stays with Waymond.
      await t.brain.send(msg("draw a logo for the site"), t.ctx);
      expect(t.web.got).toHaveLength(3);
    } finally {
      unregisterBrain("gemini-web");
    }
  });

  test("held by Waymond, Gemini out of music: a text model answers and says what was tried", async () => {
    const { registerBrain, unregisterBrain } = await import("@choomfie/shared");
    const gem = { ...fakeWeb("gemini-web"), label: "Gemini web", capabilities: ["music-gen"] as const };
    gem.send = async () => {
      throw new QuotaReachedError("Gemini web", undefined, "music limit", "music");
    };
    registerBrain(gem as never);
    try {
      const t = setup({ footer: false }, [gem as never]);
      Object.assign(t.web, { capabilities: ["agentic"] });
      t.classifier.next = { bucket: "agentic", confidence: 0.95 };
      await t.brain.send(msg("build me a site"), t.ctx);
      t.classifier.next = { bucket: "media", confidence: 0.95 };
      const song = await t.brain.send(msg("make a song about it"), t.ctx);
      expect(t.web.got).toHaveLength(1);
      expect(song.text).toContain("Waymond holds this chat but can't make music");
      expect(song.text).toContain("tried first: Gemini web is out of its free music allowance");
    } finally {
      unregisterBrain("gemini-web");
    }
  });

  test("mid-chat, every brain that can do the work is offered, a button each", async () => {
    const { registerBrain, unregisterBrain } = await import("@choomfie/shared");
    const other = { ...fakeWeb("builder"), capabilities: ["agentic"] as const };
    registerBrain(other as never);
    try {
      const t = setup({}, [other as never]);
      await t.brain.send(msg("hey there"), t.ctx);
      t.classifier.next = { bucket: "agentic", confidence: 0.9 };
      const r = await t.brain.send(msg("build me a site"), t.ctx);
      expect(r.choices).toEqual(["Hand this to Waymond", "Hand this to Builder"]);
    } finally {
      unregisterBrain("builder");
    }
  });

  test("a model asked for one message (delegate's model) answers it, then auto again", async () => {
    const t = setup();
    expect((await t.brain.send(msg("summarize this please", { meta: { role: "owner", model: "smart" } }), t.ctx)).text).toStartWith("smart answer");
    expect((await t.brain.send(msg("thanks a lot"), t.ctx)).text).toStartWith("fast answer");
  });

  test("/model pins an API model; if it can't answer, another does and the reply says so", async () => {
    const t = setup();
    const chat = t.chats.current("chan", "free");
    t.chats.setModel!(chat.id, "smart");
    expect((await t.brain.send(msg("hello you"), t.ctx)).text).toBe("smart answer\n-# via SMART · smart-m · pinned");
    t.health.cool("smart#1", 60_000, "rate_limit");
    expect((await t.brain.send(msg("again"), t.ctx)).text).toBe("fast answer\n-# SMART couldn't answer — FAST did.");
    const ids = t.brain.models!().map((m) => m.id);
    expect(ids.slice(0, 2)).toEqual(["auto", "waymond"]);
    expect(ids).toContain("smart:smart-m");
  });

  test("modes are the web member's own work modes; a member mode pins it and sets its chat's mode", async () => {
    const t = setup();
    const ids = t.brain.modes!.map((m) => m.id);
    expect(ids).toEqual(["code", "cad"]);
    expect(t.brain.modes!.find((m) => m.id === "code")).toMatchObject({ repo: true, description: "Waymond: code mode" });

    const freeChat = t.chats.current("chan", "free");
    t.chats.setMode!(freeChat.id, "cad");
    await t.brain.send(msg("design a bracket"), t.ctx);
    expect(t.web.got.length).toBe(1);
    expect(t.chats.bound("chan", "waymond")!.mode).toBe("cad");
  });

  test("/compact folds the older half now", async () => {
    const t = setup({ summaryTargets: ["fast"] });
    expect(await t.brain.compact!("chan")).toBe("Nothing to compact here yet.");
    for (const m of ["one two three", "four five six"]) await t.brain.send(msg(m), t.ctx);
    expect(await t.brain.compact!("chan")).toStartWith("Summarized");
    expect(t.transcript.summary(t.chats.bound("chan", "free")!.id)!.text).toBe("fast answer");
  });

  test("reset starts fresh member chats; approvals go to the member that asked", async () => {
    const t = setup();
    t.classifier.next = { bucket: "agentic", confidence: 1 };
    await t.brain.send(msg("do the thing"), t.ctx);
    expect(await t.brain.resolveApproval!("chan", "a1", true)).toBe("ok");
    expect(t.web.approvals).toEqual(["a1"]);
    const before = t.chats.bound("chan", "waymond")!.id;
    await t.brain.reset!("chan");
    expect(t.chats.bound("chan", "waymond")!.id).not.toBe(before);
    expect(t.web.resets).toBe(1);
  });

  test("status lists providers, brain members, missing keys, recent routes", async () => {
    const t = setup();
    await t.brain.send(msg("hello there you"), t.ctx);
    const s = (await t.brain.status!()).join("\n");
    expect(s).toContain("**FAST** — ready");
    expect(s).toContain("**Waymond** — ready");
    expect(s).toContain("No key: NVIDIA NIM");
    expect(s).toContain("chat → FAST");
  });
});

describe("config", () => {
  test("defaults, overrides, @bucket refs, bad values dropped with warnings", () => {
    const warnings: string[] = [];
    const c = parseFreeConfig(
      { strategy: "fastest", buckets: { code: ["groq"], nonsense: ["x"] }, classifier: { suggestAt: 3, target: "groq:tiny" }, providers: { groq: { models: ["a"], limits: { rpm: 5, rpd: "x" } } } },
      (w) => warnings.push(w)
    );
    expect(c.strategy).toBe("smart");
    expect(c.buckets.find((b) => b.id === "code")!.targets).toEqual(["groq"]);
    // Unpinned buckets route by need, from the live model lists.
    expect(c.buckets.find((b) => b.id === "agentic")!.targets).toBeUndefined();
    expect(c.buckets.find((b) => b.id === "agentic")!.brains).toEqual(["waymond"]);
    expect(c.classifier.suggestAt).toBe(0.75);
    expect(c.classifier.targets![0]).toBe("groq:tiny");
    expect(c.providers.groq).toEqual({ models: ["a"], limits: { rpm: 5 } });
    expect(warnings.length).toBe(2);
    expect(expandTargets(["@a"], new Map([["a", ["@a", "x"]]]))).toEqual(["x"]);
  });

  test("setupFree: providers with keys become members, keyless free tiers too; a local server is opt-in", () => {
    const s = setupFree({}, { GROQ_API_KEY: "k", GEMINI_API_KEY: "g" }, new Health(), new Quota());
    expect([...s.members.keys()]).toEqual(["groq", "gemini", "kilo", "llm7"]);
    expect(s.unconfigured.map((u) => u.id)).toContain("openrouter");
    expect(s.unconfigured.map((u) => u.id)).not.toContain("ollama");
    const local = setupFree({ providers: { ollama: { enabled: true }, ovh: { enabled: true }, groq: { enabled: false }, kilo: { enabled: false } } }, { GROQ_API_KEY: "k" }, new Health(), new Quota());
    expect([...local.members.keys()]).toEqual(["llm7", "ovh", "ollama"]);
  });
});

describe("classifier setup", () => {
  test("embeddings stage on by default (sure at 0.8), off with false; eval set has a case per text bucket", async () => {
    const { parseFreeConfig } = await import("../config.ts");
    expect(parseFreeConfig({}).classifier.embeddings).toMatchObject({ model: "nomic-embed-text", sureAt: 0.8 });
    expect(parseFreeConfig({ classifier: { embeddings: false } }).classifier.embeddings).toBe(false);
    expect(parseFreeConfig({ classifier: { embeddings: { model: "mxbai-embed-large", sureAt: 0.6 } } }).classifier.embeddings).toMatchObject({ model: "mxbai-embed-large", sureAt: 0.6 });
    const on = setupFree({}, { GROQ_API_KEY: "k" }, new Health(), new Quota());
    expect(Object.keys(on.stages)).toEqual(["keywords", "embeddings", "zero-shot", "pipeline"]);
    const off = setupFree({ classifier: { embeddings: false, type: "keywords" } }, {}, new Health(), new Quota());
    expect(Object.keys(off.stages)).toEqual(["keywords", "pipeline"]);
    const { EVAL_SET } = await import("../eval-set.ts");
    const { BUCKETS } = await import("../buckets.ts");
    const examples = new Set(BUCKETS.flatMap((b) => b.examples ?? []));
    expect(EVAL_SET.filter((c) => examples.has(c.text))).toEqual([]);
    for (const b of BUCKETS.filter((b) => b.examples)) expect(EVAL_SET.some((c) => c.bucket === b.id)).toBe(true);
  });
});

describe("Try a bigger model", () => {
  test("offered under a small model's answer; the click redoes the message on the bigger one and replaces the exchange", async () => {
    const t = setup({ footer: false }, [], { fast: "fast-8b", smart: "smart-120b" });
    const r = await t.brain.send(msg("what's a good name for a cat"), t.ctx);
    expect(r.text).toBe("fast answer");
    expect(r.choices).toEqual(["Try a bigger model"]);
    const again = await t.brain.send(msg("Try a bigger model"), t.ctx);
    expect(again.text).toBe("smart answer");
    // The bigger model saw the question once, not the small model's answer.
    expect(t.smart.calls[0].messages.slice(1).map((m) => m.content)).toEqual(["what's a good name for a cat"]);
    expect(again.choices ?? []).not.toContain("Try a bigger model");
    const chat = t.chats.all.find((c) => c.brain === "free")!;
    expect(t.transcript.live(chat.id).map((x) => x.content)).toEqual(["what's a good name for a cat", "smart answer"]);
  });

  test("not offered when the answer came from the biggest ready model, or one you picked", async () => {
    const t = setup({ footer: false }, [], { fast: "fast-8b", smart: "smart-120b" });
    t.classifier.next = { bucket: "quality", confidence: 0.95 };
    expect((await t.brain.send(msg("compare two essays"), t.ctx)).choices ?? []).not.toContain("Try a bigger model");
    const pinned = await t.brain.send(msg("hello there friend", { meta: { role: "owner", user: "kev", model: "fast:fast-8b" } }), t.ctx);
    expect(pinned.text).toBe("fast answer");
    expect(pinned.choices ?? []).not.toContain("Try a bigger model");
  });
});

describe("modeForMember", () => {
  const waymond = { modes: ["auto", "chat", "code", "research"].map((id) => ({ id, label: id, description: id })) };
  test("questions get the light chat mode, research included (not the deep research mode)", () => {
    for (const bucket of ["chat", "quality", "research", "code"]) expect(modeForMember(waymond, { bucket }, null)).toBe("chat");
  });
  test("a job goes back to the member's default; /mode wins over everything", () => {
    expect(modeForMember(waymond, { bucket: "agentic" }, "chat")).toBeNull();
    expect(modeForMember(waymond, { bucket: "chat", pinnedMode: "code" }, null)).toBe("code");
  });
  test("no classification (a held chat) leaves the mode alone; a member without chat mode keeps its own", () => {
    expect(modeForMember(waymond, { bucket: "pinned" }, "chat")).toBe("chat");
    expect(modeForMember({ modes: [] }, { bucket: "research" }, null)).toBeNull();
  });
});
