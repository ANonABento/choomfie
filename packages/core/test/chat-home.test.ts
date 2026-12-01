import { describe, expect, test } from "bun:test";
import { chatHomeDir, legacyChatHomeDir } from "@choomfie/shared";

describe("chat home", () => {
  test("never under ~/.claude, where Claude Code would load ~/.claude/CLAUDE.md as project instructions", () => {
    expect(chatHomeDir("/Users/me/.claude/plugins/data/choomfie-inline", "/Users/me")).toBe("/Users/me/.local/share/choomfie/home");
  });

  test("a data dir elsewhere keeps its home inside it", () => {
    expect(chatHomeDir("/srv/choomfie", "/Users/me")).toBe("/srv/choomfie/home");
    expect(chatHomeDir("/Users/me/.claudette", "/Users/me")).toBe("/Users/me/.claudette/home");
  });

  test("the old home is still known, so chats created there keep resuming", () => {
    expect(legacyChatHomeDir("/Users/me/.claude/plugins/data/choomfie-inline")).toBe("/Users/me/.claude/plugins/data/choomfie-inline/home");
  });
});
