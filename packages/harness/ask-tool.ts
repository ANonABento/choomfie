/**
 * Lets a harness (agy, OpenCode) ask another brain mid-task, the way Claude
 * uses `delegate`: a loopback endpoint in the worker, and a stdio tool server
 * (ask-server.ts) the CLI starts for the session, with a token per run.
 *
 * Only for the owner's runs: a run for anyone else gets no tool. The answer
 * comes back to the harness; files the other brain made are saved and their
 * paths given. Depth-limited like every hand-off (no loops).
 */

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { askBrain, brainDirectory } from "@choomfie/shared";

/** ACP's stdio tool server: the CLI starts `command args` with `env`. */
export interface AcpStdioServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

interface Run {
  /** The harness's own brain id (it can't ask itself). */
  self: string;
  from: string;
  /** Its own conversation key with whoever it asks. */
  conversation: string;
  depth: number;
}

const runs = new Map<string, Run>();
let endpoint: { url: string; stop(): void } | null = null;

/** The worker's side: answer `ask_brain` calls for runs that are open. */
export async function handleAsk(req: Request, ask = askBrain): Promise<Response> {
  const json = (status: number, body: unknown) => Response.json(body, { status });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  const run = runs.get((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
  if (!run) return json(401, { error: "this run has ended" });
  const body = (await req.json().catch(() => ({}))) as { to?: unknown; task?: unknown; model?: unknown };
  const to = typeof body.to === "string" ? body.to.trim() : "";
  const task = typeof body.task === "string" ? body.task.trim() : "";
  if (!to || !task) return json(400, { error: "`to` and `task` are required" });
  if (to === run.self) return json(400, { error: "that's you — do it yourself" });
  try {
    const r = await ask({ to, task, conversation: run.conversation, from: run.from, depth: run.depth, ...(typeof body.model === "string" && body.model ? { model: body.model } : {}) });
    const files = r.files.length ? `\n\nFiles it made (saved on this computer):\n${r.files.join("\n")}` : "";
    return json(200, { text: `${r.label}: ${r.text}${files}` });
  } catch (e) {
    return json(200, { error: e instanceof Error ? e.message : String(e) });
  }
}

function ensureEndpoint(): { url: string } {
  if (endpoint) return endpoint;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, s) => {
      s.timeout(req, 0); // another brain can take minutes
      return handleAsk(req);
    },
  });
  endpoint = { url: `http://127.0.0.1:${server.port}/ask`, stop: () => server.stop(true) };
  return endpoint;
}

/** Open a run's tool: the stdio server to hand the CLI, and `close` once the run ends. */
export function openAskRun(run: Run): { server: AcpStdioServer; close(): void } {
  const { url } = ensureEndpoint();
  const token = randomBytes(24).toString("base64url");
  runs.set(token, run);
  return {
    server: {
      name: "choomfie",
      command: process.execPath,
      args: [join(import.meta.dir, "ask-server.ts")],
      env: [
        { name: "CHOOMFIE_ASK_URL", value: url },
        { name: "CHOOMFIE_ASK_TOKEN", value: token },
        { name: "CHOOMFIE_ASK_BRAINS", value: brainDirectory([run.self]) },
      ],
    },
    close: () => void runs.delete(token),
  };
}

/** Worker shutdown. */
export function stopAskEndpoint(): void {
  endpoint?.stop();
  endpoint = null;
  runs.clear();
}
