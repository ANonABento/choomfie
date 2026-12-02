/**
 * Local tools for web brains: a site's model can't run anything on this Mac,
 * so it asks in text and the kit runs it. The model writes a code block whose
 * first line is `#!run`:
 *
 *     ```sh
 *     #!run
 *     df -h
 *     ```
 *
 * The marker is inside the code because sites render markdown and drop a
 * block's language (Gemini shows any unknown one as "Code snippet"); a block
 * whose language survives as `run` counts too.
 *
 * and the kit runs the command (zsh, from the home folder), sends the output
 * back as the next message, and repeats until the model answers in plain text.
 *
 * Owner only, and only for adapters that opt in (`localTools`). A command
 * that only looks at things (`df`, `git status`, …, no redirects or chaining
 * beyond `&&` and `|`) runs at once; anything else (a commit, a push, a
 * write, an unknown program) waits for the owner's Approve button. Whatever a
 * command prints goes to the site, so anything touching secrets is never
 * auto-run.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";

export const RUN_LANG = "run";
/** Commands per reply; the rest are ignored (and the model is told). */
export const MAX_CALLS = 3;
/** Rounds of run → output → answer in one message, before the kit stops and says so. */
export const MAX_STEPS = 6;
const OUTPUT_CHARS = 6_000;
const TIMEOUT_MS = 60_000;
/** A test suite takes longer than a status command. */
const CHECK_TIMEOUT_MS = 5 * 60_000;

export function toolGuide(): string {
  return [
    "[This chat is relayed from Discord by a bot running on the owner's Mac (macOS, zsh). The bot runs shell commands for you:",
    "you don't need shell access yourself, and you shouldn't tell the owner to run commands. When a request needs this Mac (disk space, files, git, …), ask the bot.",
    "To run one, put it in a code block whose FIRST LINE is exactly `#!run`, then the command:",
    "```sh",
    "#!run",
    "df -h",
    "```",
    `Up to ${MAX_CALLS} blocks per reply. Commands run from the home folder (use \`cd path && …\`). The output comes back as the next message; then answer the owner.`,
    "Commands that only look at things (status, git log/diff, gh pr view) and a repo's own checks (its tests, lint, type-check) run right away; anything that changes something (commit, push, writing files, installing, --fix) waits for the owner to approve it.",
    "Only run commands when the request needs this Mac; otherwise just answer. Never print secrets (keys, tokens, .env files).]",
  ].join("\n");
}

/**
 * Asking another brain: a block whose first line is `#!ask <id>`, then the
 * task. The kit hands it over (`askBrain`, depth-limited) and sends the answer
 * back as the next message, like a command's output. `who` is the directory of
 * brains it can ask ("free (Free): vision, long-context; waymond (…): …").
 */
export function askGuide(who: string): string {
  return [
    "[You can also ask another AI the bot runs, for what it does better (making images or music, cloud builds) or a cheap draft:",
    "a code block whose FIRST LINE is `#!ask <id>`, then the task, self-contained (it doesn't see this chat):",
    "```",
    "#!ask free",
    "Summarize this in three bullets: …",
    "```",
    `Who's there: ${who}. Its answer (and any files) comes back as the next message.]`,
  ].join("\n");
}

const ASK_MARKER = /^\s*#!\s*ask\s+([\w-]+)[^\S\n]*(?:\n|$)/i;

/** The asks a reply makes: `{ to, task }` per `#!ask <id>` block. */
export function askCalls(text: string, blocks?: CodeBlock[]): { to: string; task: string }[] {
  return (blocks ?? fencedBlocks(text))
    .map((b) => ASK_MARKER.exec(b.code) && { to: ASK_MARKER.exec(b.code)![1].toLowerCase(), task: b.code.replace(ASK_MARKER, "").trim() })
    .filter((a): a is { to: string; task: string } => !!a && !!a.task);
}

/** The message that hands the answers back to the site. */
export function askResultsPrompt(results: { to: string; label?: string; text?: string; files?: string[]; error?: string }[]): string {
  const parts = results.map((r) =>
    r.error
      ? `[${r.to} couldn't answer: ${r.error}]`
      : `[Answer from ${r.label ?? r.to}:]\n${r.text || "(no text)"}${r.files?.length ? `\n[It made ${r.files.length} file(s); they're attached to your reply for the owner: ${r.files.map((f) => f.split("/").pop()).join(", ")}]` : ""}`
  );
  return `${parts.join("\n\n")}\n\n[Now answer the owner.]`;
}

/** A one-line reminder for later messages in the same conversation. */
export const TOOL_REMINDER = "[The bot can still run commands on the owner's Mac for you: a code block whose first line is #!run.]";

export interface CodeBlock {
  lang?: string;
  code: string;
}

/** ```run blocks in markdown text. */
export function fencedBlocks(text: string): CodeBlock[] {
  const out: CodeBlock[] = [];
  for (const m of text.matchAll(/```([\w-]*)[^\n]*\n([\s\S]*?)```/g)) out.push({ lang: m[1] || undefined, code: m[2] });
  return out;
}

const MARKER = /^\s*#!\s*run\s*(?:\n|$)/i;

/** The commands a reply asks for, from the adapter's code blocks or the reply's fences. */
export function runCalls(text: string, blocks?: CodeBlock[]): string[] {
  return (blocks ?? fencedBlocks(text))
    .filter((b) => b.lang?.toLowerCase() === RUN_LANG || MARKER.test(b.code))
    .map((b) => b.code.replace(MARKER, "").trim())
    .filter(Boolean);
}

/**
 * The answer as Discord should see it: fenced `#!run` blocks taken out (the
 * Run card and the "ran on this Mac" line already show the command). Only
 * fenced blocks: an adapter that wants this returns its text with fences.
 */
export function withoutRunBlocks(text: string): string {
  return text
    .replace(/```([\w-]*)[^\n]*\n([\s\S]*?)```/g, (block, lang: string, code: string) => (lang.toLowerCase() === RUN_LANG || MARKER.test(code) || ASK_MARKER.test(code) ? "" : block))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * A repo's own checks: tests, lint, type-check. Unlike the rest they run the
 * repo's code, but only code already on this Mac (a site can't write files
 * without a Run card), and they change nothing but caches. Anything that
 * rewrites files is left out: `--fix`, snapshot updates (`-u`), formatters
 * that write.
 */
const NO_WRITE = "(?!.*(?:--fix|--write|\\s-u\\b|--update))";
const script = "(test|lint|check|typecheck|type-check|tsc)";
const CHECKS: Record<string, RegExp> = {
  bun: new RegExp(`^${NO_WRITE}(test\\b|run ${script}\\b|x tsc --noEmit\\b)`),
  npm: new RegExp(`^${NO_WRITE}(test\\b|t\\b|run ${script}\\b)`),
  pnpm: new RegExp(`^${NO_WRITE}(test\\b|run ${script}\\b|${script}\\b)`),
  yarn: new RegExp(`^${NO_WRITE}(test\\b|run ${script}\\b|${script}\\b)`),
  npx: new RegExp(`^${NO_WRITE}tsc --noEmit\\b`),
  tsc: /^--noEmit\b/,
  eslint: new RegExp(`^${NO_WRITE}`),
  ruff: new RegExp(`^${NO_WRITE}check\\b`),
  pytest: new RegExp(`^${NO_WRITE}`),
  python: new RegExp(`^${NO_WRITE}-m pytest\\b`),
  python3: new RegExp(`^${NO_WRITE}-m pytest\\b`),
  cargo: /^(test|check|clippy)\b(?!.*--fix)|^fmt --check\b/,
  go: /^(test|vet)\b/,
  make: /^(test|check|lint)\s*$/,
};

/** Some step of it is one of the repo checks (tests, lint, type-check): longer timeout, and the end of the output kept. */
export function isCheck(cmd: string): boolean {
  return cmd.split(/&&|\|/).some((step) => {
    const [prog, ...rest] = step.trim().split(/\s+/);
    return !!CHECKS[prog]?.test(rest.join(" "));
  });
}

/** Programs that only look, and for the ones with subcommands, which subcommands. */
const LOOK_ONLY: Record<string, RegExp | true> = {
  cd: true,
  pwd: true,
  ls: true,
  df: true,
  du: true,
  uptime: true,
  date: true,
  whoami: true,
  hostname: true,
  sw_vers: true,
  uname: true,
  ps: true,
  vm_stat: true,
  // Reading kernel values only: never `-w` or `name=value`.
  sysctl: /^(?!.*(?:-w|=))[\w.\s-]*$/,
  // Bare or -Q only: `-l`/`-p` simulate memory pressure.
  memory_pressure: /^(-Q)?\s*$/,
  nettop: /^-l\s*1\b/,
  pgrep: true,
  ioreg: /^-[lrwcp\d\s]+[\w\s-]*$/,
  which: true,
  wc: true,
  sort: true,
  head: /^-?n?\s*\d*\s*$/, // only in a pipe: `| head -20`
  tail: /^-?n?\s*\d*\s*$/,
  grep: true,
  top: /^-l\s*1\b/,
  pmset: /^-g\b/,
  diskutil: /^(list|info)\b/,
  lsof: /^-i\b/,
  netstat: true,
  ifconfig: true,
  system_profiler: true,
  brew: /^(list|outdated|info|--version)\b/,
  git: /^(status|log|diff|show|branch|remote|rev-parse|describe|shortlog|stash list|blame|ls-files|tag\s*(-l\b.*)?$)/,
  gh: /^(pr|issue|run) (list|view|status|checks|diff)\b|^(repo view|release (list|view)|workflow list|auth status)\b/,
  ...CHECKS,
};

/** Anything a printout could leak. Never auto-run, whatever the program. */
const SECRETS = /\.ssh|\.env\b|\.aws|\.gnupg|\.netrc|keychain|security\s|id_rsa|id_ed25519|token|secret|passw|credential|\.config\/gh|printenv|\benv\b/i;

/** Runs without asking: every step of a `&&`/`|` chain is a look-only program, nothing redirects or substitutes. */
export function isLookOnly(cmd: string): boolean {
  if (/[;<>`\n]|\$\(|\|\||&(?!&)/.test(cmd.replace(/&&/g, "")) || SECRETS.test(cmd)) return false;
  const steps = cmd.split(/&&|\|/).map((s) => s.trim());
  return steps.every((step, i) => {
    const [prog, ...rest] = step.split(/\s+/);
    const rule = LOOK_ONLY[prog];
    if (!rule) return false;
    const args = rest.join(" ");
    // head/tail/grep/sort/wc read files when given one: only as a later step of a pipe.
    if (["head", "tail", "grep", "sort", "wc"].includes(prog) && (i === 0 || !cmd.includes("|"))) return false;
    return rule === true || rule.test(args);
  });
}

export interface RunResult {
  cmd: string;
  code: number | null;
  output: string;
  timedOut?: boolean;
  timeoutMs?: number;
}

/** The owner's login shell on macOS; `sh` where there is no zsh (Linux CI, a second host). */
const SHELL = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";

/** Output that fits the site's message: a check's verdict (failures, the summary) is at the end, a status command's at the start. */
export function clipOutput(cmd: string, text: string, max = OUTPUT_CHARS): string {
  const cut = text.length - max;
  if (cut <= 0) return text;
  return isCheck(cmd) ? `(${cut} earlier characters cut) …\n${text.slice(-max)}` : `${text.slice(0, max)}\n… (${cut} more characters cut)`;
}

export async function runCommand(cmd: string, cwd = homedir(), timeoutMs = isCheck(cmd) ? CHECK_TIMEOUT_MS : TIMEOUT_MS): Promise<RunResult> {
  const proc = Bun.spawn([SHELL, "-lc", cmd], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1", PWD: cwd } });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  try {
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    const both = [out, err].filter((s) => s.trim()).join("\n");
    return { cmd, code, output: clipOutput(cmd, both), ...(timedOut ? { timedOut, timeoutMs } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

/** The message that hands the outputs back to the site. */
export function resultsPrompt(results: RunResult[], extra?: string): string {
  const parts = results.map(
    (r) => `$ ${r.cmd}\n${r.timedOut ? `(stopped after ${(r.timeoutMs ?? TIMEOUT_MS) / 1000}s)\n` : ""}${r.output || "(no output)"}\n(exit ${r.code ?? "killed"})`
  );
  return `[Output from the owner's Mac:]\n${parts.join("\n\n")}${extra ? `\n\n${extra}` : ""}\n\n[Now answer the owner, or run more if you need to.]`;
}

/** For the Discord line under the answer: what ran. */
export function ranNote(results: RunResult[]): string {
  return `-# 🔧 ran on this Mac: ${results.map((r) => `\`${r.cmd.length > 60 ? `${r.cmd.slice(0, 59)}…` : r.cmd}\`${r.code ? ` (exit ${r.code})` : ""}`).join(", ")}`;
}
