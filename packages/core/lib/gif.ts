/**
 * GIF search through KLIPY (Discord's own GIF provider since Google closed
 * the Tenor API on June 30, 2026). Off unless `KLIPY_API_KEY` is set in the
 * data dir's `.env`. The GIF is posted as KLIPY's own URL, unchanged (their
 * guidelines: use the returned URLs as given, never re-host), and Discord
 * embeds it.
 *
 * A testing key allows 100 requests an hour; always-on's hourly caps stay
 * well under it.
 */

import { createHash } from "node:crypto";

const BASE = "https://api.klipy.com/api/v1";

export function gifKey(): string | undefined {
  return process.env.KLIPY_API_KEY?.trim() || undefined;
}

type Rendition = { url?: string; size?: number };
type KlipyItem = { id?: number | string; title?: string; file?: Record<string, { gif?: Rendition; webp?: Rendition; mp4?: Rendition }> };

/** The best GIF URL of an item: medium first (loads fast in Discord), then whatever exists. */
export function pickUrl(item: KlipyItem): string | null {
  for (const size of ["md", "hd", "sm", "xs"]) {
    const url = item.file?.[size]?.gif?.url;
    if (url) return url;
  }
  return null;
}

/**
 * The top GIF for a search, or null when nothing matched. `who` is hashed
 * into KLIPY's `customer_id` (per-user recents), so no Discord id leaves here.
 */
export async function searchGif(
  query: string,
  opts: { key?: string; who?: string; fetch?: typeof fetch } = {},
): Promise<string | null> {
  const key = opts.key ?? gifKey();
  const q = query.trim().slice(0, 100);
  if (!key || !q) return null;
  const customer = createHash("sha256").update(`choomfie:${opts.who ?? "bot"}`).digest("hex").slice(0, 24);
  const url = `${BASE}/${encodeURIComponent(key)}/gifs/search?${new URLSearchParams({ q, page: "1", per_page: "8", customer_id: customer, content_filter: "medium" })}`;
  const res = await (opts.fetch ?? fetch)(url, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`KLIPY answered ${res.status}`);
  const body = (await res.json()) as { result?: boolean; data?: { data?: KlipyItem[] } };
  for (const item of body.data?.data ?? []) {
    const picked = pickUrl(item);
    if (picked) return picked;
  }
  return null;
}

/** The message that carries a GIF: its URL (Discord embeds it) and a small credit line. */
export function gifMessage(url: string): string {
  return `${url}\n-# via KLIPY`;
}
