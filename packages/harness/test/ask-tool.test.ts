import { afterAll, describe, expect, test } from "bun:test";
import type { AskRequest } from "@choomfie/shared";
import { handleAsk, openAskRun, stopAskEndpoint } from "../ask-tool.ts";

afterAll(() => stopAskEndpoint());

const post = (token: string, body: unknown) =>
  new Request("http://127.0.0.1/ask", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });

describe("ask_brain for harnesses", () => {
  test("a run's token asks another brain in the run's own conversation, at its depth, with a model if given", async () => {
    const run = openAskRun({ self: "antigravity", from: "Antigravity", conversation: "ask:antigravity:chat-1", depth: 0 });
    const token = run.server.env.find((e) => e.name === "CHOOMFIE_ASK_TOKEN")!.value;
    const seen: AskRequest[] = [];
    const ask = async (r: AskRequest) => (seen.push(r), { label: "Free brain", text: "a summary", files: ["/tmp/x.png"] });
    const res = await handleAsk(post(token, { to: "free", task: "summarize", model: "groq" }), ask);
    expect(await res.json()).toEqual({ text: "Free brain: a summary\n\nFiles it made (saved on this computer):\n/tmp/x.png" });
    expect(seen).toEqual([{ to: "free", task: "summarize", conversation: "ask:antigravity:chat-1", from: "Antigravity", depth: 0, model: "groq" }]);

    expect((await handleAsk(post(token, { to: "antigravity", task: "x" }), ask)).status).toBe(400); // not itself
    expect((await handleAsk(post(token, { to: "free" }), ask)).status).toBe(400);
    run.close();
    expect((await handleAsk(post(token, { to: "free", task: "x" }), ask)).status).toBe(401); // the run ended
  });

  test("a brain that refuses (too deep, unknown) comes back as the tool's error, not a crash", async () => {
    const run = openAskRun({ self: "opencode", from: "OpenCode", conversation: "c", depth: 2 });
    const token = run.server.env.find((e) => e.name === "CHOOMFIE_ASK_TOKEN")!.value;
    const res = await handleAsk(post(token, { to: "free", task: "x" }), async () => Promise.reject(new Error("that's 2 hand-offs deep already")));
    expect(await res.json()).toEqual({ error: "that's 2 hand-offs deep already" });
    run.close();
  });

  test("the stdio server the CLI starts: this bun, the relay script, and the run's env", () => {
    const run = openAskRun({ self: "opencode", from: "OpenCode", conversation: "c", depth: 0 });
    expect(run.server.command).toBe(process.execPath);
    expect(run.server.args[0]).toEndWith("ask-server.ts");
    expect(run.server.env.map((e) => e.name).sort()).toEqual(["CHOOMFIE_ASK_BRAINS", "CHOOMFIE_ASK_TOKEN", "CHOOMFIE_ASK_URL"]);
    run.close();
  });
});
