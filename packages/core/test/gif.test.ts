import { describe, expect, test } from "bun:test";
import { gifMessage, pickUrl, searchGif } from "../lib/gif.ts";

const item = (sizes: Record<string, string>) => ({ id: 1, file: Object.fromEntries(Object.entries(sizes).map(([k, url]) => [k, { gif: { url } }])) });

describe("KLIPY GIFs", () => {
  test("medium first, then any size", () => {
    expect(pickUrl(item({ hd: "h.gif", md: "m.gif", sm: "s.gif" }))).toBe("m.gif");
    expect(pickUrl(item({ xs: "x.gif" }))).toBe("x.gif");
    expect(pickUrl({ id: 2 })).toBeNull();
  });

  test("search: key in the path, the query, a hashed customer id; first usable result", async () => {
    let called = "";
    const fake = (async (url: string) => {
      called = url;
      return new Response(JSON.stringify({ result: true, data: { data: [{ id: 1 }, item({ md: "https://static.klipy.com/a.gif" })] } }));
    }) as unknown as typeof fetch;
    const url = await searchGif("happy dance", { key: "K3Y", who: "123456789", fetch: fake });
    expect(url).toBe("https://static.klipy.com/a.gif");
    expect(called).toStartWith("https://api.klipy.com/api/v1/K3Y/gifs/search?");
    expect(called).toContain("q=happy+dance");
    expect(called).not.toContain("123456789");
    expect(called).toMatch(/customer_id=[0-9a-f]{24}/);
  });

  test("no key or no words: nothing is sent", async () => {
    let calls = 0;
    const fake = (async () => (calls++, new Response("{}"))) as unknown as typeof fetch;
    const saved = process.env.KLIPY_API_KEY;
    delete process.env.KLIPY_API_KEY;
    try {
      expect(await searchGif("cat", { fetch: fake })).toBeNull();
      expect(await searchGif("  ", { key: "k", fetch: fake })).toBeNull();
      expect(calls).toBe(0);
    } finally {
      if (saved) process.env.KLIPY_API_KEY = saved;
    }
  });

  test("an error status throws; no results is null", async () => {
    const bad = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(searchGif("cat", { key: "k", fetch: bad })).rejects.toThrow("401");
    const empty = (async () => new Response(JSON.stringify({ result: true, data: { data: [] } }))) as unknown as typeof fetch;
    expect(await searchGif("cat", { key: "k", fetch: empty })).toBeNull();
  });

  test("the message is the URL as given, with a credit line", () => {
    expect(gifMessage("https://static.klipy.com/a.gif?x=1")).toBe("https://static.klipy.com/a.gif?x=1\n-# via KLIPY");
  });
});
