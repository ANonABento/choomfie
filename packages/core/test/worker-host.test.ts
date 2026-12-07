/**
 * WorkerHost — the worker's lifecycle, shared by the supervisor and the
 * daemon: ready handshake, tool calls, the restart tool, crash respawn.
 * Runs a fake worker script over real Bun IPC.
 */
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";

// Real worker processes: spawning one takes well over a second on a busy machine.
setDefaultTimeout(30_000);
import { join } from "node:path";
import { RESTART_TOOL, WorkerHost } from "../lib/worker-host.ts";

const FAKE = join(import.meta.dir, "fixtures", "fake-worker.ts");
const hosts: WorkerHost[] = [];

function host(env: Record<string, string> = {}, log = (_message: string) => {}) {
  const h = new WorkerHost({ name: "test", workerPath: FAKE, env, log });
  hosts.push(h);
  return h;
}

afterEach(async () => {
  while (hosts.length) await hosts.pop()!.stop();
});

const text = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

describe("WorkerHost", () => {
  test("ready: tools (with restart first) and instructions from the worker", async () => {
    const h = host();
    h.start();
    expect(await h.waitReady(5_000)).toBe(true);
    expect(h.listTools().map((t) => t.name)).toEqual([RESTART_TOOL.name, "echo"]);
    expect(h.instructions).toBe("be nice");
  });

  test("a tool call goes to the worker and its result comes back", async () => {
    const h = host();
    h.start();
    await h.waitReady(5_000);
    expect(text(await h.callTool("echo", { a: 1 }))).toStartWith('echo:{"a":1}:');
  });

  test("the restart tool replaces the worker", async () => {
    const h = host();
    h.start();
    await h.waitReady(5_000);
    const before = h.pid;
    expect(text(await h.callTool("restart", { reason: "test" }))).toContain("Restarted successfully");
    expect(h.pid).not.toBe(before);
    expect(text(await h.callTool("echo", {}))).toEndWith(`:${h.pid}`);
  });

  test("concurrent restarts share one replacement", async () => {
    const logs: string[] = [];
    const h = host({}, (message) => logs.push(message));
    h.start();
    expect(await h.waitReady(5_000)).toBe(true);
    const firstPid = h.pid;
    const results = await Promise.all([h.restart("first"), h.restart("second")]);
    expect(results).toEqual([{ timedOut: false }, { timedOut: false }]);
    expect(h.pid).not.toBe(firstPid);
    expect(logs.filter((line) => line === "spawning worker")).toHaveLength(2);
  });

  test("stopping during restart prevents a replacement", async () => {
    const logs: string[] = [];
    const h = host({}, (message) => logs.push(message));
    h.start();
    expect(await h.waitReady(5_000)).toBe(true);
    const restart = h.callTool("restart", {});
    await h.stop();
    expect((await restart).isError).toBe(true);
    expect(h.pid).toBeUndefined();
    expect(h.ready).toBe(false);
    expect(logs.filter((line) => line === "spawning worker")).toHaveLength(1);
  });

  test("a crashed worker is respawned", async () => {
    const h = host({ FAKE_WORKER_CRASH: "1" });
    h.start();
    await h.waitReady(15_000);
    const first = h.pid;
    // Crashes 50ms after ready; the first respawn waits 1s.
    for (let i = 0; i < 150 && h.pid === first; i++) await new Promise((r) => setTimeout(r, 100));
    expect(h.pid).not.toBe(first);
  });

  test("manual restart cancels a pending crash respawn", async () => {
    const env = { FAKE_WORKER_CRASH: "1" };
    const { promise: crashRecorded, resolve } = Promise.withResolvers<void>();
    const logs: string[] = [];
    const h = host(env, (message) => {
      logs.push(message);
      if (message.includes("respawning in")) resolve();
    });
    h.start();
    await crashRecorded;
    env.FAKE_WORKER_CRASH = "0";
    expect(await h.restart("manual recovery")).toEqual({ timedOut: false });
    await Bun.sleep(1_100);
    expect(logs.filter((line) => line === "spawning worker")).toHaveLength(2);
  });

  test("not ready: a tool call says so instead of hanging", async () => {
    const h = host();
    const r = await h.callTool("echo", {});
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("starting up");
  });
});
