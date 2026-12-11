/**
 * `webbrain doctor <id>` — one real round trip through the adapter: open the
 * site headless on its profile, start a new chat, send "Reply with exactly:
 * pong", and check the answer. The quickest way to tell "still works" from
 * "the site changed" — run it after writing an adapter and whenever a brain
 * starts failing.
 *
 * It sends a real message and leaves a new conversation on the site.
 */

import { runCalls, toolGuide } from "./local-tools.ts";
import type { SiteAdapter, TurnContext } from "./adapter.ts";
import { engineFor, launchContext } from "./engine/launch.ts";
import { createHuman, Pacer } from "./engine/human.ts";
import { checkedLoginError, failuresDir, saveFailure } from "./failures.ts";
import { copyProfile, profileDir, profileInUse, siteDir } from "./paths.ts";
import { rmSync } from "node:fs";

export const PONG_PROMPT = "Reply with exactly: pong";
/** `doctor --tools`: does the site ask for a command the way local tools need? Nothing is run. */
export const TOOLS_PROMPT = "How much free disk space does this Mac have?";

export interface DoctorReport {
  ok: boolean;
  ms: number;
  ref?: string;
  text?: string;
  error?: string;
  /** `--tools`: the ```run commands the answer asked for (not run). */
  calls?: string[];
  /** On failure: the saved outline of the page it failed on (a screenshot sits beside it). */
  snapshot?: string;
}

export function looksLikePong(text: string): boolean {
  return /\bpong\b/i.test(text);
}

export async function doctor(
  dataDir: string,
  adapter: SiteAdapter,
  opts: { headless?: boolean; timeoutMs?: number; tools?: boolean; profile?: number; copy?: boolean } = {}
): Promise<DoctorReport> {
  const engine = engineFor(dataDir, adapter);
  const real = profileDir(dataDir, adapter.id, engine, opts.profile ?? 1);
  if (profileInUse(real) && !opts.copy) {
    return {
      ok: false,
      ms: 0,
      error: `${adapter.label}'s profile is open in another browser (Choomfie mid-conversation?). Try again when it's idle, or add --copy to check on a copy of it without stopping Choomfie.`,
    };
  }
  // --copy: same login, own browser, so the bot's open profile is left alone.
  const profile = opts.copy ? copyProfile(real) : real;
  const started = Date.now();
  const context = await launchContext(profile, { headless: opts.headless ?? true, engine });
  const page = context.pages()[0] ?? (await context.newPage());
  try {
    let ref: string | undefined;
    const t: TurnContext = {
      ref: undefined,
      started: (r) => {
        ref = r;
        console.error(`  conversation ${r}`);
      },
      stopRequested: () => false,
      progress: (line) => console.error(`  ${line}`),
      notice: (line) => console.error(`  ! ${line}`),
      human: createHuman(new Pacer(0)),
      timeoutMs: opts.timeoutMs ?? 90_000,
    };
    if (opts.tools) {
      const result = await adapter.turn(page, { text: `${toolGuide()}\n\n${TOOLS_PROMPT}`, files: [] }, t);
      const calls = runCalls(result.text, result.codeBlocks);
      return { ok: calls.length > 0, ms: Date.now() - started, ref: result.ref ?? ref, text: result.text, calls };
    }
    const result = await adapter.turn(page, { text: PONG_PROMPT, files: [] }, t);
    return { ok: looksLikePong(result.text), ms: Date.now() - started, ref: result.ref ?? ref, text: result.text };
  } catch (thrown) {
    const snapshot = (await saveFailure(page, failuresDir(siteDir(dataDir, adapter.id)), thrown)) ?? undefined;
    const e = await checkedLoginError(page, adapter, thrown);
    return { ok: false, ms: Date.now() - started, error: e instanceof Error ? e.message : String(e), snapshot };
  } finally {
    await context.close().catch(() => {});
    if (opts.copy) rmSync(profile, { recursive: true, force: true });
  }
}
