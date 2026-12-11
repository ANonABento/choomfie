import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { parseTaskList } from "@choomfie/shared";
import {
  chatUrl,
  continueIn,
  conversationFromReplies,
  conversationInThread,
  parsePlace,
  threadIdFromUrl,
  hasWaitingCard,
  answerState,
  lateMessages,
  openOffers,
  parseMessages,
  parseTurn,
  replyFor,
  absoluteLinks,
  parseWorkspaceFile,
  workspaceFileUrl,
  workspaceLinks,
  appActionDetail,
  appActionUrl,
  parseAppAction,
  artifactFileName,
  artifactRefs,
  parseArtifact,
  standaloneHtml,
} from "../../../plugins/waymond/api.ts";
import { withFiles } from "../../../plugins/waymond/adapter.ts";
import { continueAfterToolCap, planContext, stripNarration, TOOLS_REF, toolUrl, WAYMOND_MODES } from "../../../plugins/waymond/modes.ts";
import type { Page } from "@choomfie/webbrain";
import { framePrompt, originalName, toApproval } from "../../../plugins/waymond/index.ts";
import { attachmentNames } from "@choomfie/webbrain";

// Shapes as observed from app.ambition.inc on 2026-11-04.
const turn = (over: Record<string, unknown> = {}) => ({
  active: false,
  unanswered: false,
  job_id: "j",
  source_user_message_id: "u2",
  progress: {
    tools: [
      { tool: "search", type: "t", label: "Searching the web", status: "running" },
      { tool: "read", type: "t", label: "Reading", status: "done" },
    ],
    intent: "Looking into it",
    actions: [],
    content: "",
  },
  phase: "answer",
  progress_at: "2026-11-04 20:00:00",
  ...over,
});

describe("waymond api parsing", () => {
  test("parseTurn reads state and running tools only", () => {
    const t = parseTurn(turn({ active: true }));
    expect(t).toMatchObject({ active: true, sourceUserMessageId: "u2", intent: "Looking into it" });
    expect(t.running).toEqual(["Searching the web"]);
    expect(parseTurn(null)).toEqual({ active: false, running: [] } as never);
  });

  test("done only once our new message has an answer and Waymond is idle", () => {
    const before = parseMessages([
      { id: "u1", role: "user", content: "old" },
      { id: "a1", role: "assistant", content: "old answer" },
    ]);
    const base = new Set(before.map((m) => m.id));
    // Just sent: our message not visible yet.
    expect(answerState(before, base, false, false).done).toBe(false);
    const sent = [...before, ...parseMessages([{ id: "u2", role: "user", content: "new" }])];
    // Idle before the job started, no answer yet: not done.
    expect(answerState(sent, base, false, false).done).toBe(false);
    // Working.
    expect(answerState(sent, base, true, true).done).toBe(false);
    const answered = [...sent, ...parseMessages([{ id: "a2", role: "assistant", content: "OK" }])];
    // Fast answer we never saw as active (the observed case).
    expect(answerState(answered, base, false, false)).toMatchObject({ done: true, reply: "OK" });
    // Finished with tool actions only.
    expect(answerState(sent, base, false, true)).toMatchObject({ done: true, reply: "" });
  });

  test("idle turn after completion carries no source id (observed)", () => {
    expect(parseTurn({ active: false, unanswered: false })).toEqual({ active: false, running: [] } as never);
  });

  test("replyFor collects the answer to one message, not the next one", () => {
    const msgs = parseMessages([
      { id: "u1", role: "user", content: "first" },
      { id: "a1", role: "assistant", content: "answer one" },
      { id: "u2", role: "user", content: "second" },
      { id: "a2", role: "assistant", content: "part A" },
      { id: "a3", role: "assistant", content: "part B" },
      { id: "u3", role: "user", content: "third" },
    ]);
    expect(replyFor(msgs, "u2")).toBe("part A\n\npart B");
    expect(replyFor(msgs, "u1")).toBe("answer one");
    // Unknown id → trailing run after the last user message (none here).
    expect(replyFor(msgs, "missing")).toBe("");
    expect(replyFor(msgs.slice(0, 5), "missing")).toBe("part A\n\npart B");
  });

  test("waiting cards are detected per conversation whatever the value shape", () => {
    expect(hasWaitingCard({ total: 0, conversations: {} }, "c")).toBe(false);
    expect(hasWaitingCard({ total: 1, conversations: { c: 1 } }, "c")).toBe(true);
    expect(hasWaitingCard({ total: 1, conversations: { c: [{ id: "x" }] } }, "c")).toBe(true);
    expect(hasWaitingCard({ total: 1, conversations: { other: 1 } }, "c")).toBe(false);
  });

});

describe("conversations as threads in the owner's space (observed 2026-12-11)", () => {
  const SPACE = "2db02f2d-abd8-497c-950c-5b763db81195";
  const CH = "bf057b74-7bf3-4ac9-9923-ab936736f489";
  const ROOT = "07273a17-042b-4d13-8a43-1068807dc30a";
  const CONV = "b47c45e2-b2c8-409e-9c6e-af15ebef0e9d";
  const place = (kind: string, over: Record<string, unknown> = {}) => ({
    kind,
    community_id: SPACE,
    channel_id: CH,
    thread_id: null,
    message_id: null,
    address: `/social/${SPACE}`,
    ...over,
  });

  test("a thread continues in place; a lone message starts a thread under it; the main box never", () => {
    expect(continueIn(parsePlace(place("thread", { thread_id: ROOT })))).toEqual({ communityId: SPACE, rootId: ROOT, same: true });
    expect(continueIn(parsePlace(place("message", { message_id: ROOT })))).toEqual({ communityId: SPACE, rootId: ROOT, same: false });
    // The room's main conversation is the owner's own: never typed into.
    expect(continueIn(parsePlace(place("top")))).toBeNull();
    expect(continueIn(parsePlace(null))).toBeNull();
    expect(continueIn(parsePlace(place("thread", { thread_id: "../x" })))).toBeNull();
    expect(parsePlace({ kind: "thread", community_id: "not-an-id" })).toBeNull();
  });

  test("the conversation behind a thread: from the list's places, or from a Waymond reply", () => {
    const list = [
      { id: "dec5dcb9-992d-4b62-bbf9-b5d93fb2e0dc", place: place("top") },
      { id: CONV, place: place("thread", { thread_id: ROOT }) },
    ];
    expect(conversationInThread(list, ROOT)).toBe(CONV);
    expect(conversationInThread(list, "7ace4f83-ccc6-4e14-8f02-63b0890067f4")).toBeNull();
    expect(conversationInThread({ error: "x" }, ROOT)).toBeNull();
    const replies = {
      messages: [
        { id: "u", sender: { username: "iab" }, waymond: null },
        { id: "w", sender: { username: "waymond" }, waymond: { conversation_id: CONV, tools: [] } },
      ],
    };
    expect(conversationFromReplies(replies)).toBe(CONV);
    expect(conversationFromReplies({ messages: [] })).toBeNull();
  });

  test("the thread a page shows, after a send or when opened", () => {
    expect(threadIdFromUrl(`https://app.ambition.inc/social/${SPACE}?main=thread:${ROOT}`)).toBe(ROOT);
    expect(threadIdFromUrl(`https://app.ambition.inc/social/${SPACE}?thread=${ROOT}`)).toBe(ROOT);
    expect(threadIdFromUrl(`https://app.ambition.inc/social/${SPACE}?thread=new&in=chat`)).toBeNull();
    expect(threadIdFromUrl("not a url")).toBeNull();
  });

  test("links still go through /chat/<id>, which redirects to the thread", () => {
    expect(chatUrl(CONV)).toBe(`https://app.ambition.inc/chat/${CONV}`);
  });
});

describe("quick replies and background jobs (observed 2026-11-04)", () => {
  const observed = parseMessages([
    { id: "u1", role: "user", content: "pizza or tacos?", tool_calls: null },
    {
      id: "a1",
      role: "assistant",
      content: "Pizza or tacos?",
      tool_calls: [{ tool: "offer_replies", status: "completed", data: { options: ["I’ll go with pizza", "I’m choosing tacos"] } }],
    },
    { id: "u2", role: "user", content: "research the Raspberry Pi", tool_calls: null },
    {
      id: "a2",
      role: "assistant",
      content: "I've started researching…",
      tool_calls: [{ tool: "start_task", status: "completed", data: { research_job_id: "j" } }],
    },
  ]);

  test("offer_replies options are surfaced as choices", () => {
    const st = answerState(observed.slice(0, 2), new Set(), false, false);
    expect(st.options).toEqual(["I’ll go with pizza", "I’m choosing tacos"]);
    expect(st.background).toBe(false);
  });

  test("start_task marks the answer as continuing in the background", () => {
    const st = answerState(observed, new Set(["u1", "a1"]), false, false);
    expect(st).toMatchObject({ done: true, background: true, lastMessageId: "a2" });
  });

  test("late results: everything Waymond posted after the watermark that wasn't delivered", () => {
    const later = [...observed, ...parseMessages([
      { id: "u3", role: "user", content: "thanks" },
      { id: "a4", role: "assistant", content: "np" },
      // Background result landing after the newer exchange.
      { id: "a5", role: "assistant", content: "Here is the report." },
    ])];
    expect(lateMessages(later, "a2", new Set(["a4"])).map((m) => m.id)).toEqual(["a5"]);
    expect(lateMessages(later, "a2", new Set(["a4", "a5"]))).toEqual([]);
    expect(lateMessages(later, "unknown")).toEqual([]); // never re-post the window
  });
});

describe("framePrompt", () => {
  test("owner messages pass through; others are labelled", () => {
    expect(framePrompt("hi", { role: "owner" })).toBe("hi");
    expect(framePrompt("hi", { role: "user", user: "alex" })).toBe("[Discord message from alex]\nhi");
  });

  test("inbox prefixes are stripped from attachment names", () => {
    expect(originalName("/x/inbox/1793824118401_ab12cd_photo.png")).toBe("photo.png");
    expect(originalName("/x/inbox/plain.txt")).toBe("plain.txt");
  });

  test("same-named attachments in one message stay separate files", () => {
    const paths = ["1_aa_image.png", "2_bb_image.png", "3_cc_IMAGE.png", "4_dd_notes", "5_ee_notes", "6_ff_photo.jpg"].map((n) => `/x/inbox/${n}`);
    expect(attachmentNames(paths)).toEqual(["image.png", "image (2).png", "IMAGE (3).png", "notes", "notes (2)", "photo.jpg"]);
  });
});

describe("artifacts (observed 2026-11-08)", () => {
  test("refs in the text are found once each, with titles", () => {
    const id = "56435411-0102-4e35-84c0-243ec7a609ae";
    const text = `Sim:\n\n[[ref:artifact:${id}|RS3M twin — web sim]]\n\nagain [[ref:artifact:${id}|RS3M twin — web sim]]`;
    expect(artifactRefs(text)).toEqual([{ token: `[[ref:artifact:${id}|RS3M twin — web sim]]`, id, title: "RS3M twin — web sim" }]);
    expect(artifactRefs("[[ref:artifact:nope|x]]")).toEqual([]);
  });

  test("an html artifact becomes a page that loads the viewer's libraries itself", () => {
    const a = parseArtifact({ id: "x", kind: "html", title: "Sim", document: "<!doctype html><html><head><style></style></head><body></body></html>", media_url: null, meta: { libs: ["three", "katex"] } })!;
    const html = standaloneHtml(a);
    expect(html).toContain('<head><script src="https://app.ambition.inc/vendor/three/three.global.js"></script>');
    expect(html).toContain('<link rel="stylesheet" href="https://app.ambition.inc/vendor/katex/katex.min.css">');
    expect(standaloneHtml({ ...a, libs: [], document: "<p>hi</p>" })).toBe("<p>hi</p>");
    expect(standaloneHtml({ ...a, libs: ["d3"], document: "<p>hi</p>" })).toStartWith('<script src="https://app.ambition.inc/vendor/d3/d3.min.js">');
    expect(parseArtifact({ title: "no kind" })).toBeNull();
    expect(artifactFileName("RS3M twin — stickerless web sim", "html")).toBe("RS3M-twin-stickerless-web-sim.html");
    expect(artifactFileName("///", "png")).toBe("artifact.png");
  });
});

describe("app actions (propose_app_action observed 2026-11-08)", () => {
  const msg = {
    id: "m1",
    role: "assistant",
    content: "The fix is in a card waiting for you to approve.",
    tool_calls: [
      {
        tool: "propose_app_action",
        status: "completed",
        data: { tool_name: "Create or update file contents", tier: "ask", app: "github", action_id: "af5f", summary: "Fix the workflow" },
      },
      { tool: "offer_replies", status: "completed", data: { options: ["I approved it"] } },
    ],
  };

  test("a proposed app action becomes an approval, approved through app-actions", () => {
    const [o] = parseMessages([msg])[0].offers;
    expect(o).toMatchObject({ id: "app:af5f", title: "Fix the workflow", subtitle: "github · Create or update file contents", primary: "Approve" });
    expect(openOffers(parseMessages([msg]))).toHaveLength(1);
    expect(appActionUrl("af5f", "approve")).toEndWith("/api/waymond/app-actions/af5f/approve");
  });

  test("its preview lists the arguments, cutting a whole file short", () => {
    const a = parseAppAction({
      status: "pending",
      tier: "ask_twice",
      toolkit: "github",
      tool_name: "Create or update file contents",
      summary: "s",
      arguments: { repo: "BentoSite", content: "x\n".repeat(500) },
    })!;
    const d = appActionDetail(a);
    expect(d).toStartWith("⚠️ Can't be undone.");
    expect(d).toContain("**repo:** BentoSite");
    expect(d).toContain("(1000 chars)");
    expect(parseAppAction({ nope: 1 })).toBeNull();
  });
});

describe("approval cards (offer_post observed 2026-11-04)", () => {
  const card = (status: string) => ({
    id: "a9",
    role: "assistant",
    content: "I've drafted a one-line post for RedTeam.",
    tool_calls: [
      {
        tool: "offer_post",
        status: "completed",
        data: {
          offer: {
            kind: "post",
            title: "RedTeam",
            detail: "Bridge test, please ignore.",
            status,
            primary: "Send",
            offer_id: "offer-1",
            subtitle: "New message",
            image_url: null,
            secondary: "Not now",
          },
        },
      },
      { tool: "offer_replies", status: "completed", data: { options: [] } },
    ],
  });

  test("open offers become approvals with Ambition's own button labels", () => {
    const msgs = parseMessages([{ id: "u", role: "user", content: "go" }, card("open")]);
    const st = answerState(msgs, new Set(), false, false);
    expect(st.offers).toHaveLength(1);
    expect(toApproval(st.offers[0])).toEqual({
      id: "offer-1",
      title: "RedTeam · New message",
      detail: "Bridge test, please ignore.",
      approveLabel: "Send",
      declineLabel: "Not now",
    });
  });

  test("declined or sent offers are not offered again", () => {
    expect(openOffers(parseMessages([card("declined")]))).toEqual([]);
    expect(openOffers(parseMessages([card("sent")]))).toEqual([]);
  });
});

describe("settling (race observed 2026-11-04)", () => {
  test("an answer isn't settled until its tool calls are attached", () => {
    const base = new Set<string>();
    const early = parseMessages([
      { id: "u", role: "user", content: "cats or dogs?", tool_calls: null },
      { id: "a", role: "assistant", content: "Cats or dogs?", tool_calls: null },
    ]);
    expect(answerState(early, base, false, false)).toMatchObject({ done: true, settled: false, options: [] });
    const late = parseMessages([
      { id: "u", role: "user", content: "cats or dogs?", tool_calls: null },
      {
        id: "a",
        role: "assistant",
        content: "Cats or dogs?",
        tool_calls: [{ tool: "offer_replies", status: "completed", data: { options: ["Cats", "Dogs"] } }],
      },
    ]);
    expect(answerState(late, base, false, false)).toMatchObject({ done: true, settled: true, options: ["Cats", "Dogs"] });
  });
});

describe("workspace files (link shape observed 2026-11-06)", () => {
  const OWNER = "00000000-0000-0000-0000-000000000001";
  const link = (path: string) => `/chat?workspace=${encodeURIComponent(path)}&owner=${OWNER}`;
  const text =
    `**[Card v12, preview](${link("cards/v12/card.png")})** · **[Print PDF](${link("cards/v12/card.pdf")})**\n` +
    `Again: [preview](${link("cards/v12/card.png")}), elsewhere: [site](https://example.com/a)`;

  test("finds each workspace file once, in order; leaves other links alone", () => {
    expect(workspaceLinks(text)).toEqual([
      { path: "cards/v12/card.png", owner: OWNER },
      { path: "cards/v12/card.pdf", owner: OWNER },
    ]);
    // The room's form of the same link (2026-12).
    expect(workspaceLinks(`[zip](/social/2db02f2d-abd8-497c-950c-5b763db81195?workspace=plans%2Fa.zip&owner=${OWNER})`)).toEqual([
      { path: "plans/a.zip", owner: OWNER },
    ]);
    expect(workspaceLinks("[profile](/social/x?person=%40waymond)")).toEqual([]);
    expect(workspaceFileUrl({ path: "a b/c.png", owner: null })).toBe(
      "https://api-production.ambition.inc/api/waymond/workspace/file?path=a%20b%2Fc.png"
    );
  });

  test("app-relative links become absolute; absolute ones are untouched", () => {
    const out = absoluteLinks(text);
    expect(out).toContain(`(https://app.ambition.inc${link("cards/v12/card.png")})`);
    expect(out).toContain("(https://example.com/a)");
    expect(out).not.toMatch(/\]\(\//);
  });

  test("workspace/file: bytes only from the app's own download route, else inline text", () => {
    expect(parseWorkspaceFile({ download_url: "/api/waymond/workspace/download?t=1", mime_type: "image/png" })).toEqual({
      downloadUrl: "https://api-production.ambition.inc/api/waymond/workspace/download?t=1",
    });
    expect(parseWorkspaceFile({ download_url: "https://evil.example/x" })).toBeNull();
    expect(parseWorkspaceFile({ content: "print(1)", mime_type: "text/x-python" })).toEqual({ content: "print(1)" });
    expect(parseWorkspaceFile(null)).toBeNull();
  });

  test("withFiles: fetches what it can, attaches under the file's name, never fails the answer", async () => {
    const files: Record<string, unknown> = {
      "cards/v12/card.png": { download_url: "/api/waymond/workspace/download?f=png" },
      "cards/v12/card.pdf": { download_url: "/api/waymond/workspace/download?f=pdf" },
      "cards/make.py": { content: "print(1)" },
    };
    // pageFetch passes [url, init]; pageFetchBytes passes [url, maxBytes].
    const page = {
      evaluate: async (_fn: unknown, [url, arg]: [string, unknown]) => {
        if (typeof arg === "number") return url.endsWith("f=png") ? Buffer.from([9, 9]).toString("base64") : null;
        const path = new URL(url).searchParams.get("path")!;
        return path in files ? { status: 200, json: files[path] } : { status: 404, errorText: "nope" };
      },
    } as unknown as Page;
    const out = await withFiles(page, `${text}\n[script](${link("cards/make.py")}) [gone](${link("missing.png")})`);
    expect(out.files.map((f) => [f.name, [...f.data]])).toEqual([
      ["card.png", [9, 9]],
      ["make.py", [...new TextEncoder().encode("print(1)")]],
    ]);
    expect(out.text).toContain("(https://app.ambition.inc/chat?workspace=");
  });
});

describe("modes", () => {
  test("ids are /mode-safe and unique; every frame says what to hand back", () => {
    const ids = WAYMOND_MODES.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of WAYMOND_MODES) {
      expect(m.id).toMatch(/^[a-z0-9]+$/);
      expect(m.frame).toMatch(/Reply with|End every reply|task list/);
      expect(m.frame.length).toBeLessThan(3000); // rides on every message
    }
    expect(WAYMOND_MODES.find((m) => m.id === "code")!.frame).toContain("repo: <owner>/<name>");
  });

  test("research reads a plan's repo but commits nothing (reports stay in the workspace) and plans can hand it tasks", () => {
    const research = WAYMOND_MODES.find((m) => m.id === "research")!;
    expect(research).toMatchObject({ readsRepo: true });
    expect(research.files).toBeUndefined();
    expect(research.frame).toContain("research/<short-name>/report.md");
    expect(WAYMOND_MODES.find((m) => m.id === "plan")!.frame).toContain("research (");
    // A turn that stops on narration carries on; the finished reply (with its report link) doesn't.
    expect(continueAfterToolCap("Need more sources on licences.", "research")).toContain("mid-task");
    expect(continueAfterToolCap("Answer: use X.\n[report.md](/chat?workspace=research%2Fx%2Freport.md&owner=o)", "research")).toBeNull();
    // A short review that ends on its verdict is finished, not cut off.
    expect(continueAfterToolCap("Checks pass, rules followed.\n**Verdict:** clean", "review")).toBeNull();
    expect(continueAfterToolCap("Reading the diff now.", "review")).toContain("mid-task");
  });

  test("a turn Ambition cut off at its tool limit is continued (observed 2026-11-08)", () => {
    const cut = "Patches not applied by setup; apply manually.Read the code.\n\n_(Stopping after several tool calls - please re-ask if you want to continue.)_";
    expect(continueAfterToolCap(cut)).toContain("continue");
    expect(continueAfterToolCap("Added contact mode. All tests pass.")).toBeNull();
    // A work mode's turn that ended on its own narration carries on; a real answer, a question, or chat doesn't.
    expect(continueAfterToolCap("Output truncated; need params and mjcf.", "code")).toContain("mid-task");
    expect(continueAfterToolCap("Output truncated; need params and mjcf.", "ask")).toBeNull();
    expect(continueAfterToolCap("Output truncated; need params and mjcf.")).toBeNull();
    expect(continueAfterToolCap("Which repo should this go in?", "code")).toBeNull();
    expect(continueAfterToolCap("Done.\n\nrepo: a/b\n```\nPASS\n```", "code")).toBeNull();
    expect(continueAfterToolCap("[part.step](/chat?workspace=x%2Fpart.step&owner=o)", "cad")).toBeNull();
  });

  test("stripNarration drops notes glued onto the answer, and leaves normal text alone", () => {
    expect(stripNarration("No git; download tarball.No node/bun present. Let me look.I fixed `x`.\n\nMore."))
      .toBe("I fixed `x`.\n\nMore.");
    expect(stripNarration("Nested quotes; retry.```\n 22 pass\n```")).toBe("```\n 22 pass\n```");
    expect(stripNarration("Checked the sources.**Stall current:** about 360 mA")).toBe("**Stall current:** about 360 mA");
    expect(stripNarration("Short answer: **~360 mA.** TowerPro doesn't say.")).toBe("Short answer: **~360 mA.** TowerPro doesn't say.");
    const normal = "I fixed it. Tests pass.\nSee README.md for details.";
    expect(stripNarration(normal)).toBe(normal);
  });
});

describe("sandbox tools", () => {
  const tools = ["swe.sh", "cad_check.py"];
  const repo = join(import.meta.dir, "../../..");

  test("frames fetch tools that exist, pinned to TOOLS_REF", () => {
    const frames = WAYMOND_MODES.map((m) => m.frame).join("\n");
    for (const f of tools) {
      expect(existsSync(join(import.meta.dir, "../../../plugins/waymond/tools", f))).toBe(true);
      expect(frames).toContain(toolUrl(f));
    }
    expect(TOOLS_REF).toMatch(/^[0-9a-f]{40}$/);
  });

  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo });
  const hasPin = git("cat-file", "-e", `${TOOLS_REF}^{commit}`).exitCode === 0;
  const shallow = git("rev-parse", "--is-shallow-repository").stdout.toString().trim() === "true";

  test.skipIf(shallow && !hasPin && !process.env.CI)("TOOLS_REF has the same tools as this checkout (bump it when tools/ changes)", () => {
    if (!hasPin) throw new Error(`Waymond tools pin ${TOOLS_REF} is missing from the checkout`);
    for (const f of tools) {
      const path = `plugins/waymond/tools/${f}`;
      const pinned = git("show", `${TOOLS_REF}:${path}`);
      expect(pinned.exitCode).toBe(0);
      expect(pinned.stdout.toString()).toBe(readFileSync(join(repo, path), "utf8"));
    }
  });
});

describe("plan mode", () => {
  test("its example task line parses, and every mode it offers exists", () => {
    const plan = WAYMOND_MODES.find((m) => m.id === "plan")!;
    expect(plan.tasks).toBe(true);
    const ids = WAYMOND_MODES.map((m) => m.id);
    const example = plan.frame.split("\n").find((l) => /^1\. \[/.test(l))!;
    expect(parseTaskList(`Tasks\n${example}`, ids)).toEqual([
      expect.objectContaining({ n: 1, mode: "cad", title: "Motor mount" }),
    ]);
    for (const named of plan.frame.match(/\b(code|debug|cad|3d|research|plan) \(/g) ?? []) expect(ids).toContain(named.split(" ")[0]);
  });

  test("planContext points tasks at the plan file in the workspace", () => {
    const answer = "Plan: [plan.md](https://app.ambition.inc/chat?workspace=plans%2Farm%2Fplan.md&owner=u1)\nTasks\n1. [cad] x";
    expect(planContext(answer)).toContain("plans/arm/plan.md");
    expect(planContext("[stl](https://app.ambition.inc/chat?workspace=cad%2Fa.stl&owner=u1)")).toBeUndefined();
  });
});
