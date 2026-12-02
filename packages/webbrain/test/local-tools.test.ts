import { describe, expect, test } from "bun:test";
import { clipOutput, isCheck, isLookOnly, runCalls, withoutRunBlocks } from "../local-tools.ts";

describe("runCalls", () => {
  test("blocks marked #!run (marker inside the code) or with language run; others ignored", () => {
    expect(runCalls("```sh\n#!run\ndf -h\n```\n```python\nprint(1)\n```\n```run\nuptime\n```")).toEqual(["df -h", "uptime"]);
    expect(runCalls("Code snippet\ndf -h", [{ lang: "code", code: "#!run\ndf -h\n" }, { code: "ls" }])).toEqual(["df -h"]);
    expect(runCalls("no blocks here")).toEqual([]);
  });
});

describe("isLookOnly", () => {
  test("status commands and read-only git run without asking", () => {
    for (const c of ["df -h", "du -sh ~/Downloads", "cd ~/choomfie && git status", "git log --oneline -5", "ps aux | grep bun | head -5", "top -l 1 | head -12", "diskutil list", "pmset -g batt", "gh pr list"]) {
      expect([c, isLookOnly(c)]).toEqual([c, true]);
    }
  });

  test("changes, chaining tricks, file reads and secrets wait for the owner", () => {
    for (const c of [
      "git commit -am wip",
      "git push",
      "rm -rf ~/x",
      "df -h; rm x",
      "ls > out.txt",
      "ls $(whoami)",
      "ls `whoami`",
      "ls & sleep 1",
      "df || rm x",
      "cat ~/.zshrc",
      "grep KEY .env",
      "ls ~/.ssh",
      "echo $GITHUB_TOKEN | wc",
      "brew install x",
      "diskutil eraseDisk",
    ]) {
      expect([c, isLookOnly(c)]).toEqual([c, false]);
    }
  });
});

describe("withoutRunBlocks", () => {
  test("drops fenced #!run and ```run blocks, keeps other code", () => {
    const text = "Checking.\n\n```sh\n#!run\ndf -h\n```\n\n```run\nls\n```\n\nExample:\n```ts\nconst x = 1;\n```";
    expect(withoutRunBlocks(text)).toBe("Checking.\n\nExample:\n```ts\nconst x = 1;\n```");
  });
});

describe("isLookOnly: memory and kernel reads", () => {
  test("sysctl reads, memory_pressure bare; writes and pressure simulation ask", () => {
    expect(isLookOnly("sysctl hw.memsize && vm_stat && memory_pressure")).toBe(true);
    expect(isLookOnly("sysctl -n hw.ncpu")).toBe(true);
    expect(isLookOnly("sysctl -w kern.maxfiles=1")).toBe(false);
    expect(isLookOnly("sysctl kern.maxfiles=1")).toBe(false);
    expect(isLookOnly("memory_pressure -l critical")).toBe(false);
  });
});

describe("a repo's own checks", () => {
  test("tests, lint and type-checks run without asking; fixing, snapshot updates, installs and builds ask", () => {
    for (const c of ["cd ~/choomfie && bun test", "bun run lint", "bun run type-check", "npm test", "npx tsc --noEmit", "cargo test", "pytest -q", "python3 -m pytest tests/", "make check", "eslint .", "go test ./...", "gh pr diff 12", "git blame x.ts", "git tag"]) {
      expect([c, isLookOnly(c)]).toEqual([c, true]);
    }
    for (const c of ["bun test -u", "bun run lint --fix", "eslint . --fix", "ruff check --fix", "cargo clippy --fix", "make install", "bun install", "bun run deploy", "npm run build", "git tag -d v1", "bun test && rm -rf x"]) {
      expect([c, isLookOnly(c)]).toEqual([c, false]);
    }
  });

  test("a check keeps the end of its output, where the verdict is; a status command keeps the start", () => {
    expect(isCheck("cd ~/x && bun test")).toBe(true);
    expect(isCheck("git status")).toBe(false);
    const text = `${"a".repeat(50)}END`;
    expect(clipOutput("bun test", text, 10)).toBe("(43 earlier characters cut) …\naaaaaaaEND");
    expect(clipOutput("git log", text, 10)).toBe("aaaaaaaaaa\n… (43 more characters cut)");
  });
});
