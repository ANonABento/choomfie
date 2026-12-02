import { beforeAll, describe, expect, test } from "bun:test";
import { getCommandDefs } from "@choomfie/shared";
import { registerAllHandlers } from "../lib/interactions.ts";
import { CHECK_MARK, checkPrompt, footer, pickChecked, pickChecker, sendBackText, type ThreadMessage } from "../lib/handlers/check-command.ts";

beforeAll(async () => {
  await registerAllHandlers();
});

const msg = (id: string, content: string, bot = true, author = bot ? "Choomfie" : "owner"): ThreadMessage => ({ id, author, bot, content });

describe("/check", () => {
  test("the checker: a leading brain id picks it, otherwise free; never Claude", () => {
    const known = ["claude", "free", "gemini-web", "waymond"];
    expect(pickChecker("gemini-web does this fit?", null, known)).toEqual({ brain: "gemini-web", ask: "does this fit?" });
    expect(pickChecker("Gemini-web: does this fit?", null, known)).toEqual({ brain: "gemini-web", ask: "does this fit?" });
    expect(pickChecker("does this fit?", null, known)).toEqual({ brain: "free", ask: "does this fit?" });
    expect(pickChecker("claude is this right", null, known)).toEqual({ brain: "free", ask: "claude is this right" });
    expect(pickChecker("gemini-web hmm", "waymond", known)).toEqual({ brain: "waymond", ask: "gemini-web hmm" });
    expect(pickChecker("", null, known)).toEqual({ brain: "free", ask: "" });
  });

  test("checks the thread brain's latest answer, skipping earlier checks, with a long answer's parts joined", () => {
    // newest first, as Discord returns them
    const messages = [
      msg("6", `looks fine\n${CHECK_MARK} · Free · this thread stays on Waymond`),
      msg("5", "part 2 of the plan"),
      msg("4", "part 1 of the plan"),
      msg("3", "make me a plan", false),
      msg("2", "earlier answer"),
      msg("1", "hi", false),
    ];
    const { checked, before } = pickChecked(messages);
    expect(checked?.content).toBe("part 1 of the plan\npart 2 of the plan");
    expect(checked?.id).toBe("5");
    expect(before.map((m) => m.id)).toEqual(["1", "2", "3"]);
    expect(pickChecked([msg("1", "hello", false)]).checked).toBeUndefined();
  });

  test("the checker's prompt: what came before, the answer, the plan's tasks, and the owner's question — status lines left out", () => {
    const p = checkPrompt({
      threadBrain: "Waymond",
      checked: "Use a rail.\n-# via Waymond · auto",
      before: [msg("1", "make a gripper", false, "kevin")],
      tasks: ["[cad] Jaw", "[code] Driver"],
      ask: "does this fit?",
    });
    expect(p).toContain("kevin: make a gripper");
    expect(p).toContain("<<<\nUse a rail.\n>>>");
    expect(p).not.toContain("-# via");
    expect(p).toContain("1. [cad] Jaw");
    expect(p).toEndWith("The owner asks: does this fit?");
    expect(checkPrompt({ threadBrain: "Waymond", checked: "x", before: [], ask: "" })).toContain("Say plainly if it's fine");
  });

  test("the footer marks a check (so the next /check skips it), and Send passes the notes on", () => {
    expect(footer("Gemini web", "Waymond", "flash")).toBe(`${CHECK_MARK} · Gemini web (flash) · this thread stays on Waymond`);
    expect(sendBackText("Free", "swap tasks 4 and 6")).toContain("Another agent (Free) checked your last answer");
  });

  test("registered: /check with its options, and the Check with… menu", () => {
    const defs = getCommandDefs() as { name: string; options?: { name: string }[] }[];
    expect(defs.find((c) => c.name === "check")?.options?.map((o) => o.name)).toEqual(["ask", "brain", "model", "private"]);
    expect(defs.some((c) => c.name === "Check with…")).toBe(true);
  });
});
