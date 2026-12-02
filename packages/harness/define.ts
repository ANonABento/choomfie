/**
 * A harness spec → a Brain. One conversation per chat (the CLI's id is the
 * chat's backendRef), one working folder per chat
 * (`<data>/harness/<id>/<chat id>`), one turn at a time per chat. Files the
 * agent makes or changes in the folder come back as attachments.
 *
 * Only the owner gets the spec's working modes: anyone else's message runs in
 * its read-only mode, whatever the chat is set to. The agent runs tools on
 * this machine.
 */

import { openAskRun } from "./ask-tool.ts";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import {
  DISCORD_MESSAGE_BYTES,
  DISCORD_MESSAGE_FILES,
  framePrompt,
  parseResetAt,
  pushBrainReply,
  QuotaReachedError,
  isQuotaReached,
  DELEGATION_DEPTH,
  statusLine,
  type Brain,
  type BrainFile,
  type BrainMessage,
  type BrainReply,
  type PluginContext,
} from "@choomfie/shared";
import { acpTurn, type AcpSpawn, type PermissionAsk } from "./acp.ts";
import { spawnCli, type Spawner } from "./run.ts";
import { lastLine, QUOTA_PATTERN, type HarnessSpec } from "./spec.ts";

export interface HarnessDeps {
  /** The executable's full path (from `Bun.which`). */
  binPath: string;
  spawn?: Spawner;
  /** Models for `/model`, listed at init. */
  models?: string[];
  /** Drive the CLI over ACP when its spec says it can (default true). */
  acp?: boolean;
  /** Replace the ACP process (tests). */
  acpSpawn?: AcpSpawn;
}

/** A permission card nobody answers is a no after this long, so the run isn't stuck forever. */
const PERMISSION_WAIT_MS = 15 * 60_000;

const ATTACHED = "attachments";
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__", ATTACHED]);
const MAX_SCAN = 2_000;

/** path → mtime:size for every file in the folder (bounded; dot folders and dependencies skipped). */
export function snapshot(dir: string): Map<string, string> {
  const seen = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (seen.size >= MAX_SCAN) return;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(p);
      } else if (e.isFile()) {
        const s = statSync(p);
        seen.set(p, `${s.mtimeMs}:${s.size}`);
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return seen;
}

/** `[note.txt](file:///…/note.txt)` → `note.txt`: a link to this machine's disk is dead in Discord. */
export const unlinkLocalFiles = (text: string) => text.replace(/\[([^\]\n]+)\]\(file:\/\/[^)\s]+\)/g, "`$1`");

/** One line of what a run did, for the chat's history: what changed in its folder, and what it ran. */
export function workRecord(changed: string[], actions: string[]): string | undefined {
  const parts = [
    changed.length ? `changed: ${[...new Set(changed)].slice(0, 15).join(", ")}${changed.length > 15 ? ", …" : ""}` : "",
    actions.length ? `did: ${[...new Set(actions)].slice(0, 12).join("; ")}${actions.length > 12 ? "; …" : ""}` : "",
  ].filter(Boolean);
  return parts.length ? `[${parts.join(" · ")}]`.slice(0, 1_200) : undefined;
}

/** Files new or changed since `before`, as attachments; the ones that can't go are named instead. */
export function changedFiles(dir: string, before: Map<string, string>): { files: BrainFile[]; skipped: string[] } {
  const files: BrainFile[] = [];
  const skipped: string[] = [];
  for (const [p, sig] of snapshot(dir)) {
    if (before.get(p) === sig) continue;
    const name = relative(dir, p);
    const size = Number(sig.split(":")[1]);
    if (files.length >= DISCORD_MESSAGE_FILES || size > DISCORD_MESSAGE_BYTES) skipped.push(name);
    else files.push({ name: basename(p), data: readFileSync(p) });
  }
  return { files, skipped };
}

export function createHarnessBrain(spec: HarnessSpec, ctx: PluginContext, deps: HarnessDeps): Brain {
  const chats = ctx.chats;
  if (!chats) throw new Error(`${spec.label} needs Choomfie's chat store (ctx.chats)`);
  const spawn = deps.spawn ?? spawnCli;
  const active = new Map<string, AbortController>();
  const useAcp = !!spec.acp && deps.acp !== false;
  /** Permission cards waiting for the owner, by approval id. */
  const asks = new Map<string, { chatKey: string; answer(allow: boolean): void }>();

  /** Post an Allow / Deny card mid-run and wait for the owner's click. */
  const askOwner = (chatKey: string, ask: PermissionAsk) =>
    new Promise<boolean>((resolve) => {
      const id = `perm-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const timer = setTimeout(() => answer(false), PERMISSION_WAIT_MS);
      const answer = (allow: boolean) => {
        clearTimeout(timer);
        asks.delete(id);
        resolve(allow);
      };
      asks.set(id, { chatKey, answer });
      pushBrainReply(spec.id, chatKey, {
        text: "",
        approvals: [{ id, title: `${spec.label} wants to: ${ask.title}`.slice(0, 200), detail: ask.detail, approveLabel: "Allow", declineLabel: "Deny" }],
      }).catch(() => answer(false));
    });
  const queue = new Map<string, Promise<unknown>>();

  /** One turn at a time per chat: the CLI's conversation can't take two. */
  const serial = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const run = (queue.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
    queue.set(key, run);
    return run.finally(() => {
      if (queue.get(key) === run) queue.delete(key);
    });
  };

  const folderFor = (chatId: string) => {
    const dir = join(ctx.DATA_DIR, "harness", spec.id, chatId);
    mkdirSync(join(dir, ATTACHED), { recursive: true });
    return dir;
  };

  /** For `/usage`: when its quota is back (the CLI said it's out), and runs started today (since this worker started). */
  let outUntil = 0;
  let today = { day: new Date().toDateString(), runs: 0 };
  const counted = async (message: BrainMessage) => {
    const day = new Date().toDateString();
    if (today.day !== day) today = { day, runs: 0 };
    today.runs++;
    try {
      return await turn(message);
    } catch (e) {
      // No reset time said: assume a day, the shortest of the CLIs' windows.
      if (isQuotaReached(e)) outUntil = e.resetAt ?? Date.now() + 24 * 3_600_000;
      throw e;
    }
  };

  async function turn(message: BrainMessage) {
    const chat = chats!.current(message.chatKey, spec.id, message.content);
    const owner = message.meta.role === "owner";
    const mode = owner ? (chat.mode && spec.modes.some((m) => m.id === chat.mode) ? chat.mode : spec.defaultMode) : spec.readOnlyMode;
    const cwd = folderFor(chat.id);

    // Attachments go in the folder, so the agent can open them by name.
    const attached = message.filePaths.map((src) => {
      const name = basename(src);
      copyFileSync(src, join(cwd, ATTACHED, name));
      return `${ATTACHED}/${name}`;
    });
    let prompt = framePrompt(message.content, message.meta);
    if (attached.length) prompt += `\n\n[Attached files, in your working folder: ${attached.join(", ")}]`;

    const before = snapshot(cwd);
    const abort = new AbortController();
    active.set(message.chatKey, abort);
    if (useAcp) {
      try {
        return await acpRun(message, chat, prompt, mode, cwd, before, abort, owner);
      } finally {
        if (active.get(message.chatKey) === abort) active.delete(message.chatKey);
      }
    }
    let out;
    try {
      out = await spawn([deps.binPath, ...spec.args({ prompt, ref: chat.backendRef ?? undefined, model: chat.model ?? undefined, mode, cwd })], {
        cwd,
        signal: abort.signal,
        timeoutMs: spec.timeoutMs ?? 20 * 60_000,
      });
    } finally {
      if (active.get(message.chatKey) === abort) active.delete(message.chatKey);
    }
    if (out.killed === "stopped") return { text: `${spec.label} stopped.`, stopped: true };
    if (out.killed === "timeout") throw new Error(`${spec.label} took longer than ${Math.round((spec.timeoutMs ?? 20 * 60_000) / 60_000)} min and was stopped`);

    const r = spec.parse(out);
    if (r.ref && r.ref !== chat.backendRef) chats!.setBackendRef(chat.id, r.ref);
    chats!.touch(chat.id);
    if (r.failed) {
      // Out of quota is a state, not a failure: say when it's back (free benches it until then).
      const said = `${r.failed}\n${out.stderr}`;
      if ((spec.quota ?? QUOTA_PATTERN).test(said)) throw new QuotaReachedError(spec.label, parseResetAt(said), lastLine(r.failed) || lastLine(out.stderr));
      throw new Error(`${spec.label}: ${r.failed}`);
    }
    const { files, skipped } = changedFiles(cwd, before);
    const more = skipped.length ? `\n-# also changed (too many or too big to attach): ${skipped.slice(0, 10).join(", ")}${skipped.length > 10 ? ", …" : ""}` : "";
    const record = workRecord([...files.map((f) => f.name), ...skipped], r.actions ?? []);
    return { text: unlinkLocalFiles(r.text.trim() || `(${spec.label} sent an empty reply)`) + more, ...(files.length ? { files } : {}), ...(record ? { record } : {}) };
  }

  /** One turn over ACP: progress on a status line, permission as a card, the rest as print mode's reply. */
  async function acpRun(
    message: BrainMessage,
    chat: { id: string; backendRef: string | null; model: string | null },
    prompt: string,
    mode: string,
    cwd: string,
    before: Map<string, string>,
    abort: AbortController,
    owner: boolean
  ): Promise<BrainReply> {
    const status = await statusLine(ctx, message.chatKey, message.progress);
    status.begin();
    const timeoutMs = spec.timeoutMs ?? 20 * 60_000;
    // The owner's working runs can ask another brain (ask_brain); read-only runs and other people's can't.
    const ask = owner && mode !== spec.readOnlyMode
      ? openAskRun({ self: spec.id, from: spec.label, conversation: `ask:${spec.id}:${chat.id}`, depth: Number(message.meta[DELEGATION_DEPTH] ?? 0) || 0 })
      : null;
    let r;
    try {
      r = await acpTurn(
        {
          cmd: [deps.binPath, ...spec.acp!.args],
          cwd,
          prompt,
          ref: chat.backendRef ?? undefined,
          mode: spec.acp!.modes[mode],
          model: chat.model ?? undefined,
          signal: abort.signal,
          timeoutMs,
          progress: (line) => status.progress(`${line} (${spec.label})`),
          // Only the owner can allow anything; a read-only turn is refused whatever it asks.
          ...(owner && mode !== spec.readOnlyMode ? { permission: (ask: PermissionAsk) => askOwner(message.chatKey, ask) } : {}),
          ...(ask ? { mcpServers: [ask.server] } : {}),
        },
        deps.acpSpawn
      );
    } finally {
      ask?.close();
      await status.close();
    }
    if (r.ref && r.ref !== chat.backendRef) chats!.setBackendRef(chat.id, r.ref);
    chats!.touch(chat.id);
    if (r.stopped) return { text: r.text ? `${r.text}\n-# stopped` : `${spec.label} stopped.`, stopped: true };
    if (r.timedOut) throw new Error(`${spec.label} took longer than ${Math.round(timeoutMs / 60_000)} min and was stopped`);
    if (r.failed && !r.text) {
      const said = `${r.failed}\n${r.stderr}`;
      if ((spec.quota ?? QUOTA_PATTERN).test(said)) throw new QuotaReachedError(spec.label, parseResetAt(said), lastLine(r.failed));
      throw new Error(`${spec.label}: ${r.failed}`);
    }
    const { files, skipped } = changedFiles(cwd, before);
    const notes = [
      r.restarted ? `-# ${spec.label} couldn't reopen this chat's conversation, so it started a new one` : "",
      r.toolErrors.length ? `-# failed: ${[...new Set(r.toolErrors)].join(", ")}` : "",
      skipped.length ? `-# also changed (too many or too big to attach): ${skipped.slice(0, 10).join(", ")}${skipped.length > 10 ? ", …" : ""}` : "",
    ].filter(Boolean);
    const record = workRecord([...files.map((f) => f.name), ...skipped], r.actions);
    return {
      text: [unlinkLocalFiles(r.text.trim() || `(${spec.label} sent an empty reply)`), ...notes].join("\n"),
      ...(files.length ? { files } : {}),
      ...(record ? { record } : {}),
    };
  }

  return {
    id: spec.id,
    label: spec.label,
    capabilities: spec.capabilities ?? ["local"],
    modes: spec.modes,
    defaultMode: spec.defaultMode,
    send: (message) => serial(message.chatKey, () => counted(message)),
    async usage() {
      const now = Date.now();
      const out = outUntil > now;
      return [
        {
          id: `harness:${spec.id}`,
          label: spec.label,
          accounts: [{ name: "CLI login", state: out ? "out" : "ready", ...(out ? { until: outUntil } : {}), meters: [{ label: "runs today", used: today.day === new Date().toDateString() ? today.runs : 0 }] }],
          note: "its quota is the CLI's own; known only once it says it's out",
        },
      ];
    },
    async reset(chatKey) {
      chats.start(chatKey, spec.id);
    },
    async stop(chatKey) {
      const a = active.get(chatKey);
      if (!a) return false;
      a.abort();
      // A card still waiting is moot now.
      for (const ask of [...asks.values()]) if (ask.chatKey === chatKey) ask.answer(false);
      return true;
    },
    async status() {
      return [`**${spec.label}** — \`${deps.binPath}\`${useAcp ? " · ACP" : ""}${spec.note ? ` · ${spec.note}` : ""}`];
    },
    async resolveApproval(_chatKey, approvalId, approve) {
      const ask = asks.get(approvalId);
      if (!ask) return "That request has expired (the run moved on or was stopped).";
      ask.answer(approve);
      return approve ? "Allowed." : "Denied.";
    },
    ...(deps.models?.length ? { models: () => deps.models!.map((id) => ({ id })) } : {}),
  };
}
