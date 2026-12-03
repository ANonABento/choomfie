/**
 * @choomfie/shared — shared types, utilities, and registries.
 *
 * Re-exports everything for convenient single-import usage:
 *   import { Plugin, ToolDef, text, err, nowUTC, VERSION } from "@choomfie/shared";
 */

// Types + helpers
export type { Plugin, ToolDef, ToolResult } from "./types.ts";
export { text, err } from "./types.ts";
export { errorMessage, parseResetAt, QuotaReachedError, isQuotaReached, mediaKindOf, type MediaKind } from "./errors.ts";
export { JsonlLog, readJsonl, nowIso } from "./jsonl-log.ts";
export { fitForDiscord, fitFile, findFfmpeg, parseDuration, videoBitrates, FIT_TARGET_BYTES } from "./media-fit.ts";
export { shareFile, sharedFilePath, sweepSharedFiles, safeName, SHARE_TTL_MS } from "./shared-files.ts";

// Plugin context
export type { PluginContext, PluginConfig, McpTransport, NotificationMessage, SocialsConfig, SocialsPlatformConfig, ChoomfieConfig } from "./plugin-context.ts";

// Time utilities
export {
  MS_PER_MIN,
  MS_PER_HOUR,
  MS_PER_DAY,
  toSQLiteDatetime,
  nowUTC,
  dateToSQLite,
  fromSQLiteDatetime,
  formatDuration,
  relativeTime,
  parseNaturalTime,
  isValidTimeZone,
  normalizeTimeZone,
  getZonedParts,
  zonedTimeToUtc,
  addZonedCalendarDays,
  addZonedCalendarMonths,
  isValidCron,
} from "./time.ts";

// Version
export { VERSION } from "./version.ts";
export {
  writeFileAtomic,
  writeFileAtomicSync,
  writeJsonAtomic,
  writeJsonAtomicSync,
  type AtomicWriteOptions,
} from "./atomic-file.ts";
export {
  CHOOMFIE_PROCESS_MARKERS,
  CHOOMFIE_DAEMON_MARKER,
  isChoomfieCommand,
  isChoomfieDaemonCommand,
  readLiveDaemonPid,
  readPidFile,
  processCommand,
  isChoomfieProcessAlive,
  readLiveChoomfiePid,
} from "./pid-utils.ts";
export {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_STALE_MS,
  workerHealthPath,
  isHeartbeatStale,
  parseWorkerHeartbeat,
  type WorkerHeartbeat,
} from "./worker-health.ts";
export {
  CONTROL_POLL_INTERVAL_MS,
  CONTROL_REQUEST_STALE_MS,
  STOP_REQUEST_STALE_MS,
  daemonControlPath,
  isControlRequestStale,
  parseDaemonControlRequest,
  type DaemonControlCommand,
  type DaemonControlRequest,
} from "./daemon-control.ts";
export {
  INCOMING_POLL_INTERVAL_MS,
  INCOMING_MESSAGE_STALE_MS,
  INCOMING_MAX_PENDING,
  daemonIncomingDir,
  INBOUND_LOCATION_KEY,
  inboundMessageFilename,
  parseInboundMessage,
  isInboundMessageStale,
  isDaemonOwnedProcess,
  type InboundMessage,
} from "./daemon-incoming.ts";

// Paths
export {
  findMonorepoRoot,
  resolveDataDir,
  DEFAULT_DATA_DIR_SUFFIX,
  chatHomeDir,
  legacyChatHomeDir,
} from "./paths.ts";

// Secret-file helpers
export {
  SECRET_FILE_MODE,
  writeSecretFile,
  writeSecretFileSync,
} from "./secret-file.ts";

// Interaction registries
export {
  registerButtonHandler,
  registerModalHandler,
  registerCommand,
  getCommandDefs,
  buttonHandlers,
  modalHandlers,
  commands,
  messageMenus,
  registerMessageMenu,
  AUTOCOMPLETE_LIMIT,
  PLACES,
  EVERYWHERE,
  BOT_PLACES,
  installFor,
  placeOf,
  placesText,
  wrongPlace,
  commandPlaces,
  placesTable,
} from "./interactions.ts";
export type {
  ButtonHandler,
  ModalHandler,
  CommandHandler,
  AutocompleteHandler,
  CommandDef,
  MessageMenuDef,
  MessageMenuHandler,
  AnyCommandBody,
  Place,
} from "./interactions.ts";

// Brains (alternative Discord responders)
export {
  CLAUDE_BRAIN,
  registerBrain,
  unregisterBrain,
  getBrain,
  listBrainIds,
  isBrainId,
  brainLabel,
  brainChoices,
  unknownBrainText,
  setBrainPoster,
  pushBrainReply,
  awaitLateReply,
  framePrompt,
  brainDirectory,
  brainsWith,
  setBrainAsker,
  askBrain,
  DELEGATION_DEPTH,
  MAX_DELEGATION_DEPTH,
  NO_LOCAL_TOOLS,
  type Capability,
  type AskRequest,
  type AskResult,
  type Brain,
  type BrainMessage,
  type BrainReply,
  type BrainFile,
  type BrainApproval,
  type BrainMode,
  type BrainModel,
  type BrainTask,
  type UsageAccount,
  type UsageGroup,
  type UsageMeter,
  parseTaskList,
  taskRepo,
  fileBatches,
  DISCORD_MESSAGE_FILES,
  DISCORD_MESSAGE_BYTES,
} from "./brains.ts";

// Chats (location → conversation bindings)
export { CHAT_TITLE_MAX, UNTITLED_CHAT, titleFrom, type ChatRecord, type ChatsApi } from "./chat.ts";
export { statusLine, quiet, type StatusLine } from "./status-line.ts";
