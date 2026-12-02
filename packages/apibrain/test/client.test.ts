import { describe, expect, test } from "bun:test";
import { chatCompletion, classifyFailure, listModels, parseDuration, parseRateHeaders, stripThinking } from "../client.ts";
import { ProviderError } from "../errors.ts";
import { fail, fakeFetch, ok } from "./fakes.ts";

describe("parseDuration", () => {
  test("provider formats", () => {
    expect(parseDuration("2m59.5s")).toBe(179_500);
    expect(parseDuration("250ms")).toBe(250);
    expect(parseDuration("30")).toBe(30_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(parseDuration(String(10_000 + 5_000), 0)).toBe(15_000_000); // plain seconds
    expect(parseDuration(String(2e12 + 5_000), 2e12)).toBe(5_000); // epoch ms
    expect(parseDuration(undefined)).toBeUndefined();
  });

  test("rate headers", () => {
    const snap = parseRateHeaders(new Headers({ "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "12s", "retry-after": "3" }));
    expect(snap).toEqual({ remainingRequests: 0, resetRequestsMs: 12_000, retryAfterMs: 3_000 });
  });
});

describe("classifyFailure", () => {
  const kind = (status: number, body = "") => classifyFailure(status, body).kind;
  test("maps statuses and bodies to kinds", () => {
    expect(kind(401)).toBe("auth");
    expect(kind(429, "Rate limit reached for requests per minute")).toBe("rate_limit");
    expect(kind(429, "Rate limit exceeded: free-models-per-day")).toBe("quota");
    expect(kind(429, "Request too large for model: tokens per minute (TPM) limit")).toBe("rate_limit");
    expect(kind(400, "The model `llama3-8b` has been decommissioned")).toBe("model_gone");
    expect(kind(404)).toBe("model_gone");
    expect(kind(400, "This model's maximum context length is 8192 tokens")).toBe("too_large");
    expect(kind(503)).toBe("server");
    expect(kind(402, "Insufficient credits")).toBe("quota");
    expect(kind(400, "temperature must be <= 2")).toBe("bad_request");
    // SambaNova: the whole account needs a card. Z.ai: this model costs money, the free ones don't.
    expect(kind(402, '{"error":{"balance_units":0,"code":"PAYMENT_METHOD_REQUIRED","message":"A payment method is required"}}')).toBe("no_credit");
    expect(kind(401, '{"error":{"code":"PAID_MODEL_AUTH_REQUIRED","message":"You need to sign in to use this model."}}')).toBe("not_free");
    expect(kind(429, '{"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}')).toBe("not_free");
  });

  test("retry-after rides along on rate limits", () => {
    expect(classifyFailure(429, "", { retryAfterMs: 7_000 }).retryAfterMs).toBe(7_000);
  });
});

describe("chatCompletion", () => {
  test("posts an OpenAI request and reads the answer", async () => {
    const f = fakeFetch(() => ok("<think>hmm</think>Hello!", {}, { "x-ratelimit-remaining-requests": "9" }));
    const r = await chatCompletion({ baseURL: "https://x/v1", apiKey: "k", model: "m1", messages: [{ role: "user", content: "hi" }], maxTokens: 50 }, f);
    expect(r.text).toBe("Hello!");
    expect(r.usage).toEqual({ prompt: 10, completion: 5 });
    expect(r.rate.remainingRequests).toBe(9);
    expect(f.calls[0].url).toBe("https://x/v1/chat/completions");
    expect(f.calls[0].auth).toBe("Bearer k");
    expect(f.calls[0].body).toMatchObject({ model: "m1", max_tokens: 50, stream: true });
  });

  test("an error inside a 200 is still an error", async () => {
    const f = fakeFetch(() => new Response(JSON.stringify({ error: { code: 429, message: "Rate limit exceeded" } })));
    const e = await chatCompletion({ baseURL: "u", model: "m", messages: [] }, f).catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe("rate_limit");
  });

  test("network failures and timeouts are typed", async () => {
    const boom = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    expect((await chatCompletion({ baseURL: "u", model: "m", messages: [] }, boom).catch((x) => x)).kind).toBe("network");
    const slow = fakeFetch(() => new Promise<Response>(() => {}));
    const hang = (async (url: string, init?: RequestInit) => {
      await new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
      return slow(url, init);
    }) as typeof fetch;
    expect((await chatCompletion({ baseURL: "u", model: "m", messages: [], timeoutMs: 20 }, hang).catch((x) => x)).kind).toBe("timeout");
  });

  test("4xx bodies are classified", async () => {
    const f = fakeFetch(() => fail(401, "invalid api key"));
    expect((await chatCompletion({ baseURL: "u", model: "m", messages: [] }, f).catch((x) => x)).kind).toBe("auth");
  });
});

test("listModels reads OpenAI and Gemini shapes", async () => {
  const f = fakeFetch(() =>
    new Response(JSON.stringify({ data: [{ id: "a:free", pricing: { prompt: "0", completion: "0" }, context_length: 1000 }, { id: "models/gemini-x" }] }))
  );
  expect(await listModels("u", "k", undefined, f)).toEqual([
    { id: "a:free", pricing: { prompt: 0, completion: 0 }, contextLength: 1000 },
    { id: "gemini-x" },
  ]);
});

test("stripThinking", () => {
  expect(stripThinking("<think>\nplan\n</think>\n\nAnswer")).toBe("Answer");
  expect(stripThinking("plan, plan\n</think>\nAnswer")).toBe("Answer");
  expect(stripThinking("Answer<think>cut off mid-thou")).toBe("Answer");
});

/** An SSE response that sends `pieces` with `gapMs` between them (never ends if `hang`). */
function sse(pieces: unknown[], opts: { gapMs?: number; hang?: boolean; headers?: Record<string, string> } = {}) {
  const enc = new TextEncoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      for (const p of pieces) {
        await new Promise((r) => (timer = setTimeout(r, opts.gapMs ?? 0)));
        c.enqueue(enc.encode(typeof p === "string" ? p : `data: ${JSON.stringify(p)}\n\n`));
      }
      if (!opts.hang) {
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      }
    },
    cancel() {
      clearTimeout(timer);
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", ...opts.headers } });
}
const delta = (content: string, extra: Record<string, unknown> = {}) => ({ model: "m-real", choices: [{ delta: { content } }], ...extra });
const req = (over: Record<string, unknown> = {}) => ({ baseURL: `https://x${Math.random()}/v1`, apiKey: "k", model: "m1", messages: [{ role: "user" as const, content: "hi" }], ...over });

describe("chatCompletion — streaming", () => {
  test("puts the pieces back together; usage when sent, Groq's x_groq too", async () => {
    const r = await chatCompletion(req(), async () => sse([": keep-alive\n\n", delta("Hel"), delta("lo!"), { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }]));
    expect(r.text).toBe("Hello!");
    expect(r.model).toBe("m-real");
    expect(r.usage).toEqual({ prompt: 7, completion: 2 });
    const g = await chatCompletion(req(), async () => sse([delta("ok"), { choices: [{ delta: {} }], x_groq: { usage: { prompt_tokens: 3, completion_tokens: 1 } } }]));
    expect(g.usage).toEqual({ prompt: 3, completion: 1 });
  });

  test("no usage in the stream: the answer is estimated, so quotas still count", async () => {
    const r = await chatCompletion(req(), async () => sse([delta("x".repeat(40))]));
    expect(r.usage).toEqual({ prompt: 0, completion: 10 });
  });

  test("thinking is stripped and flagged; an error piece is an error", async () => {
    const r = await chatCompletion(req(), async () => sse([{ choices: [{ delta: { reasoning: "hmm" } }] }, delta("Answer")]));
    expect(r.text).toBe("Answer");
    expect(r.reasoned).toBe(true);
    await expect(chatCompletion(req(), async () => sse([{ error: { code: 429, message: "Rate limit exceeded" } }]))).rejects.toMatchObject({ kind: "rate_limit" });
  });

  test("silent before the first piece: a timeout after silenceMs, not the full limit", async () => {
    const t0 = Date.now();
    const hung = ((_: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as never;
    const e = await chatCompletion(req({ silenceMs: 60, timeoutMs: 5_000 }), hung).catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  test("goes silent mid-answer: a timeout", async () => {
    const e = await chatCompletion(req({ silenceMs: 60 }), async () => sse([delta("Hel")], { hang: true })).catch((x) => x);
    expect(e.kind).toBe("timeout");
  });

  test("slow but steady: longer than silenceMs in all, still answered", async () => {
    const r = await chatCompletion(req({ silenceMs: 80 }), async () => sse([delta("a"), delta("b"), delta("c"), delta("d")], { gapMs: 50 }));
    expect(r.text).toBe("abcd");
  });

  test("a stream labelled as plain text is still read as a stream", async () => {
    const body = `data: ${JSON.stringify(delta("Hi"))}\n\ndata: ${JSON.stringify(delta(" there"))}\n\ndata: [DONE]\n\n`;
    const r = await chatCompletion(req(), async () => new Response(body, { headers: { "content-type": "text/plain" } }));
    expect(r.text).toBe("Hi there");
  });

  test("a provider that ignores stream and answers in one piece is read as before", async () => {
    const r = await chatCompletion(req(), async () => ok("plain"));
    expect(r.text).toBe("plain");
  });

  test("a provider that refuses streaming is asked again in one piece, and remembered", async () => {
    const f = fakeFetch((call) => (call.body.stream ? fail(422, '{"detail":"Extra inputs are not permitted: stream"}') : ok("fine")));
    const base = req();
    expect((await chatCompletion(base, f)).text).toBe("fine");
    expect(f.calls.map((c) => c.body.stream)).toEqual([true, false]);
    await chatCompletion(base, f);
    expect(f.calls.map((c) => c.body.stream)).toEqual([true, false, false]);
  });

  test("/stop is not the provider's fault", async () => {
    const stop = new AbortController();
    const p = chatCompletion(req({ signal: stop.signal }), async () => sse([delta("a")], { hang: true }));
    setTimeout(() => stop.abort(), 20);
    const e = await p.catch((x) => x);
    expect(e).not.toBeInstanceOf(ProviderError);
  });
});
