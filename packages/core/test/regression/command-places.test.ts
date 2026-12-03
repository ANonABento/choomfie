/**
 * Where a command works is one required field (`where`). Before it, that was
 * decided in three unconnected places — an `...ANYWHERE` spread (or nothing,
 * silently "servers + bot DM"), handler checks with their own wording, and a
 * hand-kept list in a test — so commands kept landing in one place only, and
 * `/listen` was listed in the bot's DM only to refuse there.
 */
import { describe, expect, test } from "bun:test";
import { ApplicationIntegrationType as IT, InteractionContextType as CT } from "discord.js";
import { installFor, placeOf, placesText, wrongPlace } from "@choomfie/shared";
import type { AppContext } from "../../lib/types.ts";
import { handleInteraction } from "../../lib/interactions.ts";
import { registerCommand } from "../../lib/register.ts";

describe("placeOf", () => {
  test("the interaction's context says where it came from", () => {
    expect(placeOf({ context: CT.Guild, authorizingIntegrationOwners: { [IT.GuildInstall]: "g" } })).toBe("server");
    expect(placeOf({ context: CT.BotDM })).toBe("dm");
    expect(placeOf({ context: CT.PrivateChannel })).toBe("group");
  });

  test("a server reached only through the owner's user install counts as a group DM: the bot isn't there", () => {
    expect(placeOf({ context: CT.Guild, authorizingIntegrationOwners: { [IT.UserInstall]: "u" } })).toBe("group");
  });

  test("no context (older payloads): a guild id means a server", () => {
    expect(placeOf({ guildId: "g" })).toBe("server");
    expect(placeOf({ guildId: null })).toBe("dm");
  });
});

describe("installFor", () => {
  test("only group commands are user-installable", () => {
    expect(installFor(["server", "dm"])).toEqual({ integration_types: [IT.GuildInstall], contexts: [CT.Guild, CT.BotDM] });
    expect(installFor(["server", "dm", "group"]).integration_types).toEqual([IT.GuildInstall, IT.UserInstall]);
    expect(installFor(["server"]).contexts).toEqual([CT.Guild]);
  });
});

test("placesText reads naturally", () => {
  expect(placesText(["server"])).toBe("servers");
  expect(placesText(["server", "dm"])).toBe("servers and the bot's DM");
  expect(placesText(["group", "server", "dm"])).toBe("servers, the bot's DM and group DMs");
  expect(wrongPlace("/x", ["server"], { context: CT.Guild })).toBeNull();
  expect(wrongPlace("/x", ["server"], { context: CT.BotDM })).toBe("`/x` works in servers only.");
});

describe("dispatch", () => {
  let ran = 0;
  registerCommand("places-server-only", {
    data: { name: "places-server-only", description: "test" } as never,
    where: ["server"],
    handler: async () => {
      ran++;
    },
  });

  function fake(context: CT) {
    const replies: { content?: string }[] = [];
    const interaction = {
      commandName: "places-server-only",
      context,
      guildId: context === CT.Guild ? "g" : null,
      authorizingIntegrationOwners: { [IT.GuildInstall]: "g" },
      deferred: false,
      replied: false,
      isAutocomplete: () => false,
      isChatInputCommand: () => true,
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => false,
      isContextMenuCommand: () => false,
      reply: async (r: { content?: string }) => {
        replies.push(r);
      },
    };
    return { interaction, replies };
  }
  const ctx = { plugins: [] } as unknown as AppContext;

  test("a command used outside its `where` (a stale client list) is refused before the handler runs", async () => {
    const { interaction, replies } = fake(CT.BotDM);
    await handleInteraction(interaction as never, ctx);
    expect(ran).toBe(0);
    expect(replies[0].content).toBe("`/places-server-only` works in servers only.");
  });

  test("inside its `where` the handler runs", async () => {
    const { interaction, replies } = fake(CT.Guild);
    await handleInteraction(interaction as never, ctx);
    expect(ran).toBe(1);
    expect(replies).toHaveLength(0);
  });
});
