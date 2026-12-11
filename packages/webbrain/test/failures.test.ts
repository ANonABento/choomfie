import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBrain, readJsonl, type Brain, type PluginContext } from "@choomfie/shared";
import { ChatStore } from "../../core/lib/chats/store.ts";
import { defineWebBrain } from "../define.ts";
import { LayoutChangedError, LoginRequiredError, pagePath, type SiteAdapter } from "../adapter.ts";
import { checkedLoginError, pruneFailures, saveFailure } from "../failures.ts";
import { signedIn } from "../page-fetch.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "webbrain-failures-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/**
 * A page on a site whose auth check answers `status`: `evaluate` with an
 * argument list is the kit's in-page fetch, without one it's the outline.
 */
class SitePage {
  gotoCalls: string[] = [];
  shots: string[] = [];
  constructor(
    public at: string,
    public status: number
  ) {}
  url() {
    return this.at;
  }
  async goto(url: string) {
    this.gotoCalls.push(url);
    this.at = url;
  }
  async evaluate(_fn: unknown, args?: unknown) {
    if (Array.isArray(args)) return { status: this.status };
    return { title: "Room", hooks: ['div community.new-thread.composer.input role=textbox "Message New thread"'] };
  }
  async screenshot({ path }: { path: string }) {
    this.shots.push(path);
    writeFileSync(path, "png");
  }
  isClosed() {
    return false;
  }
  async close() {}
}

const SITE = { id: "fakesite", label: "FakeSite", loginUrl: "https://app.fake/chat", authCheckUrl: "https://api.fake/me" };
const page = (status: number, at = "https://app.fake/social/space") => new SitePage(at, status) as never;

describe("checkedLoginError: the site's auth check decides, not where a page landed", () => {
  test("'log in' while the session is signed in is a layout change, with where the page was", async () => {
    const e = await checkedLoginError(page(200), SITE, new LoginRequiredError(SITE));
    expect(e).toBeInstanceOf(LayoutChangedError);
    expect((e as LayoutChangedError).url).toBe("https://app.fake/social/space");
    expect((e as Error).message).toContain("the session is signed in");
    expect((e as Error).message).toContain("/social/space");
  });

  test("a missing control while signed out is a login error", async () => {
    const e = await checkedLoginError(page(401), SITE, new LayoutChangedError(SITE, "the message box never appeared"));
    expect(e).toBeInstanceOf(LoginRequiredError);
  });

  test("agreeing answers, no answer, no auth check, and other errors all stand", async () => {
    const login = new LoginRequiredError(SITE);
    expect(await checkedLoginError(page(403), SITE, login)).toBe(login);
    expect(await checkedLoginError(page(500), SITE, login)).toBe(login);
    expect(await checkedLoginError(page(200), { ...SITE, authCheckUrl: undefined }, login)).toBe(login);
    const other = new Error("boom");
    expect(await checkedLoginError(page(401), SITE, other)).toBe(other);
  });

  test("signedIn asks from the site's origin, opening the login page first when elsewhere", async () => {
    const off = new SitePage("about:blank", 200);
    expect(await signedIn(off as never, SITE)).toBe(true);
    expect(off.gotoCalls).toEqual(["https://app.fake/chat"]);
    const on = new SitePage("https://app.fake/social/x", 401);
    expect(await signedIn(on as never, SITE)).toBe(false);
    expect(on.gotoCalls).toEqual([]);
    expect(await signedIn(on as never, { loginUrl: SITE.loginUrl })).toBeUndefined();
  });
});

describe("saveFailure", () => {
  test("keeps the URL, the error and the page's hooks, with a screenshot beside them", async () => {
    const dir = join(tmp(), "failures");
    const p = new SitePage("https://app.fake/social/space?thread=new", 200);
    const path = await saveFailure(p as never, dir, new LayoutChangedError(SITE, "the message box never appeared"));
    const saved = JSON.parse(readFileSync(path!, "utf8"));
    expect(saved).toMatchObject({ url: "https://app.fake/social/space?thread=new", kind: "LayoutChangedError", title: "Room" });
    expect(saved.hooks[0]).toContain("community.new-thread.composer.input");
    expect(existsSync(path!.replace(/\.json$/, ".png"))).toBe(true);
  });

  test("a page that can't be read leaves no evidence and no second failure", async () => {
    expect(await saveFailure({} as never, join(tmp(), "f"), new Error("x"))).toBeNull();
  });

  test("only the newest failures are kept, each as a pair", () => {
    const dir = tmp();
    for (const s of ["2026-01-01", "2026-01-02", "2026-01-03"]) for (const ext of [".json", ".png"]) writeFileSync(join(dir, s + ext), "");
    pruneFailures(dir, 2);
    expect(readdirSync(dir).sort()).toEqual(["2026-01-02.json", "2026-01-02.png", "2026-01-03.json", "2026-01-03.png"]);
  });
});

test("LayoutChangedError says where the page was, cut short", () => {
  expect(new LayoutChangedError(SITE, "gone").message).toBe("FakeSite: gone (the page layout may have changed).");
  expect(new LayoutChangedError(SITE, "gone", "https://app.fake/a?b=1").message).toContain("the page was at /a?b=1");
  expect(pagePath(`https://app.fake/${"x".repeat(200)}`).length).toBe(80);
});

describe("a failed turn in the kit", () => {
  async function brainWith(status: number, thrown: () => Error) {
    const dataDir = tmp();
    const sitePage = new SitePage("https://app.fake/social/space", status);
    const adapter: SiteAdapter = {
      ...SITE,
      chatUrl: (ref) => `https://app.fake/chat/${ref ?? ""}`,
      turn: async () => {
        throw thrown();
      },
    };
    const context = { pages: () => [sitePage], newPage: async () => sitePage, close: async () => {}, on: () => {} };
    const plugin = defineWebBrain(adapter, { launch: async () => context as never });
    await plugin.init!({ DATA_DIR: dataDir, chats: new ChatStore(new Database(":memory:")), config: {} } as unknown as PluginContext);
    return { brain: getBrain("fakesite") as Brain, dataDir, destroy: () => plugin.destroy!() };
  }
  const send = (brain: Brain) => brain.send({ chatKey: "c", content: "hi", meta: { role: "owner" }, filePaths: [] }, {} as never);

  test("a login error from a signed-in session reaches the owner as a layout change, and the log points at the snapshot", async () => {
    const { brain, dataDir, destroy } = await brainWith(200, () => new LoginRequiredError(SITE));
    try {
      await expect(send(brain)).rejects.toThrow("the session is signed in");
      const [entry] = readJsonl<Record<string, string>>(join(dataDir, "webbrain", "fakesite", "turns.jsonl"), 10).filter((e) => e.event === "error");
      expect(entry).toMatchObject({ kind: "LayoutChangedError", url: "https://app.fake/social/space" });
      expect(existsSync(entry.snapshot)).toBe(true);
    } finally {
      await destroy();
    }
  });

  test("a truly signed-out session still says how to log in", async () => {
    const { brain, destroy } = await brainWith(401, () => new LayoutChangedError(SITE, "the message box never appeared"));
    try {
      await expect(send(brain)).rejects.toThrow("bun run webbrain login fakesite");
    } finally {
      await destroy();
    }
  });
});

test("copyProfile leaves out the lock files and caches", async () => {
  const { copyProfile } = await import("../paths.ts");
  const src = tmp();
  mkdirSync(join(src, "Default", "Cache"), { recursive: true });
  writeFileSync(join(src, "Default", "Cookies"), "c");
  writeFileSync(join(src, "Default", "Cache", "x"), "x");
  writeFileSync(join(src, "SingletonLock"), "");
  const copy = copyProfile(src);
  dirs.push(copy);
  expect(existsSync(join(copy, "Default", "Cookies"))).toBe(true);
  expect(existsSync(join(copy, "Default", "Cache"))).toBe(false);
  expect(existsSync(join(copy, "SingletonLock"))).toBe(false);
});
