/**
 * Interaction registries — shared between core and plugins.
 *
 * Contains ONLY the registries and register functions.
 * Dispatch logic (handleInteraction, safeHandle) stays in @choomfie/core.
 */

import {
  ApplicationIntegrationType,
  InteractionContextType,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type MessageContextMenuCommandInteraction,
  type ModalSubmitInteraction,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
  type RESTPostAPIContextMenuApplicationCommandsJSONBody,
} from "discord.js";
import type { PluginContext } from "./plugin-context.ts";

/**
 * Discord's hard cap on autocomplete suggestions. Sending more is rejected
 * outright, so every suggester must slice to this.
 */
export const AUTOCOMPLETE_LIMIT = 25;

// --- Handler types ---

export type ButtonHandler = (
  interaction: ButtonInteraction,
  parts: string[],
  ctx: PluginContext
) => Promise<void>;

export type ModalHandler = (
  interaction: ModalSubmitInteraction,
  parts: string[],
  ctx: PluginContext
) => Promise<void>;

export type CommandHandler = (
  interaction: ChatInputCommandInteraction,
  ctx: PluginContext
) => Promise<void>;

/**
 * Suggests values for the option the user is currently typing in.
 *
 * Discord gives the handler 3 seconds and accepts exactly one response, so a
 * suggester must be synchronous work over in-memory data — never a network
 * call. It must also respond even when it has nothing to suggest (with an empty
 * list), or the user sees a stuck "loading options" spinner.
 */
export type AutocompleteHandler = (
  interaction: AutocompleteInteraction,
  ctx: PluginContext
) => Promise<void>;

export interface CommandDef {
  data: RESTPostAPIChatInputApplicationCommandsJSONBody;
  /** Where it works (required): see `Place`. */
  where: readonly Place[];
  handler: CommandHandler;
  autocomplete?: AutocompleteHandler;
}

/** A right-click → Apps command on a message. */
export type MessageMenuHandler = (
  interaction: MessageContextMenuCommandInteraction,
  ctx: PluginContext
) => Promise<void>;

export interface MessageMenuDef {
  data: RESTPostAPIContextMenuApplicationCommandsJSONBody;
  /** Where it works (required): see `Place`. */
  where: readonly Place[];
  handler: MessageMenuHandler;
}

export type AnyCommandBody =
  | RESTPostAPIChatInputApplicationCommandsJSONBody
  | RESTPostAPIContextMenuApplicationCommandsJSONBody;

// --- Registries ---

export const buttonHandlers = new Map<string, ButtonHandler>();
export const modalHandlers = new Map<string, ModalHandler>();
export const commands = new Map<string, CommandDef>();
export const messageMenus = new Map<string, MessageMenuDef>();

// --- Register functions ---

export function registerButtonHandler(prefix: string, handler: ButtonHandler) {
  buttonHandlers.set(prefix, handler);
}

export function registerModalHandler(prefix: string, handler: ModalHandler) {
  modalHandlers.set(prefix, handler);
}

export function registerCommand(name: string, def: CommandDef) {
  commands.set(name, def);
}

export function registerMessageMenu(name: string, def: MessageMenuDef) {
  messageMenus.set(name, def);
}

// --- Where a command works ---

/**
 * The three places Discord can offer a command:
 *
 * - `server`: a server channel or thread the bot is in
 * - `dm`: the bot's own DM
 * - `group`: a group DM (or a server without the bot). Choomfie is there only
 *   as an app installed on the owner's account: it is not a member, sees no
 *   messages, and can answer only through the interaction itself (`botIsAbsent`).
 *
 * Every command says where it works (`where`, required). Discord's install
 * settings are derived from it, and dispatch refuses a command used anywhere
 * else, so "listed here but refuses here" can't be written by accident.
 */
export type Place = "server" | "dm" | "group";
export const PLACES: readonly Place[] = ["server", "dm", "group"];
/** Everywhere the owner is, group DMs included. */
export const EVERYWHERE: readonly Place[] = PLACES;
/** Where the bot itself is: its servers and its DM. */
export const BOT_PLACES: readonly Place[] = ["server", "dm"];

const PLACE_CONTEXT: Record<Place, InteractionContextType> = {
  server: InteractionContextType.Guild,
  dm: InteractionContextType.BotDM,
  group: InteractionContextType.PrivateChannel,
};

/**
 * Discord's install settings for a `where`. Spelled out rather than left
 * unset: an unset `integration_types` falls back to the app's configured
 * install types, so ticking "User Install" in the Developer Portal would
 * otherwise turn every owner command into something usable from any chat.
 * Only a command that works in group DMs is user-installable.
 */
export function installFor(where: readonly Place[]): { integration_types: ApplicationIntegrationType[]; contexts: InteractionContextType[] } {
  return {
    integration_types: where.includes("group")
      ? [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall]
      : [ApplicationIntegrationType.GuildInstall],
    contexts: PLACES.filter((p) => where.includes(p)).map((p) => PLACE_CONTEXT[p]),
  };
}

/**
 * Where an interaction came from. A server interaction the bot's server
 * install doesn't cover (it was used through the owner's user install, in a
 * server without the bot) counts as `group`: the bot is just as absent.
 */
export function placeOf(interaction: {
  context?: InteractionContextType | null;
  guildId?: string | null;
  authorizingIntegrationOwners?: Partial<Record<ApplicationIntegrationType, string>> | null;
}): Place {
  switch (interaction.context) {
    case InteractionContextType.BotDM:
      return "dm";
    case InteractionContextType.PrivateChannel:
      return "group";
    case InteractionContextType.Guild: {
      const owners = interaction.authorizingIntegrationOwners;
      return owners && owners[ApplicationIntegrationType.GuildInstall] === undefined ? "group" : "server";
    }
    default:
      return interaction.guildId ? "server" : "dm";
  }
}

const PLACE_WORDS: Record<Place, string> = { server: "servers", dm: "the bot's DM", group: "group DMs" };

/** "servers and the bot's DM", for docs and refusals. */
export function placesText(where: readonly Place[]): string {
  const words = PLACES.filter((p) => where.includes(p)).map((p) => PLACE_WORDS[p]);
  return words.length < 2 ? (words[0] ?? "nowhere") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** The refusal for a command used outside its `where`; null when it's allowed. */
export function wrongPlace(name: string, where: readonly Place[], interaction: Parameters<typeof placeOf>[0]): string | null {
  if (where.includes(placeOf(interaction))) return null;
  return `\`${name}\` works in ${placesText(where)} only.`;
}

/** Get all command definitions for deploy script */
export function getCommandDefs(): AnyCommandBody[] {
  return [...commands.values(), ...messageMenus.values()].map((c) => ({ ...c.data, ...installFor(c.where) }));
}

/** The "where it works" table in docs/commands.md, from what's registered. */
export function placesTable(): string {
  const tick = (where: readonly Place[], p: Place) => (where.includes(p) ? "✅" : "—");
  return [
    "| Command | Servers | Bot DM | Group DMs |",
    "|---|:-:|:-:|:-:|",
    ...commandPlaces().map(
      (c) => `| ${c.menu ? `**${c.name}** (menu)` : `\`/${c.name}\``} | ${PLACES.map((p) => tick(c.where, p)).join(" | ")} |`
    ),
  ].join("\n");
}

/** Every registered command and menu with where it works, sorted: slash commands first. */
export function commandPlaces(): { name: string; menu: boolean; where: readonly Place[] }[] {
  const slash = [...commands.entries()].map(([name, c]) => ({ name, menu: false, where: c.where }));
  const menus = [...messageMenus.entries()].map(([name, c]) => ({ name, menu: true, where: c.where }));
  return [...slash.sort((a, b) => a.name.localeCompare(b.name)), ...menus.sort((a, b) => a.name.localeCompare(b.name))];
}
