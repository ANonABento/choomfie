/**
 * Tests for the adjustable-settings registry behind `/config`.
 *
 * The registry exists because ConfigManager's setters had no callers for a long
 * time — settings were only changeable by hand-editing config.json. These tests
 * guard the two properties that made that possible: every declared setting is
 * actually wired to the config, and a bad value is rejected rather than stored.
 */
import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTOCOMPLETE_LIMIT } from "@choomfie/shared";
import { ConfigManager } from "../lib/config.ts";
import {
  MODEL_SETTING_KEY,
  SETTINGS,
  findSetting,
  suggestValues,
  parseModel,
} from "../lib/settings.ts";

const dirs: string[] = [];
function newConfig(): { config: ConfigManager; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "choomfie-settings-"));
  dirs.push(dir);
  return { config: new ConfigManager(dir), dir };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("settings registry", () => {
  test("every setting reads a real value and has a unique key", () => {
    const { config } = newConfig();
    const keys = SETTINGS.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.length).toBeGreaterThan(0);

    for (const setting of SETTINGS) {
      expect(setting.read(config)).toBeString();
      expect(setting.read(config).length).toBeGreaterThan(0);
      expect(setting.description.length).toBeGreaterThan(0);
      expect(setting.example.length).toBeGreaterThan(0);
    }
  });

  test("Discord's 25-choice cap on a slash command option is respected", () => {
    expect(SETTINGS.length).toBeLessThanOrEqual(25);
  });

  test("findSetting is case-insensitive and rejects unknown keys", () => {
    expect(findSetting("rateLimitMs")?.key).toBe("rateLimitMs");
    expect(findSetting("RATELIMITMS")?.key).toBe("rateLimitMs");
    expect(findSetting("  daemon.turnThreshold  ")?.key).toBe("daemon.turnThreshold");
    expect(findSetting("nope")).toBeUndefined();
  });

  test("every write is persisted to config.json, not just held in memory", () => {
    // The whole point: a setting changed from Discord must survive a restart.
    const { config, dir } = newConfig();
    findSetting("rateLimitMs")!.write(config, "12s");
    findSetting("daemon.turnThreshold")!.write(config, "42");

    const onDisk = JSON.parse(readFileSync(join(dir, "config.json"), "utf-8"));
    expect(onDisk.rateLimitMs).toBe(12_000);
    expect(onDisk.daemon.turnThreshold).toBe(42);

    const reloaded = new ConfigManager(dir);
    expect(reloaded.getRateLimitMs()).toBe(12_000);
    expect(reloaded.getDaemonConfig().turnThreshold).toBe(42);
  });
});

describe("duration settings", () => {
  test("accepts bare milliseconds and suffixed durations", () => {
    const { config } = newConfig();
    const rateLimit = findSetting("rateLimitMs")!;

    expect(rateLimit.write(config, "3000").ok).toBe(true);
    expect(config.getRateLimitMs()).toBe(3000);

    expect(rateLimit.write(config, "8s").ok).toBe(true);
    expect(config.getRateLimitMs()).toBe(8000);

    expect(rateLimit.write(config, "2m").ok).toBe(true);
    expect(config.getRateLimitMs()).toBe(120_000);
  });

  test("rejects junk and out-of-range values without writing", () => {
    const { config } = newConfig();
    const rateLimit = findSetting("rateLimitMs")!;
    rateLimit.write(config, "5s");

    for (const bad of ["soon", "-5", "5 seconds", "1e9", ""]) {
      expect(rateLimit.write(config, bad).ok).toBe(false);
    }
    // An hour-long per-user cooldown is a typo, not a preference.
    expect(rateLimit.write(config, "1h").ok).toBe(false);

    // None of the rejects changed anything.
    expect(config.getRateLimitMs()).toBe(5000);
  });

  test("formats durations back in the unit they were given", () => {
    const { config } = newConfig();
    const rateLimit = findSetting("rateLimitMs")!;
    expect(rateLimit.write(config, "8s").value).toBe("8s");
    expect(rateLimit.write(config, "2m").value).toBe("2m");
    expect(rateLimit.write(config, "1500").value).toBe("1500ms");
    expect(rateLimit.write(config, "0").value).toBe("0ms (off)");
  });
});

describe("model settings", () => {
  test("parseModel: a single token, or `default` for none", () => {
    expect(parseModel("sonnet")).toEqual({ ok: true, value: "sonnet" });
    expect(parseModel(" default ")).toEqual({ ok: true, value: undefined });
    expect(parseModel("two words").ok).toBe(false);
  });


  test("stores an alias or a full model id", () => {
    const { config } = newConfig();
    const model = findSetting("model")!;

    expect(model.write(config, "opus").ok).toBe(true);
    expect(config.getModel()).toBe("opus");

    expect(model.write(config, "claude-opus-5").ok).toBe(true);
    expect(config.getModel()).toBe("claude-opus-5");
  });

  test("`default` clears it back to Claude Code's own default", () => {
    const { config, dir } = newConfig();
    const model = findSetting("model")!;
    model.write(config, "haiku");

    expect(model.write(config, "default").ok).toBe(true);
    expect(config.getModel()).toBeUndefined();
    expect(model.read(config)).toBe("Claude Code default");

    // An unset model must be absent from the file, not written as null —
    // createSession omits the SDK option entirely when it is undefined.
    const onDisk = JSON.parse(readFileSync(join(dir, "config.json"), "utf-8"));
    expect("model" in onDisk).toBe(false);
  });

  test("adopts a model left at the old `daemon.model` location", () => {
    // Before the model became universal it lived under `daemon`, where the
    // foreground launcher never looked. A config written by that build must
    // keep working and must end up with one place to look, not two.
    const dir = mkdtempSync(join(tmpdir(), "choomfie-settings-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        daemon: { tokenThreshold: 99_000, turnThreshold: 42, model: "sonnet" },
      }),
    );

    const config = new ConfigManager(dir);
    expect(config.getModel()).toBe("sonnet");
    expect(config.getDaemonConfig().tokenThreshold).toBe(99_000);
    expect(config.getDaemonConfig().turnThreshold).toBe(42);

    // The stale key is gone the moment the config loads — not deferred until
    // some unrelated setting happens to be changed. A file left half-migrated
    // shows a `daemon.model` that nothing reads, which is the exact confusion
    // this migration exists to end.
    const afterLoad = JSON.parse(readFileSync(join(dir, "config.json"), "utf-8"));
    expect(afterLoad.model).toBe("sonnet");
    expect("model" in afterLoad.daemon).toBe(false);
    expect(afterLoad.daemon.tokenThreshold).toBe(99_000);

    config.setModel("haiku");
    const onDisk = JSON.parse(readFileSync(join(dir, "config.json"), "utf-8"));
    expect(onDisk.model).toBe("haiku");
    expect("model" in onDisk.daemon).toBe(false);
  });

  test("drops a removed `openaiEndpoint` block and rewrites the file", () => {
    // The endpoint is gone, but Config carries an index signature, so a saved
    // block would otherwise survive `...saved` and sit in config.json forever.
    const dir = mkdtempSync(join(tmpdir(), "choomfie-settings-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        activePersona: "choomfie",
        openaiEndpoint: { enabled: false, port: 4141, models: { default: "x" } },
      }),
    );

    const config = new ConfigManager(dir);
    expect("openaiEndpoint" in config.getConfig()).toBe(false);

    const onDisk = JSON.parse(readFileSync(join(dir, "config.json"), "utf-8"));
    expect("openaiEndpoint" in onDisk).toBe(false);
    expect(onDisk.activePersona).toBe("choomfie");
  });

  test("drops the retired `convoTimeoutMs`; listenChannels round-trips", () => {
    const dir = mkdtempSync(join(tmpdir(), "choomfie-settings-"));
    dirs.push(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ activePersona: "choomfie", convoTimeoutMs: 300000 }));
    const config = new ConfigManager(dir);
    expect("convoTimeoutMs" in config.getConfig()).toBe(false);
    config.setListen("c1", "chatty");
    expect(new ConfigManager(dir).getListen("c1")).toBe("chatty");
    expect(new ConfigManager(dir).listenChannelIds()).toEqual(["c1"]);
    config.setListen("c1", null);
    expect("listenChannels" in JSON.parse(readFileSync(join(dir, "config.json"), "utf-8"))).toBe(false);
  });

  test("a config with no legacy key is not rewritten on load", () => {
    // The migration write must be a one-shot. Rewriting on every construction
    // would mean every process that reads config (supervisor, worker, scripts)
    // races to write it, for no gain.
    const dir = mkdtempSync(join(tmpdir(), "choomfie-settings-"));
    dirs.push(dir);
    const original = JSON.stringify({ model: "opus", activePersona: "choomfie" });
    writeFileSync(join(dir, "config.json"), original);

    new ConfigManager(dir);
    expect(readFileSync(join(dir, "config.json"), "utf-8")).toBe(original);
  });

  test("rejects values that cannot be a model id", () => {
    const { config } = newConfig();
    const model = findSetting("model")!;
    expect(model.write(config, "claude opus 5").ok).toBe(false);
    expect(model.write(config, "  ").ok).toBe(false);
    expect(model.write(config, "x".repeat(200)).ok).toBe(false);
    expect(config.getModel()).toBeUndefined();
  });
});

describe("count settings", () => {
  test("accepts digit grouping and rejects out-of-range values", () => {
    const { config } = newConfig();
    const tokens = findSetting("daemon.tokenThreshold")!;

    expect(tokens.write(config, "200,000").ok).toBe(true);
    expect(config.getDaemonConfig().tokenThreshold).toBe(200_000);

    // Below the floor a session would cycle before it could do anything.
    expect(tokens.write(config, "500").ok).toBe(false);
    expect(config.getDaemonConfig().tokenThreshold).toBe(200_000);
  });

  test("`default` restores the shipped threshold", () => {
    const { config } = newConfig();
    const turns = findSetting("daemon.turnThreshold")!;
    turns.write(config, "10");
    expect(turns.write(config, "default").ok).toBe(true);
    expect(config.getDaemonConfig().turnThreshold).toBe(80);
  });
});

describe("autocomplete suggestions", () => {
  test("every suggestion a setting offers is one it would actually accept", () => {
    // A picker that offers a value the validator rejects is worse than no
    // picker — the user clicks a listed option and is told no.
    for (const setting of SETTINGS) {
      const { config } = newConfig();
      for (const suggestion of setting.suggestions) {
        const result = setting.write(config, suggestion);
        expect(`${setting.key}=${suggestion}: ${result.error ?? "ok"}`).toBe(
          `${setting.key}=${suggestion}: ok`,
        );
      }
    }
  });

  test("an empty query offers everything; a query narrows by substring", () => {
    const model = findSetting(MODEL_SETTING_KEY)!;
    expect(suggestValues(model, "")).toEqual(model.suggestions);
    expect(suggestValues(model, "op")).toEqual(["op", "opus"]);
    expect(suggestValues(model, "us")).toEqual(["us", "opus"]);
  });

  test("a value not in the list is still offered, so free text stays usable", () => {
    // Discord gives no way to submit free text once suggestions are showing,
    // so a brand-new model id would look rejected without this.
    const model = findSetting(MODEL_SETTING_KEY)!;
    const suggestions = suggestValues(model, "claude-opus-5");
    expect(suggestions[0]).toBe("claude-opus-5");
  });

  test("an exact match is not duplicated at the top of the list", () => {
    const model = findSetting(MODEL_SETTING_KEY)!;
    expect(suggestValues(model, "opus")).toEqual(["opus"]);
    expect(suggestValues(model, "OPUS")).toEqual(["opus"]);
  });

  test("never exceeds Discord's suggestion cap", () => {
    const model = findSetting(MODEL_SETTING_KEY)!;
    expect(suggestValues(model, "").length).toBeLessThanOrEqual(AUTOCOMPLETE_LIMIT);
    for (const setting of SETTINGS) {
      expect(setting.suggestions.length).toBeLessThanOrEqual(AUTOCOMPLETE_LIMIT);
    }
  });

  test("the /model shortcut points at a setting that exists", () => {
    // /model delegates to this key; a rename here must not leave it dangling.
    expect(findSetting(MODEL_SETTING_KEY)).toBeDefined();
  });
});

describe("free-brain settings", () => {
  test("providersOff turns exactly those off and keeps other provider settings", () => {
    const { config, dir } = newConfig();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ free: { providers: { groq: { models: ["a"] }, ovh: { enabled: false } }, footer: true } }));
    const c = new ConfigManager(dir);
    const s = findSetting("free.providersOff")!;
    expect(s.read(c)).toBe("ovh");
    expect(s.write(c, "kilo, KILO llm7").ok).toBe(true);
    const free = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).free;
    expect(free.providers).toEqual({ groq: { models: ["a"] }, kilo: { enabled: false }, llm7: { enabled: false } });
    expect(s.write(c, "none").value).toBe("none");
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).free).toEqual({ providers: { groq: { models: ["a"] } }, footer: true });
    expect(s.write(c, "../etc").ok).toBe(false);
    void config;
  });

  test("footer on/off", () => {
    const { config, dir } = newConfig();
    const s = findSetting("free.footer")!;
    expect(s.read(config)).toBe("off");
    expect(s.write(config, "on").value).toBe("on");
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).free).toEqual({ footer: true });
    expect(s.write(config, "off").value).toBe("off");
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).free).toBeUndefined();
    expect(s.write(config, "maybe").ok).toBe(false);
  });
});
