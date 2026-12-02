#!/usr/bin/env bun
/**
 * A one-tool MCP server a harness CLI starts over stdio (ACP's baseline kind
 * of tool server, which every agent supports): `ask_brain` hands a task to
 * another Choomfie brain and returns its answer. The work is done by the
 * worker (ask-tool.ts), reached on loopback with a per-run token; this file
 * only relays.
 *
 * Env (set by the harness when it starts the session):
 *   CHOOMFIE_ASK_URL    the worker's loopback endpoint
 *   CHOOMFIE_ASK_TOKEN  this run's token
 *   CHOOMFIE_ASK_BRAINS who's there and what each does (for the description)
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ASK_TOOL, askToolDescription } from "./ask-tool-def.ts";

const url = process.env.CHOOMFIE_ASK_URL ?? "";
const token = process.env.CHOOMFIE_ASK_TOKEN ?? "";
const brains = process.env.CHOOMFIE_ASK_BRAINS ?? "";

const server = new Server({ name: "choomfie", version: "1" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: ASK_TOOL, description: askToolDescription(brains), inputSchema: {
    type: "object",
    properties: {
      to: { type: "string", description: "Brain id, e.g. \"free\" or \"gemini-web\"" },
      task: { type: "string", description: "What to do. Self-contained: that brain doesn't see this conversation." },
      model: { type: "string", description: 'For this task only, the model inside that brain (free: a provider "groq" or "groq:<model>"). Default: it picks.' },
    },
    required: ["to", "task"],
  } }],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name !== ASK_TOOL) return { content: [{ type: "text", text: `No tool ${req.params.name}` }], isError: true };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(req.params.arguments ?? {}),
    });
    const body = (await res.json()) as { text?: string; error?: string };
    if (!res.ok || body.error) return { content: [{ type: "text", text: body.error ?? `failed (${res.status})` }], isError: true };
    return { content: [{ type: "text", text: body.text ?? "" }] };
  } catch (e) {
    return { content: [{ type: "text", text: `Choomfie unreachable: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
  }
});

await server.connect(new StdioServerTransport());
