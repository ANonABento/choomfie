/**
 * Waymond on Ambition, as a web-brain adapter.
 *
 * Sending goes through the UI, the path a real user takes: each Discord chat
 * is a thread in the owner's space (api.ts has the room/thread model).
 * Reading goes through `/turn` + `/messages`, the JSON the web app itself
 * polls, which is far sturdier than scraping rendered text — it came through
 * the 2026-12 redesign untouched while every page moved. Parsing lives in
 * api.ts; whether a failure means "log in" is the kit's call, from
 * `authCheckUrl`, never a guess from where a page landed.
 */

import { basename } from "node:path";
import { DISCORD_MESSAGE_BYTES, errorMessage, type BrainApproval, type BrainFile } from "@choomfie/shared";
import {
  LayoutChangedError,
  LoginRequiredError,
  pageFetchBytes,
  pageFetchOk,
  type Page,
  type SiteAdapter,
  type TurnContext,
} from "@choomfie/webbrain";
import { AUTO_MODE, continueAfterToolCap, planContext, stripNarration, WAYMOND_MODES } from "./modes.ts";
import {
  API_ORIGIN,
  APP_ORIGIN,
  AUTH_CHECK_URL,
  absoluteLinks,
  answerState,
  chatUrl,
  continueIn,
  conversationFromReplies,
  conversationInThread,
  newThreadPageUrl,
  parsePlace,
  PERSONAL_SPACE_URL,
  placeUrl,
  threadIdFromUrl,
  threadPageUrl,
  threadRepliesUrl,
  WAYMOND_CONVERSATIONS_URL,
  hasWaitingCard,
  lateMessages,
  memoryPrivateUrl,
  messagesUrl,
  APP_ACTION_PREFIX,
  appActionDetail,
  artifactFileName,
  artifactRefs,
  artifactUrl,
  parseArtifact,
  standaloneHtml,
  appActionUrl,
  offerActionUrl,
  openOffers,
  parseAppAction,
  parseMessages,
  parseTurn,
  parseWorkspaceFile,
  stopUrl,
  turnUrl,
  waitingCardsUrl,
  workspaceFileUrl,
  workspaceLinks,
  type Offer,
  type TurnState,
} from "./api.ts";

/**
 * The boxes a Discord chat types into, by the app's own automation hooks
 * (`data-affordance-id`), which outlived two redesigns of the markup around
 * them. Never by placeholder text, and never the room's main box: that is the
 * owner's own long-running conversation with Waymond, and a message typed
 * there would land in it. No match → a layout error, not a guess.
 */
const NEW_THREAD_BOX = '[data-affordance-id="community.new-thread.composer.input"]';
const threadBox = (rootId: string) => `[data-affordance-id="community.chat-thread.${rootId}.composer.input"]`;
/** A box's composer (it holds the attach input and attachment chips): its hook without `.input`. */
const composerOf = (box: string) => box.replace(".composer.input", ".composer");
/** A new thread's send: its reply is the thread's root message. */
const THREAD_SEND_RE = /\/api\/communities\/[^/]+\/channels\/[^/]+\/messages$/;
/** Max wait for Waymond to open the conversation behind a new thread (observed ~1.5s). */
const FIND_CONVERSATION_MS = 60_000;
/** Max wait for tool calls to attach after the text lands (observed ~2.3s). */
const SETTLE_MS = 8_000;
const SETTLE_POLL_MS = 800;
const POLL_MS = 2_500;

const ID = { id: "waymond", label: "Waymond" };

export function toApproval(o: Offer): BrainApproval {
  return {
    id: o.id,
    title: [o.title, o.subtitle].filter(Boolean).join(" · ") || o.kind,
    detail: o.detail,
    approveLabel: o.primary,
    declineLabel: o.secondary,
  };
}

export function progressLine(turn: TurnState, elapsedMs: number): string {
  const what = turn.running.length ? turn.running.slice(0, 3).join(", ") : (turn.intent ?? "thinking");
  return `⏳ Waymond is working (${Math.round(elapsedMs / 1000)}s): ${what.slice(0, 180)}`;
}

/** GET an Ambition endpoint from the logged-in page. */
const getJson = (page: Page, url: string) => pageFetchOk(page, url, ID);

/**
 * App actions (a GitHub commit Waymond proposed) say only "proposed" in the
 * message; their status and arguments live in `app-actions/<id>`. Fill in the
 * preview, and drop ones already approved or cancelled in the app.
 */
async function withAppActions(page: Page, offers: Offer[]): Promise<Offer[]> {
  const out: Offer[] = [];
  for (const o of offers) {
    if (!o.id.startsWith(APP_ACTION_PREFIX)) {
      out.push(o);
      continue;
    }
    const a = parseAppAction(await getJson(page, appActionUrl(o.id.slice(APP_ACTION_PREFIX.length))).catch(() => null));
    if (!a) out.push(o); // couldn't look: still offer it; the site refuses a stale one
    else if (a.status === "pending") out.push({ ...o, detail: appActionDetail(a) });
  }
  return out;
}

/** Open a page and wait for its message box. Missing → a layout error carrying where the page landed. */
async function openComposer(page: Page, url: string, box: string) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const composer = page.locator(box).first();
  try {
    await composer.waitFor({ state: "visible", timeout: 30_000 });
  } catch {
    throw new LayoutChangedError(ID, "the message box never appeared", page.url());
  }
  return composer;
}

/** fetch() needs the app origin for the session cookie and CORS. */
async function onApp(page: Page) {
  if (!page.url().startsWith(APP_ORIGIN)) await page.goto(`${APP_ORIGIN}/chat`, { waitUntil: "domcontentloaded" });
}

/**
 * The composer keeps attachments as a draft until the message is sent, and
 * the draft survives reloads — a send that failed after attaching would leak
 * its files into the next message. So every send starts by clearing it,
 * scoped to this composer, so no other "Remove …" control is touched.
 */
async function clearDraftAttachments(page: Page, composer: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const remove = page.locator(`${composer} button[aria-label^="Remove "]`).first();
    if (!(await remove.count())) return;
    await remove.click();
    await page.waitForTimeout(150);
  }
}

/**
 * Where a turn types: a thread's box, or a new thread's. `ref`: the
 * conversation the message will land in, when one already lives there — its
 * messages are the baseline, so an earlier answer is never read as the new one.
 */
interface Target {
  url: string;
  box: string;
  communityId: string;
  channelId?: string;
  rootId?: string;
  ref?: string;
}

/** Login trouble passes through; any other failure to read means "don't know". */
const orNull = (e: unknown) => {
  if (e instanceof LoginRequiredError) throw e;
  return null;
};

async function targetFor(page: Page, ref: string | undefined, t: TurnContext): Promise<Target> {
  if (ref) {
    const place = parsePlace(await getJson(page, placeUrl(ref)).catch(orNull));
    const where = continueIn(place);
    if (where) {
      const target = { url: threadPageUrl(where.communityId, where.rootId), box: threadBox(where.rootId), communityId: where.communityId, channelId: place?.channelId, rootId: where.rootId };
      if (where.same) return { ...target, ref };
      // A lone message from before the move: a thread under it may already hold a conversation
      // (an earlier turn started it); its Waymond replies name it.
      const existing = target.channelId
        ? conversationFromReplies(await getJson(page, threadRepliesUrl({ communityId: where.communityId, channelId: target.channelId }, where.rootId)).catch(orNull))
        : null;
      t.log?.("moved", { from: ref, root: where.rootId, to: existing });
      return { ...target, ref: existing ?? undefined };
    }
    t.notice(`Waymond's earlier conversation here can't be continued (Ambition moved it: ${place?.kind ?? "gone"}) — starting a new one.`);
  }
  const space = (await getJson(page, PERSONAL_SPACE_URL)) as { id?: unknown; chat_channel_id?: unknown } | undefined;
  if (typeof space?.id !== "string") throw new LayoutChangedError(ID, "couldn't find your space (communities/personal)", page.url());
  return {
    url: newThreadPageUrl(space.id),
    box: NEW_THREAD_BOX,
    communityId: space.id,
    channelId: typeof space.chat_channel_id === "string" ? space.chat_channel_id : undefined,
  };
}

/**
 * The conversation Waymond opened for the thread rooted at `rootId`: from the
 * conversations list (each carries its place), or failing that from the
 * thread's replies (each Waymond reply names its conversation).
 */
async function findConversation(page: Page, target: Target, rootId: string, t: TurnContext): Promise<string> {
  const started = Date.now();
  for (let i = 0; Date.now() - started < FIND_CONVERSATION_MS; i++) {
    await page.waitForTimeout(1_500);
    const id =
      conversationInThread(await getJson(page, WAYMOND_CONVERSATIONS_URL).catch(orNull), rootId) ??
      (target.channelId && i % 3 === 2
        ? conversationFromReplies(await getJson(page, threadRepliesUrl({ communityId: target.communityId, channelId: target.channelId }, rootId)).catch(orNull))
        : null);
    if (id) return id;
  }
  t.log?.("lost", { root: rootId });
  throw new Error(`the message was sent, but Waymond hadn't opened a conversation for it after ${FIND_CONVERSATION_MS / 1000}s — ${threadPageUrl(target.communityId, rootId)}`);
}

/**
 * How much one answer brings back. Discord takes 10 files / ~10 MB per
 * message, so a bigger set goes over several messages; one file has to fit
 * a message on its own.
 */
const MAX_FILES = 20;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * The answer with its workspace links made absolute, plus the files they
 * point at. A file that can't be fetched or doesn't fit keeps only its link.
 */
export async function withFiles(page: Page, text: string): Promise<{ text: string; files: BrainFile[] }> {
  const files: BrainFile[] = [];
  const left: string[] = [];
  let room = MAX_UPLOAD_BYTES;
  const links = workspaceLinks(text);
  for (const link of links) {
    const name = basename(link.path);
    if (files.length >= MAX_FILES) {
      left.push(name);
      continue;
    }
    try {
      const where = parseWorkspaceFile(await getJson(page, workspaceFileUrl(link)));
      const cap = Math.min(room, DISCORD_MESSAGE_BYTES);
      const data = !where
        ? null
        : "content" in where
          ? new TextEncoder().encode(where.content)
          : await pageFetchBytes(page, where.downloadUrl, cap);
      if (data && data.length <= cap) {
        files.push({ name, data });
        room -= data.length;
      } else left.push(name);
    } catch (e) {
      left.push(name);
      console.error(`[waymond] couldn't fetch workspace file ${link.path}: ${errorMessage(e)}`);
    }
  }
  // Artifacts (a web sim, a chart): attach a page that opens on its own, and say so where the ref was.
  for (const ref of artifactRefs(text)) {
    let line = `**${ref.title}** (open it in the Waymond chat)`;
    try {
      const a = parseArtifact(await getJson(page, artifactUrl(ref.id)));
      let file: BrainFile | null = null;
      if (a?.document) {
        file = { name: artifactFileName(a.title, "html"), data: new TextEncoder().encode(standaloneHtml(a)) };
      } else if (a?.mediaUrl) {
        const ext = (/\.(\w{2,5})(?:\?|$)/.exec(a.mediaUrl)?.[1] ?? "bin").toLowerCase();
        const data = await pageFetchBytes(page, new URL(a.mediaUrl, API_ORIGIN).href, room);
        if (data) file = { name: artifactFileName(a.title, ext), data };
      }
      if (file && file.data.length <= Math.min(room, DISCORD_MESSAGE_BYTES) && files.length < MAX_FILES) {
        if (files.some((f) => f.name === file.name)) file.name = file.name.replace(/(\.\w+)$/, `-${ref.id.slice(0, 4)}$1`);
        files.push(file);
        room -= file.data.length;
        line = `📎 **${a!.title}** — attached as \`${file.name}\`${a!.document ? " (open it in a browser)" : ""}`;
      }
    } catch (e) {
      console.error(`[waymond] couldn't fetch artifact ${ref.id}: ${errorMessage(e)}`);
    }
    text = text.split(ref.token).join(line);
  }
  // Say which links didn't come along, rather than dropping them quietly.
  if (left.length) text += `\n\n-# Not attached (too big for Discord, or too many): ${left.join(", ")} — the links above open them in Waymond.`;
  return { text: absoluteLinks(text), files };
}

/** Put files on the composer's hidden file input and wait until each shows as attached. */
async function attach(page: Page, composer: string, files: string[]): Promise<void> {
  const input = page.locator(`${composer} input[type="file"]`).first();
  if (!(await input.count())) throw new LayoutChangedError(ID, "the attach control is gone", page.url());
  await input.setInputFiles(files);
  for (const file of files) {
    const name = basename(file);
    try {
      await page.locator(`${composer} button[aria-label="Remove ${name.replace(/"/g, '\\"')}"]`).first().waitFor({ timeout: 30_000 });
    } catch {
      throw new Error(`Waymond didn't accept the attachment ${name}`);
    }
  }
}

export const waymondAdapter: SiteAdapter = {
  ...ID,
  // Its cloud sandbox: repos, builds, CAD, browsing, and pictures (not music or video).
  capabilities: ["agentic", "web-search", "image-gen", "vision"],
  loginUrl: `${APP_ORIGIN}/chat`,
  authCheckUrl: AUTH_CHECK_URL,
  chatUrl,
  modes: WAYMOND_MODES,
  defaultMode: AUTO_MODE,
  frameOnce: true,
  taskContext: planContext,
  continueAfter: continueAfterToolCap,

  async turn(page, { text, files, mode }, t) {
    await onApp(page);
    const target = await targetFor(page, t.ref, t);
    let ref = target.ref;
    const baseline = new Set(ref ? parseMessages(await getJson(page, messagesUrl(ref))).map((m) => m.id) : []);

    const composer = await openComposer(page, target.url, target.box);
    const box = composerOf(target.box);
    await clearDraftAttachments(page, box);
    if (files.length) await attach(page, box, files);
    await t.human.type(composer, text);
    // A new thread's root id comes back from its send; the page's URL names it too, a moment later.
    const posted = target.rootId
      ? null
      : page
          .waitForResponse((r) => r.request().method() === "POST" && THREAD_SEND_RE.test(r.url()), { timeout: 30_000 })
          .then((r) => r.json() as Promise<{ id?: unknown }>)
          .catch(() => null);
    await t.human.submit(() => composer.press("Enter"));

    if (!ref) {
      let rootId = target.rootId;
      if (!rootId) {
        const sent = await posted;
        rootId = (typeof sent?.id === "string" ? sent.id : null) ?? threadIdFromUrl(page.url()) ?? undefined;
      }
      if (!rootId) throw new LayoutChangedError(ID, "couldn't tell which thread the message started", page.url());
      ref = await findConversation(page, target, rootId, t);
      // Chats from Discord stay out of Waymond's memory, so nothing in them
      // resurfaces elsewhere (a community chat it answers in).
      await pageFetchOk(page, memoryPrivateUrl(ref), ID, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ private: true }),
      }).catch((e) => t.notice(`⚠️ Couldn't turn off Waymond's memory for this chat: ${errorMessage(e)}`));
    }
    t.started(ref);

    const started = Date.now();
    let approvalNotified = false;
    let sawActive = false;
    let doneSince = 0;
    let polls = 0;
    for (;;) {
      await page.waitForTimeout(POLL_MS);
      const turn = parseTurn(await getJson(page, turnUrl(ref)));
      sawActive ||= turn.active;
      if (!turn.active) {
        const state = answerState(parseMessages(await getJson(page, messagesUrl(ref))), baseline, turn.active, sawActive);
        // Done, but give Waymond a moment to attach quick replies / cards.
        if (state.done && !state.settled && !t.stopRequested()) {
          doneSince ||= Date.now();
          if (Date.now() - doneSince < SETTLE_MS) {
            await page.waitForTimeout(SETTLE_POLL_MS);
            continue;
          }
        }
        if (state.done && !state.messageIds.length && !t.stopRequested()) {
          // Turn over, nothing written: Waymond's side failed (a tool call crashed the turn).
          throw new Error(`Waymond's turn ended without an answer (a tool may have failed on its side) — ${chatUrl(ref)}`);
        }
        if (state.done || t.stopRequested()) {
          const answer = await withFiles(page, mode ? stripNarration(state.reply) : state.reply);
          return {
            ...answer,
            ref,
            choices: state.options,
            approvals: (await withAppActions(page, state.offers)).map(toApproval),
            stopped: t.stopRequested(),
            background: state.background,
            lastMessageId: state.lastMessageId,
            messageIds: state.messageIds,
          };
        }
      }
      const elapsed = Date.now() - started;
      t.progress(progressLine(turn, elapsed));
      if (!approvalNotified && ++polls % 3 === 0 && hasWaitingCard(await getJson(page, waitingCardsUrl()), ref)) {
        approvalNotified = true;
        t.notice(`🔐 Waymond is waiting for your OK on something. Approve or decline it here: ${chatUrl(ref)}`);
      }
      if (elapsed > t.timeoutMs) {
        // Hand it to the late-result watch rather than lose the answer: it's posted when the turn ends.
        const ours = parseMessages(await getJson(page, messagesUrl(ref))).find((m) => m.role === "user" && !baseline.has(m.id));
        if (!ours) throw new Error(`still working after ${Math.round(elapsed / 60_000)} min — follow it at ${chatUrl(ref)}`);
        return {
          text: `⏳ Still working after ${Math.round(elapsed / 60_000)} min — follow it at ${chatUrl(ref)}`,
          files: [],
          ref,
          background: true,
          lastMessageId: ours.id,
          messageIds: [],
        };
      }
    }
  },

  async stop(page, ref) {
    await pageFetchOk(page, stopUrl(ref), ID, { method: "POST" });
    return true;
  },

  async readLate(page, ref, afterId, posted) {
    await onApp(page);
    // Mid-turn, the answer is still being written: wait for the turn to end.
    if (parseTurn(await getJson(page, turnUrl(ref))).active) return null;
    const late = lateMessages(parseMessages(await getJson(page, messagesUrl(ref))), afterId, posted);
    if (!late.length) return null;
    return {
      ...(await withFiles(page, late.map((m) => m.content.trim()).filter(Boolean).join("\n\n"))),
      choices: [...late].reverse().find((m) => m.options.length)?.options ?? [],
      approvals: (await withAppActions(page, openOffers(late))).map(toApproval),
      ids: late.map((m) => m.id),
      more: late.some((m) => m.startsTask),
    };
  },

  /** `POST cards/:id/send|decline`. Returns Ambition's status for the card. */
  async resolveApproval(page, ref, approvalId, approve) {
    await onApp(page);
    if (approvalId.startsWith(APP_ACTION_PREFIX)) {
      const id = approvalId.slice(APP_ACTION_PREFIX.length);
      const a = parseAppAction(await getJson(page, appActionUrl(id)));
      if (a && a.status !== "pending") return `already ${a.status}`;
      // The Discord click is the confirmation; "ask_twice" asks the site for the second one too.
      const json = await pageFetchOk(page, appActionUrl(id, approve ? "approve" : "decline"), ID, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(approve ? { confirm: true, twice: a?.tier === "ask_twice" } : {}),
      });
      return String((json as { status?: unknown } | undefined)?.status ?? (approve ? "approved" : "declined"));
    }
    const action = approve ? "send" : "decline";
    const json = await pageFetchOk(page, offerActionUrl(approvalId, action), ID, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversation_id: ref }),
    });
    return String((json as { status?: unknown } | undefined)?.status ?? action);
  },
};
