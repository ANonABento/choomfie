/**
 * What to keep when a turn fails, so "the site changed" can be told apart
 * from "the session ended" and fixed without reproducing it.
 *
 * - `saveFailure`: a screenshot and an outline of the page the turn died on
 *   (its URL and the stable hooks on it: test ids, components, roles,
 *   labels), in `<data>/webbrain/<id>/failures/`. The outline is what a new
 *   selector gets written from.
 * - `checkedLoginError`: an adapter's "log in" or "layout changed" is a guess
 *   from the page; the site's auth check (`authCheckUrl`) knows. A login
 *   error while signed in becomes a layout error, and the other way round.
 */

import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "patchright";
import { errorMessage } from "@choomfie/shared";
import { LayoutChangedError, LoginRequiredError, type SiteAdapter } from "./adapter.ts";
import { signedIn } from "./page-fetch.ts";

/** Failures kept per site; older ones are deleted. */
export const KEEP_FAILURES = 10;

export const failuresDir = (siteDir: string) => join(siteDir, "failures");

export interface PageOutline {
  title: string;
  /** `tag hook role "label"` per element with a stable hook, deduplicated, at most 300. */
  hooks: string[];
}

/**
 * The page's stable hooks, the things a selector should be built on. Text
 * content is left out on purpose: it's the user's chat, and it changes; the
 * hooks are the app's.
 */
export function outlinePage(page: Page): Promise<PageOutline> {
  return page.evaluate(() => {
    const seen = new Set<string>();
    const hooks: string[] = [];
    const els = document.querySelectorAll(
      "[data-testid],[data-test-id],[data-affordance-id],[data-component],[role=textbox],[contenteditable=true],textarea,input,button,form"
    );
    for (const e of els) {
      const a = (n: string) => e.getAttribute(n) ?? "";
      const hook = a("data-testid") || a("data-test-id") || a("data-affordance-id") || a("data-component");
      const label = a("aria-label") || a("placeholder") || a("aria-placeholder") || a("name") || a("type");
      // Per-message hooks repeat with an id in them: keep one of each shape.
      const key = `${e.tagName.toLowerCase()} ${hook.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "<id>")} ${a("role")} ${label}`.trim();
      if (seen.has(key)) continue;
      seen.add(key);
      hooks.push(`${e.tagName.toLowerCase()}${hook ? ` ${hook}` : ""}${a("role") ? ` role=${a("role")}` : ""}${label ? ` "${label.slice(0, 60)}"` : ""}`);
      if (hooks.length >= 300) break;
    }
    return { title: document.title, hooks };
  });
}

/**
 * Save a screenshot and outline of the page a turn failed on. Returns the
 * outline's path (the screenshot sits beside it as .png), or null when
 * nothing could be saved — evidence is a bonus, never a second failure.
 */
export async function saveFailure(page: Page, dir: string, e: unknown, keep = KEEP_FAILURES): Promise<string | null> {
  try {
    mkdirSync(dir, { recursive: true });
    const base = join(dir, new Date().toISOString().replace(/[:.]/g, "-"));
    const outline = await outlinePage(page).catch(() => null);
    writeFileSync(
      `${base}.json`,
      JSON.stringify({ url: page.url(), kind: e instanceof Error ? e.name : typeof e, error: errorMessage(e), ...outline }, null, 1)
    );
    await page.screenshot({ path: `${base}.png`, timeout: 5_000 }).catch(() => {});
    pruneFailures(dir, keep);
    return `${base}.json`;
  } catch {
    return null;
  }
}

/** Keep the newest `keep` failures (a .json and its .png count as one). */
export function pruneFailures(dir: string, keep: number): void {
  const stamps = [...new Set(readdirSync(dir).map((f) => f.replace(/\.(json|png)$/, "")))].sort();
  for (const old of stamps.slice(0, Math.max(0, stamps.length - keep))) {
    for (const ext of [".json", ".png"]) rmSync(join(dir, old + ext), { force: true });
  }
}

/**
 * The error a failed turn should report, checked against the site's auth
 * check. Run it after `saveFailure`: it may navigate to reach the site's
 * origin. Without `authCheckUrl`, or when the check can't answer, the error
 * stands as the adapter raised it.
 */
export async function checkedLoginError(page: Page, site: Pick<SiteAdapter, "label" | "id" | "authCheckUrl" | "loginUrl">, e: unknown): Promise<unknown> {
  if (!site.authCheckUrl || !(e instanceof LoginRequiredError || e instanceof LayoutChangedError)) return e;
  const url = page.url();
  const ok = await signedIn(page, site);
  if (ok === true && e instanceof LoginRequiredError) {
    return new LayoutChangedError(site, "it looked signed out, but the session is signed in", url);
  }
  if (ok === false && e instanceof LayoutChangedError) return new LoginRequiredError(site);
  return e;
}
