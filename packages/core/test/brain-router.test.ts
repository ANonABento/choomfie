import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileBatches, type Brain } from "@choomfie/shared";
import {
  runningWork,
  chunkForDiscord,
  reviewable,
  decideRoute,
  dispatchToBrain,
  getPendingApproval,
  getTaskBoard,
  landingFor,
  planStatusNote,
  setPlanTaskStarter,
  loadTaskBoards,
  planTaskRepo,
  postBrainReply,
  resetTaskBoards,
  saveTaskBoards,
  takeLand,
  taskForThread,
  taskBoardRows,
  taskPrompt,
  takeChoices,
  resolveBrainId,
  type RouteInput,
} from "../lib/brain-router.ts";
import { ConfigManager } from "../lib/config.ts";
import { ChatStore } from "../lib/chats/store.ts";
import { Database } from "bun:sqlite";
import { takePatch } from "../lib/patch-pr.ts";
import { findSetting } from "../lib/settings.ts";

const fake = (id = "waymond", send: Brain["send"] = async (m) => ({ text: `echo ${m.content}` })): Brain => ({
  id,
  label: "Waymond",
  send,
});

function route(over: Partial<RouteInput> = {}) {
  const map: Record<string, string> = { brainchan: "waymond", ghost: "gone" };
  return decideRoute({
    channelId: "brainchan",
    isOwner: true,
    access: "owner",
    channelBrain: (id) => map[id],
    lookup: (id) => (id === "waymond" ? fake() : undefined),
    ...over,
  });
}

describe("decideRoute", () => {
  test("unset channels go to claude", () => {
    expect(route({ channelId: "plain" }).kind).toBe("claude");
  });

  test("owner reaches the channel's brain", () => {
    const r = route();
    expect(r.kind).toBe("brain");
  });

  test("non-owner gets claude under owner access, the brain under allowlist", () => {
    expect(route({ isOwner: false }).kind).toBe("claude");
    expect(route({ isOwner: false, access: "allowlist" }).kind).toBe("brain");
  });

  test("a configured but unloaded brain is reported, not silently swapped", () => {
    expect(route({ channelId: "ghost" })).toEqual({ kind: "unavailable", brainId: "gone" });
  });

  test("threads inherit the parent's brain unless set directly", () => {
    const map: Record<string, string> = { parent: "waymond", own: "other" };
    expect(resolveBrainId("thread", "parent", (id) => map[id])).toBe("waymond");
    expect(resolveBrainId("own", "parent", (id) => map[id])).toBe("other");
    expect(resolveBrainId("thread", null, (id) => map[id])).toBe("claude");
  });

  test("unset channels go to the default brain; an explicit claude override still wins", () => {
    expect(route({ channelId: "plain", defaultBrain: "waymond" }).kind).toBe("brain");
    const map: Record<string, string> = { brainchan: "claude" };
    expect(route({ channelBrain: (id) => map[id], defaultBrain: "waymond" }).kind).toBe("claude");
  });

  test("a default brain that isn't loaded falls back to claude", () => {
    expect(route({ channelId: "plain", defaultBrain: "gone" }).kind).toBe("claude");
  });
});

describe("chunkForDiscord", () => {
  test("keeps short text whole and splits long text under the limit", () => {
    expect(chunkForDiscord("hi")).toEqual(["hi"]);
    const long = Array.from({ length: 50 }, (_, i) => `line ${i} `.repeat(10)).join("\n");
    const chunks = chunkForDiscord(long, 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(500);
    expect(chunks.join("\n").replace(/\s+/g, " ")).toBe(long.replace(/\s+/g, " ").trim());
  });

  test("a lead-in line moves to the next chunk with its list", () => {
    const text = `${Array.from({ length: 12 }, (_, i) => `- point ${i} ${"x".repeat(30)}`).join("\n")}\nWhy it's a poor fit:\n${"- reason ".repeat(20)}`;
    const [first, second] = chunkForDiscord(text, 520);
    expect(first.trim().endsWith(":")).toBe(false);
    expect(second).toStartWith("Why it's a poor fit:");
  });

  test("a code block cut in two is closed and reopened", () => {
    const code = Array.from({ length: 60 }, (_, i) => `print(${i})`).join("\n");
    const chunks = chunkForDiscord(`Run this:\n\n\`\`\`python\n${code}\n\`\`\``, 400);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(400);
      expect((c.match(/^```/gm) ?? []).length % 2).toBe(0);
    }
    expect(chunks[1]).toStartWith("```python\n");
  });
});

describe("dispatchToBrain", () => {
  const msg = (content: string) => ({ chatKey: "c1", messageId: "m-" + content, content, meta: {}, filePaths: [] });

  test("replies in order, threaded to the source message", async () => {
    const sent: { content?: string; reply?: { messageReference: string } }[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const brain = fake("waymond", async (m) => {
      if (m.content === "first") await gate;
      return { text: `re ${m.content}` };
    });
    const channel = { send: async (o: (typeof sent)[number]) => void sent.push(o) };
    const a = dispatchToBrain({} as never, brain, channel, msg("first"));
    const b = dispatchToBrain({} as never, brain, channel, msg("second"));
    release();
    await Promise.all([a, b]);
    expect(sent.map((s) => s.content)).toEqual(["re first", "re second"]);
    expect(sent[0].reply?.messageReference).toBe("m-first");
  });

  test("a failing brain posts the reason instead of going silent", async () => {
    const sent: string[] = [];
    const brain = fake("waymond", async () => {
      throw new Error("login expired");
    });
    await dispatchToBrain({} as never, brain, { send: async (o: { content?: string }) => void sent.push(o.content!) }, msg("x"));
    expect(sent[0]).toContain("Waymond didn't answer: login expired");
  });
  test("a single run-now task switches the chat to its mode and is sent next, in the same place", async () => {
    const chats = new ChatStore(new Database(":memory:"));
    const chat = chats.current("t1", "waymond", "make a spacer");
    const seen: string[] = [];
    const brain = fake("waymond", async (m) => {
      seen.push(m.content);
      return seen.length === 1
        ? { text: "One spacer.", tasks: [{ n: 1, mode: "cad", title: "Spacer", spec: "Spacer — 10 mm" }], taskContext: "ctx", runNow: true }
        : { text: "Done: spacer.stl" };
    });
    const sent: string[] = [];
    const channel = { send: async (o: { content?: string }) => void sent.push(o.content ?? "") };
    await dispatchToBrain({ chats } as never, brain, channel, { ...msg("make a spacer"), chatKey: "t1" });
    for (let i = 0; i < 20 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(chats.get(chat.id)!.mode).toBe("cad");
    expect(seen[1]).toBe("Task 1 of a plan: Spacer — 10 mm\n\nctx");
    expect(sent.some((c) => c.includes("**cad** mode"))).toBe(true);
  });
});

describe("brain config", () => {
  test("channel brains and brainAccess persist, and claude clears the override", () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-cfg-"));
    const cfg = new ConfigManager(dir);
    expect(cfg.getBrainAccess()).toBe("owner");
    cfg.setChannelBrain("c1", "waymond");
    const setting = findSetting("brainAccess")!;
    expect(setting.write(cfg, "everyone").ok).toBe(false);
    expect(setting.write(cfg, "allowlist")).toEqual({ ok: true, value: "allowlist" });

    const reloaded = new ConfigManager(dir);
    expect(reloaded.getChannelBrain("c1")).toBe("waymond");
    expect(reloaded.getBrainAccess()).toBe("allowlist");
    reloaded.setChannelBrain("c1", undefined);
    expect(reloaded.getConfig().brainChannels).toBeUndefined();
    expect(setting.write(reloaded, "default")).toEqual({ ok: true, value: "owner" });
  });

  test("defaultBrain takes claude or a loaded brain, and claude clears it", () => {
    const cfg = new ConfigManager(mkdtempSync(join(tmpdir(), "brain-cfg-")));
    const setting = findSetting("defaultBrain")!;
    expect(cfg.getDefaultBrain()).toBe("claude");
    expect(setting.write(cfg, "nope").ok).toBe(false);
    expect(setting.write(cfg, "claude")).toEqual({ ok: true, value: "claude" });
    expect(cfg.getConfig().defaultBrain).toBeUndefined();
  });
});

describe("quick-reply buttons", () => {
  test("choices ride on the last chunk and can be taken once", async () => {
    const sent: { content?: string; components?: unknown[] }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: `msg${sent.length}` }) };
    await postBrainReply(channel, "waymond", "c1", { text: "Pizza or tacos?", choices: ["Pizza", "Tacos"] }, "src");
    expect(sent).toHaveLength(1);
    const row = (sent[0].components![0] as { toJSON(): { components: { custom_id: string; label: string }[] } }).toJSON();
    expect(row.components.map((c) => [c.custom_id, c.label])).toEqual([
      ["brain:choice:0", "Pizza"],
      ["brain:choice:1", "Tacos"],
    ]);
    expect(takeChoices("msg1")).toEqual({ brainId: "waymond", chatKey: "c1", choices: ["Pizza", "Tacos"] });
    expect(takeChoices("msg1")).toBeUndefined();
  });

  test("long labels are trimmed to Discord's 80 characters and rows hold 5", async () => {
    const sent: { components?: unknown[] }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: "m" }) };
    const choices = Array.from({ length: 7 }, (_, i) => `option ${i} ` + "x".repeat(100));
    await postBrainReply(channel, "waymond", "c1", { text: "pick", choices });
    const rows = sent[0].components!.map((r) => (r as { toJSON(): { components: { label: string }[] } }).toJSON());
    expect(rows.map((r) => r.components.length)).toEqual([5, 2]);
    for (const r of rows) for (const c of r.components) expect(c.label.length).toBeLessThanOrEqual(80);
  });
});

describe("files", () => {
  test("ride on the last chunk as attachments; files alone still get a message", async () => {
    const sent: { content?: string; files?: { attachment: Buffer; name: string }[] }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: "m" }) };
    const file = { name: "card.png", data: new Uint8Array([1, 2, 3]) };
    await postBrainReply(channel, "waymond", "c1", { text: "a\n\n" + "x".repeat(2500), files: [file] });
    expect(sent.map((m) => m.files?.length ?? 0)).toEqual([0, 1]);
    expect(sent[1].files![0]).toEqual({ attachment: Buffer.from([1, 2, 3]), name: "card.png" });

    sent.length = 0;
    await postBrainReply(channel, "waymond", "c1", { text: "", files: [file] });
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toBe("");
  });

  test("a file over Discord's limit that can't be shrunk is left out with a note, not a refused message", async () => {
    const sent: { content?: string; files?: { attachment: Buffer; name: string }[] }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: "m" }) };
    const huge = { name: "dump.zip", data: new Uint8Array(11 * 1024 * 1024) };
    const ok = { name: "card.png", data: new Uint8Array([1]) };
    await postBrainReply(channel, "gemini-web", "c1", { text: "here", files: [huge, ok] });
    expect(sent.flatMap((m) => m.files?.map((f) => f.name) ?? [])).toEqual(["card.png"]);
    expect(sent[0].content).toContain("-# dump.zip is too big for Discord (11.0 MB)");
  });

  test("more than one message holds goes on in messages of their own — five 3 MB portraits all arrive", async () => {
    const sent: { content?: string; files?: { attachment: Buffer; name: string }[] }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: "m" }) };
    const big = (name: string) => ({ name, data: new Uint8Array(3 * 1024 * 1024) });
    const files = ["seshat", "hathor", "hetepheres", "bastet", "cleopatra"].map((n) => big(`${n}.png`));
    await postBrainReply(channel, "waymond", "c1", { text: "I made the 5 portraits.", files });
    expect(sent.map((m) => m.files?.map((f) => f.name) ?? [])).toEqual([
      ["seshat.png", "hathor.png", "hetepheres.png"],
      ["bastet.png", "cleopatra.png"],
    ]);
    expect(sent[0].content).toBe("I made the 5 portraits.");
  });

  test("batches: at most 10 files and ~10 MB a message, in order", () => {
    const small = Array.from({ length: 23 }, (_, i) => ({ name: `${i}`, data: new Uint8Array(10) }));
    expect(fileBatches(small).map((b) => b.length)).toEqual([10, 10, 3]);
    const sizes = [6, 6, 3, 9.5].map((mb) => ({ data: new Uint8Array(mb * 1024 * 1024) }));
    expect(fileBatches(sizes).map((b) => b.length)).toEqual([1, 2, 1]);
    expect(fileBatches([])).toEqual([]);
  });
});

describe("patches", () => {
  test("a reply with a .patch file and a repo line gets an Open draft PR button", async () => {
    const sent: { content?: string; components?: unknown[] }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: `p${sent.length}` }) };
    const file = { name: "fix.patch", data: new TextEncoder().encode("diff --git a/x b/x\n") };
    await postBrainReply(channel, "waymond", "c1", { text: "Fixed the split.\nrepo: owner/name", files: [file] });
    expect(sent).toHaveLength(2);
    expect(sent[1].content).toContain("owner/name");
    const ids = (sent[1].components![0] as { toJSON(): { components: { custom_id: string }[] } }).toJSON().components;
    expect(ids.map((c) => c.custom_id)).toEqual(["brain:pr"]);
    expect(takePatch("p2")).toMatchObject({ repo: "owner/name", title: "Fixed the split." });
    expect(takePatch("p2")).toBeUndefined(); // one use

    sent.length = 0;
    await postBrainReply(channel, "waymond", "c1", { text: "no repo line", files: [file] });
    expect(sent).toHaveLength(1);
  });
});

describe("task board", () => {
  test("a reply with tasks gets one button per task; started tasks become links to their thread", async () => {
    const sent: { content?: string; components?: unknown[] }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: `b${sent.length}` }) };
    const tasks = [
      { n: 1, mode: "cad", title: "Mount", spec: "Mount — plate" },
      { n: 2, mode: "code", title: "Driver", spec: "Driver — pwm" },
    ];
    await postBrainReply(channel, "waymond", "c1", { text: "Plan done.", tasks, taskContext: "see plan.md" });
    expect(sent).toHaveLength(2);
    const board = getTaskBoard("b2")!;
    expect(board).toMatchObject({ brainId: "waymond", context: "see plan.md" });
    const json = (rows: unknown[]) =>
      rows.flatMap((r) => (r as { toJSON(): { components: { custom_id?: string; url?: string; label: string }[] } }).toJSON().components);
    expect(json(sent[1].components!).map((c) => c.custom_id)).toEqual(["brain:task:0", "brain:task:1", "brain:taskall"]);
    board.states[0] = { kind: "running", url: "https://discord.com/channels/g/t" };
    const after = json(taskBoardRows(board));
    expect(after[0]).toMatchObject({ url: "https://discord.com/channels/g/t", label: "⏳ 1 · cad · Mount" });
    expect(after.map((c) => c.custom_id)).toEqual([undefined, "brain:task:1"]); // Run all needs 2+ idle
    expect(json(taskBoardRows({ ...board, states: [{ kind: "idle" }, { kind: "idle" }], busy: true })).map((c) => c.custom_id)).toEqual([
      "brain:task:0",
      "brain:task:1",
    ]);
    // A failed task can be retried, and counts toward running the rest in order.
    const failed = json(taskBoardRows({ ...board, states: [{ kind: "failed", url: "u" }, { kind: "idle" }] }));
    expect(failed.map((c) => c.custom_id)).toEqual(["brain:task:0", "brain:task:1", "brain:taskall"]);
    expect(failed[0].label).toContain("retry");
    expect(failed[2].label).toBe("▶ Run the remaining 2, in order");
  });

  test("a single task to run now posts no board; the brain switches mode and starts it", async () => {
    const sent: { content?: string; components?: unknown[] }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: `n${sent.length}` }) };
    const tasks = [{ n: 1, mode: "cad", title: "Spacer", spec: "Spacer — 10 mm" }];
    await postBrainReply(channel, "waymond", "c1", { text: "Making a spacer.", tasks, runNow: true });
    expect(sent).toHaveLength(1);
    expect(taskPrompt(tasks[0], "plan at x")).toBe("Task 1 of a plan: Spacer — 10 mm\n\nplan at x");
  });
});

describe("task boards survive a restart", () => {
  test("saved on change; a task the restart cut off comes back failed (retryable); old boards are dropped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boards-"));
    mkdirSync(join(dir, "meta"));
    loadTaskBoards(dir);
    const channel = { send: async () => ({ id: "board1" }) };
    const tasks = [
      { n: 1, mode: "code", title: "A", spec: "A — in me/r: x", repo: "me/r" },
      { n: 2, mode: "code", title: "B", spec: "B — y" },
    ];
    await postBrainReply(channel, "waymond", "chan", { text: "Plan.", tasks });
    const board = getTaskBoard("board1")!;
    expect(board.channelId).toBe("chan");
    board.states[0] = { kind: "running", url: "https://t/1" };
    board.threads = { thread1: 0 };
    board.plans = { "me/r": { repo: "me/r", branch: "plan/r-1", dir: "/x", created: true } };
    board.busy = true;
    saveTaskBoards();
    expect(JSON.parse(readFileSync(join(dir, "meta/task-boards.json"), "utf8")).board1.busy).toBeUndefined();

    loadTaskBoards(dir); // restart
    const back = getTaskBoard("board1")!;
    expect(back.states[0]).toEqual({ kind: "failed", url: "https://t/1" });
    expect(back.plans?.["me/r"].branch).toBe("plan/r-1");
    expect(taskForThread("thread1")).toMatchObject({ boardId: "board1", index: 0 });
    expect(planTaskRepo(back, 1)).toBe("me/r"); // the plan's one repo

    loadTaskBoards(dir, Date.now() + 31 * 24 * 3600_000);
    expect(getTaskBoard("board1")).toBeUndefined();
    resetTaskBoards();
  });

  test("a patch sent in a task thread after the task offers a commit to the plan's branch, not a PR", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boards-"));
    mkdirSync(join(dir, "meta"));
    loadTaskBoards(dir);
    const { registerBrain, unregisterBrain } = await import("@choomfie/shared");
    registerBrain({ id: "codebrain", label: "CodeBrain", send: async () => ({ text: "" }), modes: [{ id: "code", label: "Code", description: "", repo: true }] });
    let id = 0;
    const sent: { content?: string; components?: unknown[] }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: `m${++id}` }) };
    try {
      await postBrainReply(channel, "codebrain", "chan", { text: "Plan.", tasks: [{ n: 1, mode: "code", title: "A", spec: "A — in me/r: x", repo: "me/r" }] });
      getTaskBoard("m2")!.threads = { th: 0 };
      const patch = { name: "a.patch", data: new TextEncoder().encode("diff") };
      await postBrainReply(channel, "codebrain", "th", { text: "Done.\nrepo: me/r", files: [{ name: "wip.patch", data: new Uint8Array() }, patch] });
      const offer = sent.at(-1)!;
      expect(offer.content).toContain("task 1");
      expect(takeLand(`m${id}`)).toMatchObject({ boardId: "m2", index: 0, kind: "patch", files: [{ name: "a.patch" }] });
      expect(sent.some((m) => m.content?.includes("Open draft PR"))).toBe(false);
    } finally {
      unregisterBrain("codebrain");
      resetTaskBoards();
    }
  });
});

describe("what a plan task commits", () => {
  test("a repo mode commits its patch, a files mode its files, other modes or no repo nothing", async () => {
    const { registerBrain, unregisterBrain } = await import("@choomfie/shared");
    registerBrain({
      id: "planbrain",
      label: "PlanBrain",
      send: async () => ({ text: "" }),
      modes: [
        { id: "code", label: "Code", description: "", repo: true },
        { id: "cad", label: "CAD", description: "", files: "cad" },
        { id: "ask", label: "Ask", description: "" },
      ],
    });
    try {
      const f = (name: string) => ({ name, data: new Uint8Array() });
      const board = {
        brainId: "planbrain",
        tasks: [
          { n: 1, mode: "code", title: "A", spec: "", repo: "me/r" },
          { n: 2, mode: "cad", title: "B", spec: "" },
          { n: 3, mode: "ask", title: "C", spec: "" },
        ],
      };
      expect(landingFor(board, 0, [f("wip.patch"), f("a.patch")])).toEqual({ kind: "patch", files: [f("a.patch")] });
      expect(landingFor(board, 0, [f("a.png")])).toBeUndefined();
      expect(landingFor(board, 1, [f("m.scad"), f("m.stl"), f("x.patch")])).toEqual({ kind: "files", files: [f("m.scad"), f("m.stl")], folder: "cad" });
      expect(landingFor(board, 2, [f("m.scad")])).toBeUndefined();
      expect(landingFor({ ...board, tasks: board.tasks.map((t) => ({ ...t, repo: undefined })) }, 1, [f("m.scad")])).toBeUndefined();
    } finally {
      unregisterBrain("planbrain");
    }
  });
});

describe("a plan's own chat", () => {
  test("is told how its tasks went, and a new single job joins the plan instead of taking over the chat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boards-"));
    mkdirSync(join(dir, "meta"));
    loadTaskBoards(dir);
    const channel = { send: async () => ({ id: "pb1" }) };
    await postBrainReply(channel, "waymond", "planchat", {
      text: "Plan.",
      tasks: [
        { n: 1, mode: "code", title: "Scaffold", spec: "Scaffold — in me/cube: x", repo: "me/cube" },
        { n: 2, mode: "code", title: "Turning", spec: "Turning — y" },
      ],
    });
    const board = getTaskBoard("pb1")!;
    expect(planStatusNote("planchat")).toBeUndefined(); // nothing has run yet
    board.states = [{ kind: "done", url: "u1" }, { kind: "failed", url: "u2" }];
    board.plans = { "me/cube": { repo: "me/cube", branch: "plan/cube-1", dir: "/x", created: true, prUrl: "https://pr/2" } };
    const note = planStatusNote("planchat")!;
    expect(note).toContain("1. Scaffold [code] — done");
    expect(note).toContain("2. Turning [code] — failed");
    expect(note).toContain("me/cube (read it");
    expect(note).toContain("Choomfie waits for CI");
    expect(note).toContain("https://pr/2");

    const started: { boardId: string; index: number }[] = [];
    setPlanTaskStarter(async (_ctx, boardId, index) => (started.push({ boardId, index }), true));
    const seen: string[] = [];
    const brain = fake("waymond", async (m) => {
      seen.push(m.content);
      return { text: "Meshes.", tasks: [{ n: 1, mode: "code", title: "Meshes", spec: "Meshes — stickerless" }], runNow: true };
    });
    const sent: string[] = [];
    const chats = new ChatStore(new Database(":memory:"));
    const owner = { chatKey: "planchat", content: "make it stickerless", meta: { role: "owner", user_id: "u", user: "me" }, filePaths: [] };
    await dispatchToBrain({ chats } as never, brain, { send: async (o: { content?: string }) => void sent.push(o.content ?? "") }, owner);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen[0]).toContain("[Plan status, from Choomfie");
    expect(board.tasks.at(-1)).toMatchObject({ n: 3, title: "Meshes", repo: "me/cube" });
    expect(started).toEqual([{ boardId: "pb1", index: 2 }]);
    expect(sent.some((c) => c.includes("added to the plan as **task 3**"))).toBe(true);
    expect(sent.some((c) => c.includes("mode ·"))).toBe(false); // the planning chat kept its mode
    expect(chats.bound("planchat", "waymond")?.mode ?? null).toBeNull();

    // Someone else's message gets no status, and their job doesn't touch the plan.
    const plain: string[] = [];
    const other = fake("waymond", async (m) => (plain.push(m.content), { text: "ok" }));
    await dispatchToBrain({ chats } as never, other, { send: async () => {} }, { ...owner, meta: { role: "user" } });
    expect(plain[0]).not.toContain("Plan status");
    expect(board.tasks).toHaveLength(3);
    setPlanTaskStarter(async () => false);
    resetTaskBoards();
  });
});

describe("approval cards", () => {
  test("each approval is its own message with approve/decline buttons, tracked until resolved", async () => {
    const sent: { content?: string; embeds?: unknown[]; components?: unknown[] }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: `m${sent.length}` }) };
    const approval = { id: "offer-1", title: "RedTeam · New message", detail: "Bridge test", approveLabel: "Send", declineLabel: "Not now" };
    await postBrainReply(channel, "waymond", "c1", { text: "Drafted it.", approvals: [approval] });
    expect(sent).toHaveLength(2);
    const buttons = (sent[1].components![0] as { toJSON(): { components: { custom_id: string; label: string }[] } })
      .toJSON()
      .components.map((c) => [c.custom_id, c.label]);
    expect(buttons).toEqual([
      ["brain:approval:yes", "Send"],
      ["brain:approval:no", "Not now"],
    ]);
    expect(getPendingApproval("m2")).toEqual({ brainId: "waymond", chatKey: "c1", approval });
  });

  test("an approval-only reply doesn't post a stray '(no reply)'", async () => {
    const sent: { content?: string }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: `m${sent.length}` }) };
    await postBrainReply(channel, "waymond", "c1", {
      text: "",
      approvals: [{ id: "x", title: "t", detail: "d", approveLabel: "Send", declineLabel: "No" }],
    });
    expect(sent).toHaveLength(1);
  });
});

describe("brain output never pings", () => {
  test("replies, approvals and errors all go out with mentions disabled", async () => {
    const sent: { allowedMentions?: { parse: unknown[] } }[] = [];
    const channel = { send: async (o: (typeof sent)[number]) => (sent.push(o), { id: `m${sent.length}` }) };
    await postBrainReply(channel, "waymond", "c1", {
      text: "@everyone <@&123> hi",
      approvals: [{ id: "x", title: "t", detail: "@everyone", approveLabel: "Send", declineLabel: "No" }],
    });
    await dispatchToBrain({} as never, fake("waymond", async () => { throw new Error("@everyone boom"); }), channel, {
      chatKey: "c9", messageId: "m", content: "x", meta: {}, filePaths: [],
    });
    expect(sent).toHaveLength(3);
    for (const s of sent) expect(s.allowedMentions?.parse).toEqual([]);
  });
});

describe("/clear and /compact follow the channel's brain", () => {
  async function run(command: "clear" | "compact", channelBrain: string | undefined, reset = true, cwd: string | null = null) {
    const { commands, registerBrain, unregisterBrain } = await import("@choomfie/shared");
    await import("../lib/handlers/session-commands.ts");
    const resets: string[] = [];
    registerBrain({ id: "testbrain", label: "TestBrain", send: async () => ({ text: "" }), ...(reset ? { reset: async (k: string) => void resets.push(k) } : {}) });
    const replies: { content?: string; embeds?: unknown[] }[] = [];
    const interaction = {
      channelId: "chan1",
      channel: { isThread: () => false },
      user: { id: "owner" },
      options: { getString: (name: string) => (name === "cwd" ? cwd : null) },
      reply: async (o: (typeof replies)[number]) => void replies.push(o),
    };
    const { Database } = await import("bun:sqlite");
    const { ChatStore } = await import("../lib/chats/store.ts");
    const chats = new ChatStore(new Database(":memory:"));
    const before = chats.current("chan1", "testbrain", "old chat");
    const ctx = {
      ownerUserId: "owner",
      DATA_DIR: "/nonexistent-choomfie-test",
      chats,
      config: { getChannelBrain: (id: string) => (id === "chan1" ? channelBrain : undefined), getDefaultBrain: () => "claude" },
    };
    try {
      await commands.get(command)!.handler(interaction as never, ctx as never);
    } finally {
      unregisterBrain("testbrain");
    }
    return { replies, resets, chats, before };
  }

  test("/clear in a brain channel starts a new chat for this channel only, keeping the old one", async () => {
    const { replies, resets, chats, before } = await run("clear", "testbrain");
    expect(resets).toEqual(["chan1"]);
    expect(JSON.stringify(replies[0].embeds)).toContain("New TestBrain chat");
    const now = chats.bound("chan1", "testbrain");
    expect(now?.id).not.toBe(before.id);
    expect(chats.get(before.id)).not.toBeNull();
  });

  test("/clear works for a brain without a reset hook", async () => {
    const { replies, chats, before } = await run("clear", "testbrain", false);
    expect(JSON.stringify(replies[0].embeds)).toContain("New TestBrain chat");
    expect(chats.bound("chan1", "testbrain")?.id).not.toBe(before.id);
  });

  test("/clear cwd: is refused in a brain channel, changing nothing", async () => {
    const { replies, resets, chats, before } = await run("clear", "testbrain", true, "~/x");
    expect(replies[0].content).toContain("only apply to Claude chats");
    expect(resets).toEqual([]);
    expect(chats.bound("chan1", "testbrain")?.id).toBe(before.id);
  });

  test("/compact in a brain channel explains instead of touching Claude", async () => {
    const { replies, resets } = await run("compact", "testbrain");
    expect(resets).toEqual([]);
    expect(replies[0].content).toContain("manages its own context");
  });

  test("Claude channels keep the daemon behaviour (foreground notice here)", async () => {
    const { replies } = await run("clear", undefined);
    expect(replies[0].content).toContain("foreground mode");
  });
});

describe("a plan's review", () => {
  const ids = (rows: ReturnType<typeof taskBoardRows>) =>
    rows.flatMap((r) => r.toJSON().components.map((c) => ("custom_id" in c ? c.custom_id : "url" in c ? "link" : "")));
  const pb = { repo: "me/cube", branch: "plan/cube-1", dir: "/x", created: false, prUrl: "https://pr/1" };

  test("🔎 Review shows once every task landed on a plan branch, and not while one runs or a review is going", () => {
    const board = {
      tasks: [
        { n: 1, mode: "code", title: "A", spec: "a" },
        { n: 2, mode: "code", title: "B", spec: "b" },
      ],
      states: [{ kind: "done" as const, url: "https://d/u" }, { kind: "idle" as const }],
      plans: { "me/cube": pb },
    };
    expect(reviewable(board)).toBe(false);
    expect(ids(taskBoardRows(board))).not.toContain("brain:review");
    board.states[1] = { kind: "done", url: "https://d/u2" } as never;
    expect(reviewable(board)).toBe(true);
    expect(ids(taskBoardRows(board))).toContain("brain:review");
    expect(reviewable({ ...board, plans: {} })).toBe(false); // nothing to review (research only)
    expect(reviewable({ ...board, reviews: { "me/cube": { status: "fixing", round: 1 } } })).toBe(false);
    expect(reviewable({ ...board, reviews: { "me/cube": { status: "stuck", round: 2 } } })).toBe(true); // the owner can go again
  });

  test("a new task list in the plan's chat keeps the plan's branch; a review a restart cut off can be started again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boards-"));
    mkdirSync(join(dir, "meta"));
    loadTaskBoards(dir);
    let id = 0;
    const channel = { send: async (o: { components?: unknown[] }) => ({ id: o.components ? `rb${++id}` : "text" }) };
    await postBrainReply(channel, "waymond", "rchat", { text: "Plan.", tasks: [{ n: 1, mode: "code", title: "A", spec: "a — in me/cube", repo: "me/cube" }] });
    const first = getTaskBoard("rb1")!;
    first.plans = { "me/cube": pb };
    first.states = [{ kind: "done", url: "https://d/u" }];
    first.reviews = { "me/cube": { status: "reviewing", round: 0 } };
    saveTaskBoards();
    expect(runningWork()).toEqual(["1 plan review going"]);
    await postBrainReply(channel, "waymond", "rchat", { text: "Two more.", tasks: [{ n: 1, mode: "code", title: "B", spec: "b" }] });
    expect(getTaskBoard("rb2")!.plans).toEqual({ "me/cube": pb });
    // Another chat starts its own plan.
    await postBrainReply(channel, "waymond", "otherchat", { text: "Plan.", tasks: [{ n: 1, mode: "code", title: "C", spec: "c" }] });
    expect(getTaskBoard("rb3")!.plans).toBeUndefined();

    loadTaskBoards(dir);
    expect(getTaskBoard("rb1")!.reviews!["me/cube"].status).toBe("stuck");
    expect(runningWork()).toEqual([]);
    resetTaskBoards();
  });
});

