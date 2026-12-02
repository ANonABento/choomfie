/**
 * Config manager — personas, settings, presets.
 *
 * Stored in config.json alongside the database.
 * Personas define how the bot behaves (personality, name, tone).
 * Settings control bot behavior (rate limits, triggers, etc.).
 */

import { readFileSync } from "node:fs";
import { CLAUDE_BRAIN, writeJsonAtomicSync, type SocialsPlatformConfig } from "@choomfie/shared";
import { parsePipelines, type PipelineConfig } from "./pipelines/config.ts";

export interface Persona {
  name: string;
  personality: string;
}

export const VOICE_PIPELINES = ["cascaded", "realtime"] as const;
export type VoicePipelineKind = (typeof VOICE_PIPELINES)[number];

/** Provider names per slot; must match the registries in plugins/voice. */
export const VOICE_PROVIDERS = {
  stt: ["auto", "whisper", "groq", "elevenlabs"],
  tts: ["auto", "kokoro", "edge-tts", "elevenlabs"],
  realtime: ["gemini"],
} as const;

/** Providers that send audio off the machine (privacy toggle, Req 11). */
export const CLOUD_VOICE_PROVIDERS: readonly string[] = ["groq", "elevenlabs", "edge-tts", "gemini"];

export interface VoiceConfig {
  stt: string;
  tts: string;
  ttsSpeed?: number; // 0.5 to 2.0 (default 1.0)
  /** Which pipeline shape to run; cascaded is the local default. */
  pipeline?: VoicePipelineKind;
  /** Realtime provider + model, used when pipeline is "realtime". */
  realtime?: string;
  realtimeModel?: string;
  /** Daily request cap per "provider:model" key (copy from AI Studio). */
  dailyLimits?: Record<string, number>;
  /** Refuse cloud providers for DMs / private memory. */
  blockCloudInPrivate?: boolean;
}

function checkProvider(slot: keyof typeof VOICE_PROVIDERS, name: unknown): void {
  const known: readonly string[] = VOICE_PROVIDERS[slot];
  if (typeof name !== "string" || !known.includes(name)) {
    throw new Error(
      `Unknown voice ${slot} provider: "${String(name)}". Available: ${known.join(", ")}`,
    );
  }
}

/** Validate a voice config block; throws with the bad key named. */
export function parseVoiceConfig(voice: VoiceConfig): VoiceConfig {
  const pipeline = voice.pipeline ?? "cascaded";
  if (!VOICE_PIPELINES.includes(pipeline)) {
    throw new Error(
      `Unknown voice.pipeline: "${String(pipeline)}". Available: ${VOICE_PIPELINES.join(", ")}`,
    );
  }
  checkProvider("stt", voice.stt);
  checkProvider("tts", voice.tts);
  if (pipeline === "realtime" || voice.realtime !== undefined) {
    checkProvider("realtime", voice.realtime);
  }
  for (const [key, limit] of Object.entries(voice.dailyLimits ?? {})) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error(`voice.dailyLimits["${key}"] must be a non-negative integer, got ${String(limit)}`);
    }
  }
  return { ...voice, pipeline };
}

export interface YouTubeConfig extends SocialsPlatformConfig {
    apiKey?: string;       // Optional — for YouTube Data API v3 reads (fallback to yt-dlp)
    clientId?: string;     // Optional — for OAuth (comments)
    clientSecret?: string; // Optional — for OAuth (comments)
}

export interface LinkedInConfig extends SocialsPlatformConfig {
    clientId: string;
    clientSecret: string;
}

export interface RedditConfig extends SocialsPlatformConfig {
    clientId: string;
    clientSecret: string;
    username: string;
    password: string;
}

export interface TwitterConfig extends SocialsPlatformConfig {
  username: string;
  password: string;
  email: string;
}

export interface SocialsConfig {
  youtube?: YouTubeConfig;
  linkedin?: LinkedInConfig;
  reddit?: RedditConfig;
  twitter?: TwitterConfig;
  [key: string]: SocialsPlatformConfig | undefined;
}

/** Session-cycling thresholds for `--daemon` mode. */
export interface DaemonConfig {
  /** Cycle the session once cumulative context reaches this many tokens. */
  tokenThreshold: number;
  /** Cycle the session once it has taken this many turns. */
  turnThreshold: number;
  /** Most Claude sessions running at once (one per thread / channel / DM); idle ones close first. */
  maxSessions: number;
}

export interface Config {
  activePersona: string;
  personas: Record<string, Persona>;
  rateLimitMs: number;
  convoTimeoutMs: number;
  autoSummarize: boolean;
  plugins: string[];
  voice: VoiceConfig;
  socials?: SocialsConfig;
  /**
   * Model every mode runs on — an alias ("opus", "sonnet", "haiku") or a full
   * model id. Unset means Claude Code's own configured default.
   *
   * Top-level, not under `daemon`, because it is not daemon-specific: the
   * daemon passes it to the Agent SDK and the `bin/choomfie` launcher passes
   * the same value to the `claude` CLI as `--model`. It used to live at
   * `daemon.model`, which meant `/model` silently did nothing in foreground
   * mode; `mergeConfig` migrates that key forward.
   */
  model?: string;
  /** Model to fall back to when the primary is overloaded. Unset = no fallback. */
  fallbackModel?: string;
  /**
   * Reasoning effort, every mode (`low`, `medium`, `high`, `xhigh`, `max`).
   * Unset = `medium`: on Discord chat, over half the output tokens were
   * thinking at Claude Code's default.
   */
  effort?: string;
  daemon: DaemonConfig;
  /**
   * Which brain answers in each channel/thread (`/brain <name>`). Absent = claude.
   * Only routing — who may use Choomfie at all stays in access.json.
   */
  brainChannels?: Record<string, string>;
  /** Who answers where `/brain` set nothing: every new channel, thread and DM. Absent = claude. */
  defaultBrain?: string;
  /**
   * Server channels where an @mention is answered inline instead of in a new
   * thread (`/brain threads:false`). Absent = every text channel threads.
   */
  inlineChannels?: string[];
  /** Always-on channels (`/listen`): followed without an @mention, at this chattiness. */
  listenChannels?: Record<string, "quiet" | "normal" | "chatty">;
  /** Who a non-Claude brain answers: the owner only, or everyone on the allowlist. */
  brainAccess?: BrainAccess;
  /**
   * Directories a Claude chat may be started in (`/clear cwd:`), and
   * everything under them. `~` expands. Empty = only the default (the plugin dir).
   * Edited in config.json: it widens what a bypassPermissions session can reach.
   */
  chatRoots?: string[];
  /**
   * Local tools a brain may run through the `pipeline` tool, by name. Edited in
   * config.json, like chatRoots: see lib/pipelines/config.ts.
   */
  pipelines?: unknown;
  [key: string]: unknown;
}

export type BrainAccess = "owner" | "allowlist";

export const DEFAULT_DAEMON_CONFIG: DaemonConfig = {
  tokenThreshold: 120_000,
  turnThreshold: 80,
  maxSessions: 3,
};

const DEFAULT_CONFIG: Config = {
  activePersona: "choomfie",
  personas: {
    choomfie: {
      name: "Choomfie",
      personality:
        "Be casual, friendly, and fun. Talk like a cyberpunk buddy — use slang, be a ride-or-die friend.",
    },
  },
  rateLimitMs: 5000,
  convoTimeoutMs: 5 * 60 * 1000, // 5 min
  autoSummarize: true,
  plugins: [],
  voice: { stt: "auto", tts: "auto", ttsSpeed: 0.7 },
  daemon: { ...DEFAULT_DAEMON_CONFIG },
};

/**
 * Keys that older builds wrote and nothing reads any more. `mergeConfig` drops
 * them, and `ConfigManager` rewrites the file once when it finds one — without
 * that, `Config`'s index signature would wave them straight back through
 * `...saved` and config.json would carry them forever.
 */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export const DEFAULT_EFFORT = "medium";

const REMOVED_CONFIG_KEYS = ["openaiEndpoint"] as const;

function mergeConfig(saved: Partial<Config>): Config {
  const savedPersonas =
    saved.personas && typeof saved.personas === "object"
      ? saved.personas
      : {};
  const savedVoice =
    saved.voice && typeof saved.voice === "object" ? saved.voice : {};
  const savedSocials =
    saved.socials && typeof saved.socials === "object" ? saved.socials : undefined;
  const savedDaemon: Partial<DaemonConfig> & { model?: string; fallbackModel?: string } =
    saved.daemon && typeof saved.daemon === "object" ? saved.daemon : {};

  // Migration: `model`/`fallbackModel` used to live under `daemon`. Adopt the
  // old value when the top-level key is absent, and drop the old one so the
  // next save leaves a single place to look. An explicit top-level value wins —
  // it can only have come from a newer build.
  const model = saved.model ?? savedDaemon.model;
  const fallbackModel = saved.fallbackModel ?? savedDaemon.fallbackModel;

  const carried = { ...saved };
  for (const key of REMOVED_CONFIG_KEYS) delete carried[key];

  return {
    ...DEFAULT_CONFIG,
    ...carried,
    personas: {
      ...DEFAULT_CONFIG.personas,
      ...savedPersonas,
    },
    voice: parseVoiceConfig({
      ...DEFAULT_CONFIG.voice,
      ...savedVoice,
    }),
    ...(savedSocials ? { socials: savedSocials } : {}),
    ...(model ? { model } : {}),
    ...(fallbackModel ? { fallbackModel } : {}),
    daemon: {
      tokenThreshold: savedDaemon.tokenThreshold ?? DEFAULT_DAEMON_CONFIG.tokenThreshold,
      turnThreshold: savedDaemon.turnThreshold ?? DEFAULT_DAEMON_CONFIG.turnThreshold,
      maxSessions: savedDaemon.maxSessions ?? DEFAULT_DAEMON_CONFIG.maxSessions,
    },
  };
}

export class ConfigManager {
  private configPath: string;
  private config: Config;
  private staleKeysOnLoad = false;

  constructor(dataDir: string) {
    this.configPath = `${dataDir}/config.json`;
    this.config = this.load();

    // Write the cleanup back immediately instead of waiting for an unrelated
    // setting change. `mergeConfig` already resolves the old `daemon.model`
    // location and drops removed keys in memory, so without this the file keeps
    // advertising keys nothing reads — exactly the confusion the migration
    // exists to end. Idempotent: the rewritten file has neither, so this fires
    // once per install.
    if (this.staleKeysOnLoad) {
      try {
        this.save();
      } catch {
        // Read-only data dir. The in-memory value is already correct, so a
        // failed cleanup write must not stop the process from booting.
      }
      this.staleKeysOnLoad = false;
    }
  }

  private load(): Config {
    try {
      const raw = readFileSync(this.configPath, "utf-8");
      const saved = JSON.parse(raw) as Partial<Config>;
      const legacyDaemon = saved.daemon as
        | { model?: unknown; fallbackModel?: unknown }
        | undefined;
      const hasLegacyModel =
        !!legacyDaemon &&
        (legacyDaemon.model !== undefined ||
          legacyDaemon.fallbackModel !== undefined);
      const hasRemovedKey = REMOVED_CONFIG_KEYS.some((key) => key in saved);
      this.staleKeysOnLoad = hasLegacyModel || hasRemovedKey;
      return mergeConfig(saved);
    } catch {
      // Unreadable or unparseable file, or a merge that threw. Fall back to
      // defaults in memory, and clear the flag — saving defaults over a file we
      // failed to understand would destroy personas and settings.
      this.staleKeysOnLoad = false;
      return { ...DEFAULT_CONFIG };
    }
  }

  private save() {
    // Atomic: save() runs on every mutation, and a crash mid-write would
    // otherwise truncate config.json and lose personas + settings.
    writeJsonAtomicSync(this.configPath, this.config);
  }

  // --- Persona ---

  getActivePersona(): Persona {
    return (
      this.config.personas[this.config.activePersona] ||
      this.config.personas.choomfie ||
      { name: "Choomfie", personality: "Be casual, friendly, and fun." }
    );
  }

  getActivePersonaKey(): string {
    return this.config.activePersona;
  }

  switchPersona(key: string): Persona | null {
    const persona = this.config.personas[key.toLowerCase()];
    if (!persona) return null;
    this.config.activePersona = key.toLowerCase();
    this.save();
    return persona;
  }

  savePersona(key: string, name: string, personality: string) {
    this.config.personas[key.toLowerCase()] = { name, personality };
    this.save();
  }

  deletePersona(key: string): boolean {
    const k = key.toLowerCase();
    if (k === this.config.activePersona) return false; // can't delete active
    if (!this.config.personas[k]) return false;
    delete this.config.personas[k];
    this.save();
    return true;
  }

  listPersonas(): Array<{ key: string; persona: Persona; active: boolean }> {
    return Object.entries(this.config.personas).map(([key, persona]) => ({
      key,
      persona,
      active: key === this.config.activePersona,
    }));
  }

  // --- Settings ---

  getRateLimitMs(): number {
    return this.config.rateLimitMs;
  }

  setRateLimitMs(ms: number) {
    this.config.rateLimitMs = ms;
    this.save();
  }

  getConvoTimeoutMs(): number {
    return this.config.convoTimeoutMs || 5 * 60 * 1000;
  }

  setConvoTimeoutMs(ms: number) {
    this.config.convoTimeoutMs = ms;
    this.save();
  }

  getAutoSummarize(): boolean {
    return this.config.autoSummarize;
  }

  setAutoSummarize(enabled: boolean) {
    this.config.autoSummarize = enabled;
    this.save();
  }

  // --- Voice ---

  getVoiceConfig(): VoiceConfig {
    return this.config.voice || { stt: "auto", tts: "auto" };
  }

  setVoiceConfig(voice: Partial<VoiceConfig>) {
    this.config.voice = { ...this.config.voice, ...voice };
    this.save();
  }

  // --- Plugins ---

  getEnabledPlugins(): string[] {
    return this.config.plugins || [];
  }

  setEnabledPlugins(names: string[]) {
    this.config.plugins = names;
    this.save();
  }

  // --- Socials ---

  getSocialsConfig(): SocialsConfig | undefined {
    return this.config.socials;
  }

  // --- Model (every mode) ---

  getModel(): string | undefined {
    return this.config.model;
  }

  setModel(model: string | undefined) {
    if (model) this.config.model = model;
    else delete this.config.model;
    this.save();
  }

  getFallbackModel(): string | undefined {
    return this.config.fallbackModel;
  }

  setFallbackModel(model: string | undefined) {
    if (model) this.config.fallbackModel = model;
    else delete this.config.fallbackModel;
    this.save();
  }

  getEffort(): string {
    return this.config.effort ?? DEFAULT_EFFORT;
  }

  setEffort(effort: string | undefined) {
    if (effort && effort !== DEFAULT_EFFORT) this.config.effort = effort;
    else delete this.config.effort;
    this.save();
  }

  // --- Daemon ---

  getDaemonConfig(): DaemonConfig {
    return {
      ...DEFAULT_DAEMON_CONFIG,
      ...this.config.daemon,
    };
  }

  setDaemonConfig(daemon: Partial<DaemonConfig>) {
    this.config.daemon = {
      ...this.getDaemonConfig(),
      ...daemon,
    };
    this.save();
  }

  // --- Brains ---

  /** Pipelines a brain may run (the `pipeline` tool); entries that don't validate are left out. */
  getPipelines(): Map<string, PipelineConfig> {
    const { pipelines, problems } = parsePipelines(this.config.pipelines);
    for (const p of problems) console.error(`[config] ${p}`);
    return pipelines;
  }

  /** Roots a Claude chat may run under, `~` expanded. */
  getChatRoots(): string[] {
    const roots = this.config.chatRoots;
    if (!Array.isArray(roots)) return [];
    const home = process.env.HOME ?? "";
    return roots
      .filter((r): r is string => typeof r === "string" && r.trim() !== "")
      .map((r) => (r.startsWith("~") ? home + r.slice(1) : r));
  }

  /** The brain set directly on this channel/thread, if any. */
  getChannelBrain(channelId: string): string | undefined {
    const map = this.config.brainChannels;
    return map && typeof map === "object" ? map[channelId] : undefined;
  }

  /** Set a channel's brain; `undefined` removes the override (back to claude). */
  setChannelBrain(channelId: string, brainId: string | undefined) {
    const map = { ...(this.config.brainChannels ?? {}) };
    if (brainId) map[channelId] = brainId;
    else delete map[channelId];
    if (Object.keys(map).length) this.config.brainChannels = map;
    else delete this.config.brainChannels;
    this.save();
  }

  /** Whether an @mention in this server channel opens a thread (default yes). */
  getAutoThread(channelId: string): boolean {
    const list = this.config.inlineChannels;
    return !(Array.isArray(list) && list.includes(channelId));
  }

  getListen(channelId: string): "quiet" | "normal" | "chatty" | undefined {
    return this.config.listenChannels?.[channelId];
  }

  listenChannelIds(): string[] {
    return Object.keys(this.config.listenChannels ?? {});
  }

  setListen(channelId: string, level: "quiet" | "normal" | "chatty" | null) {
    const map = { ...(this.config.listenChannels ?? {}) };
    if (level) map[channelId] = level;
    else delete map[channelId];
    if (Object.keys(map).length) this.config.listenChannels = map;
    else delete this.config.listenChannels;
    this.save();
  }

  setAutoThread(channelId: string, on: boolean) {
    const list = (Array.isArray(this.config.inlineChannels) ? this.config.inlineChannels : []).filter(
      (id) => id !== channelId
    );
    if (!on) list.push(channelId);
    if (list.length) this.config.inlineChannels = list;
    else delete this.config.inlineChannels;
    this.save();
  }

  /** The configured default brain id (`claude` when unset). Whether it's loaded is the router's call. */
  getDefaultBrain(): string {
    const b = this.config.defaultBrain;
    return typeof b === "string" && b.trim() ? b.trim().toLowerCase() : CLAUDE_BRAIN;
  }

  setDefaultBrain(id: string) {
    if (id === CLAUDE_BRAIN) delete this.config.defaultBrain;
    else this.config.defaultBrain = id;
    this.save();
  }

  getBrainAccess(): BrainAccess {
    return this.config.brainAccess === "allowlist" ? "allowlist" : "owner";
  }

  setBrainAccess(access: BrainAccess) {
    if (access === "owner") delete this.config.brainAccess;
    else this.config.brainAccess = access;
    this.save();
  }

  // --- Free brain (the `free` section belongs to the free plugin; only these two are adjustable from /config) ---

  private freeSection(): Record<string, unknown> {
    const f = this.config.free;
    return f && typeof f === "object" && !Array.isArray(f) ? (f as Record<string, unknown>) : {};
  }

  /** Providers turned off with `free.providers.<id>.enabled: false`. */
  getFreeProvidersOff(): string[] {
    const providers = this.freeSection().providers;
    if (!providers || typeof providers !== "object") return [];
    return Object.entries(providers as Record<string, unknown>)
      .filter(([, v]) => !!v && typeof v === "object" && (v as { enabled?: unknown }).enabled === false)
      .map(([id]) => id)
      .sort();
  }

  /** Turn exactly these providers off; others lose only their `enabled: false` (their other settings stay). */
  setFreeProvidersOff(ids: string[]) {
    const free = { ...this.freeSection() };
    const providers: Record<string, Record<string, unknown>> = {};
    for (const [id, v] of Object.entries((free.providers as Record<string, unknown>) ?? {})) {
      if (v && typeof v === "object") providers[id] = { ...(v as Record<string, unknown>) };
    }
    for (const [id, v] of Object.entries(providers)) {
      if (v.enabled === false && !ids.includes(id)) delete v.enabled;
      if (!Object.keys(v).length) delete providers[id];
    }
    for (const id of ids) providers[id] = { ...providers[id], enabled: false };
    if (Object.keys(providers).length) free.providers = providers;
    else delete free.providers;
    if (Object.keys(free).length) this.config.free = free;
    else delete this.config.free;
    this.save();
  }

  /** The `-# via <provider> · <model>` line under free answers. */
  getFreeFooter(): boolean {
    return this.freeSection().footer === true;
  }

  setFreeFooter(on: boolean) {
    const free = { ...this.freeSection() };
    if (on) free.footer = true;
    else delete free.footer;
    if (Object.keys(free).length) this.config.free = free;
    else delete this.config.free;
    this.save();
  }

  // --- Full config ---

  getConfig(): Config {
    return { ...this.config };
  }
}
