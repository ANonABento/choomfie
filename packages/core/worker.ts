#!/usr/bin/env bun
/**
 * Choomfie Worker — disposable child process.
 *
 * Owns: Discord client, plugins, reminders, config, access control, all tool handlers.
 * Spawned by supervisor.ts via Bun.spawn({ ipc }).
 * Communicates with supervisor via IPC messages (see lib/ipc-types.ts).
 */

import { stopListener } from "./lib/listen-dispatch.ts";
import { createContext } from "./lib/context.ts";
import { loadPlugins } from "./lib/plugins.ts";
import { createDiscordClient } from "./lib/discord.ts";
import { registerAllHandlers } from "./lib/interactions.ts";
import { startHeartbeat, stopHeartbeat, clearHeartbeat } from "./lib/heartbeat.ts";
import { startRateLimitAlerts, stopRateLimitAlerts } from "./lib/rate-limit-alerts.ts";
import { getAllTools } from "./lib/tools/index.ts";
import { buildInstructions } from "./lib/mcp-server.ts";
import { registerPermissionRelay } from "./lib/permissions.ts";
import { destroyAll as destroyTyping } from "./lib/typing.ts";
import { McpProxy } from "./lib/mcp-proxy.ts";
import { destroyPlugins } from "./lib/plugin-lifecycle.ts";
import { settleAllRelays } from "./lib/ask-relay.ts";
import { stopPipelines } from "./lib/pipelines/index.ts";
import type { SupervisorMessage, IpcToolDef } from "./lib/ipc-types.ts";
import type { ToolResult } from "./lib/types.ts";
import { errorMessage } from "@choomfie/shared";

type SendableTextChannel = {
  isTextBased(): boolean;
  send(message: string): Promise<unknown>;
};

function isSendableTextChannel(channel: unknown): channel is SendableTextChannel {
  if (!channel || typeof channel !== "object") return false;
  const candidate = channel as Record<string, unknown>;
  return (
    typeof candidate.isTextBased === "function" &&
    candidate.isTextBased() === true &&
    typeof candidate.send === "function"
  );
}

// Initialize context (loads env, config, memory, access list)
const { ctx, discordToken } = await createContext();

// Register built-in buttons / modals / slash commands
await registerAllHandlers();

// Load plugins
ctx.plugins = await loadPlugins(ctx.config);

// Create MCP proxy (forwards notifications to supervisor via IPC)
const mcpProxy = new McpProxy();
ctx.mcp = mcpProxy;

// Register permission relay (uses mcpProxy.setNotificationHandler)
registerPermissionRelay(ctx);

// Create Discord client
ctx.discord = createDiscordClient(ctx);

// Build tool list + instructions for supervisor
const allTools = getAllTools(ctx);
const toolMap = new Map(
  allTools.map((t) => [t.definition.name, t.handler])
);

const instructions = buildInstructions(ctx);

const toolDefs: IpcToolDef[] = allTools.map((t) => t.definition);

// Handle IPC messages from supervisor
process.on("message", async (msg: SupervisorMessage) => {
  if (msg.type === "tool_call") {
    // Start typing when Claude is about to respond to a channel
    // (`ask:` chat ids are interaction relays, not channels — nothing to fetch.)
    if (msg.args?.chat_id && typeof msg.args.chat_id === "string" && !msg.args.chat_id.startsWith("ask:")) {
      try {
        const ch = await ctx.discord.channels.fetch(msg.args.chat_id);
        if (ch?.isTextBased() && "sendTyping" in ch) {
          ch.sendTyping().catch(() => {});
        }
      } catch { /* channel fetch failed, ignore */ }
    }

    const handler = toolMap.get(msg.name);
    let result: ToolResult;
    if (!handler) {
      result = {
        content: [{ type: "text", text: `Unknown tool: ${msg.name}` }],
        isError: true,
      };
    } else {
      try {
        result = await handler(msg.args, ctx, msg.caller ?? { via: "local" });
      } catch (e) {
        result = {
          content: [{ type: "text", text: `Tool error: ${errorMessage(e)}` }],
          isError: true,
        };
      }
    }
    try { process.send?.({ type: "tool_result", id: msg.id, result }); } catch {}
  } else if (msg.type === "restart_confirmation") {
    // Send confirmation to Discord after a worker-requested restart completed
    try {
      const ch = await ctx.discord.channels.fetch(msg.chat_id);
      if (isSendableTextChannel(ch)) {
        await ch.send(`✓ Restarted (${msg.reason})`);
      }
    } catch {}
  } else if (msg.type === "permission_request") {
    await mcpProxy.handlePermissionRequest(msg);
  } else if (msg.type === "shutdown") {
    await shutdown();
  }
});

// Login to Discord and wait for full initialization (plugins, reminders, slash commands)
if (discordToken) {
  // Set up a promise that resolves when the ClientReady handler finishes all async init
  // (owner detection, plugin init, reminder scheduling, slash command deploy)
  const discordReady = Promise.race([
    new Promise<void>((resolve) => {
      ctx._discordReadyResolve = resolve;
    }),
    new Promise<void>((_, reject) =>
      setTimeout(() => reject(new Error("Discord ready timeout (15s)")), 15_000)
    ),
  ]);
  try {
    await ctx.discord.login(discordToken);
    await discordReady;
  } catch (e) {
    // Don't crash — send ready anyway so non-Discord tools (memory, status) still work.
    // Discord tools will error individually when called.
    console.error(`Choomfie Worker: Discord init failed: ${errorMessage(e)}`);
  }
} else {
  console.error(
    "Choomfie Worker: No DISCORD_TOKEN configured. Run /choomfie:configure <token> to set it up."
  );
}

// Signal ready to supervisor (after Discord + plugins are fully initialized)
process.send?.({
  type: "ready",
  tools: toolDefs,
  instructions,
});
// Publish worker liveness + gateway state for the daemon's health monitor
startHeartbeat(ctx, { discordConfigured: Boolean(discordToken) });
// Watch the daemon's plan limits and DM the owner before they bite. No-ops in
// foreground mode, where there is no daemon state to read.
startRateLimitAlerts(ctx);

console.error("Choomfie Worker: ready");

// Graceful shutdown
let shutdownCalled = false;
async function shutdown() {
  if (shutdownCalled) return;
  shutdownCalled = true;
  console.error("Choomfie Worker: shutting down");
  stopHeartbeat();
  stopRateLimitAlerts();
  await clearHeartbeat(ctx.DATA_DIR);
  ctx.reminderScheduler.destroy();
  ctx.birthdayScheduler.destroy();
  destroyTyping();
  stopPipelines();
  stopListener();
  // Before Discord goes away: unanswered "thinking…" replies would otherwise hang.
  await settleAllRelays();
  await destroyPlugins(ctx.plugins);
  try {
    ctx.discord.destroy();
  } catch {}
  ctx.memory.close();
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGHUP", shutdown);
