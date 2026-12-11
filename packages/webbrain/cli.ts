#!/usr/bin/env bun
/**
 * Web-brain tools for the owner, run on the machine hosting Choomfie.
 *
 *   bun run webbrain sites               every web brain, logged in or not
 *   bun run webbrain setup               open the login window for each one that isn't
 *   bun run webbrain login <id> [--profile 2]
 *                                        open the site headed on its own profile;
 *                                        sign in, then close the window. --profile N
 *                                        adds another account (its own allowance)
 *   bun run webbrain record <id> <url>   capture one hand-sent message, for
 *                                        writing an adapter (docs/webbrain.md)
 *   bun run webbrain doctor <id> [--copy] send "pong" through the adapter and
 *                                        check the answer (sends a real message);
 *                                        --copy runs on a copy of the profile, so
 *                                        it works while Choomfie has it open
 *   bun run webbrain doctor <id> --detect [--engine patchright|cloak|all]
 *                                        how botty the engine looks (throwaway
 *                                        profile, bot.sannysoft.com + own probes)
 *   bun run webbrain log <id> [-n 40]    what the last turns did (turns.jsonl)
 *
 * <id> is a plugin that exports `adapter` (e.g. `waymond` → @choomfie/waymond).
 * `record` needs no adapter yet — it's how you write one.
 */

import { join } from "node:path";
import { readJsonl, resolveDataDir } from "@choomfie/shared";
import type { SiteAdapter } from "./adapter.ts";
import { doctor, PONG_PROMPT, TOOLS_PROMPT } from "./doctor.ts";
import { ENGINES, engineFor, isEngine, launchContext, type EngineName } from "./engine/launch.ts";
import { detect, formatReport } from "./detect.ts";
import { profileDir, profileInUse, siteDir } from "./paths.ts";
import { record } from "./record.ts";
import { discoverAdapters, formatStatus, needsLogin, siteStatus } from "./sites.ts";

const USAGE = [
  "usage:",
  "  bun run webbrain sites",
  "  bun run webbrain setup",
  "  bun run webbrain login <id> [--profile 2]   (another account on the same site)",
  "  bun run webbrain record <id> <url>",
  "  bun run webbrain doctor <id> [--headed] [--profile 2] [--copy]   (--copy: on a copy of the profile, while Choomfie runs)",
  "  bun run webbrain doctor <id> --tools [--headed]   (does it ask for ```run commands? nothing is run)",
  "  bun run webbrain doctor <id> --detect [--engine patchright|cloak|all] [--headed]",
  "  bun run webbrain log <id> [-n 40]",
].join("\n");

const ID_RE = /^[a-z0-9-]+$/;

/** The site with this id: a plugin of its own (`@choomfie/<id>`), or one of the `webbrains` plugin's sites. */
async function loadAdapter(id: string): Promise<SiteAdapter> {
  const found = (await discoverAdapters(PLUGINS_DIR)).find((a) => a.id === id);
  if (!found) throw new Error(`no web brain called ${id} (\`bun run webbrain sites\` lists them)`);
  return found;
}

async function login(dataDir: string, adapter: SiteAdapter, n = 1) {
  const engine = engineFor(dataDir, adapter);
  const dir = profileDir(dataDir, adapter.id, engine, n);
  if (profileInUse(dir)) {
    throw new Error(
      `${adapter.label}'s browser profile is open in another process (Choomfie's worker, mid-conversation?).\n` +
        "Wait for it to go idle (it closes after ~10 min), or stop Choomfie, then try again."
    );
  }
  console.error(`Opening ${adapter.label} (${engine}) with profile ${dir}`);
  console.error("Sign in, check that the chat loads, then close the window.");
  const context = await launchContext(dir, { headless: false, engine });
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(adapter.loginUrl);
  await new Promise<void>((resolve) => context.on("close", () => resolve()));
  console.error(
    n === 1
      ? `Saved. Choomfie's ${adapter.label} brain will use this session.`
      : `Saved account ${n}. After a /restart, ${adapter.label} uses it when account 1 is out of its allowance (a spare account: never your main one).`
  );
}

/** One visible line from the terminal (enter alone = empty). */
function promptLine(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stderr.write(question);
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString();
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        process.stdin.off("data", onData);
        process.stdin.pause();
        resolve(buf.slice(0, nl).trim());
      }
    };
    process.stdin.on("data", onData);
    process.stdin.resume();
  });
}

const PLUGINS_DIR = join(import.meta.dir, "..", "..", "plugins");

/** `sites`: each web brain's login state. `setup`: then log in to each one that needs it. */
async function sites(dataDir: string, setup: boolean): Promise<number> {
  const adapters = await discoverAdapters(PLUGINS_DIR);
  if (!adapters.length) {
    console.error("No web brains: no plugin exports an `adapter`. Add one with the new-web-brain skill (docs/webbrain.md).");
    return 0;
  }
  console.error("Checking each site's profile (opens it headless, sends nothing)…");
  const statuses = [];
  for (const adapter of adapters) {
    const s = await siteStatus(dataDir, adapter);
    statuses.push(s);
    console.error(formatStatus(s));
  }
  const todo = adapters.filter((a, i) => needsLogin(statuses[i]));
  if (!setup) {
    console.error(
      todo.length
        ? "\nLog in: bun run webbrain setup (all of them) or bun run webbrain login <id>."
        : "\nEvery site is logged in (or in use). Check one end to end: bun run webbrain doctor <id>."
    );
    return 0;
  }
  if (!todo.length) {
    console.error("\nNothing to log in to.");
    return 0;
  }
  for (const adapter of todo) {
    const answer = await promptLine(`\n${adapter.label}: open its login window? [Y/n] `);
    if (/^n/i.test(answer)) continue;
    await login(dataDir, adapter);
    console.error(formatStatus(await siteStatus(dataDir, adapter)));
  }
  console.error("\nThe bot picks up a new login on its next message to that site. Check one end to end: bun run webbrain doctor <id>.");
  return 0;
}

const [command, id, ...rest] = process.argv.slice(2);
/** `--profile N`: another account on the same site (1 is the first). */
const profileArg = (): number => {
  const i = rest.indexOf("--profile");
  if (i < 0) return 1;
  const n = Number(rest[i + 1]);
  if (!Number.isInteger(n) || n < 1 || n > 9) throw new Error("--profile takes a number from 1 to 9");
  return n;
};
try {
  if (command === "sites" || command === "setup") process.exit(await sites(resolveDataDir(), command === "setup"));
  if (!command || !id) throw new Error(USAGE);
  if (!ID_RE.test(id)) throw new Error(`not a plugin id: ${id} (lowercase letters, digits, dashes)`);
  const dataDir = resolveDataDir();

  if (command === "log") {
    const n = Number(rest[rest.indexOf("-n") + 1]) || 40;
    const entries = readJsonl<Record<string, unknown>>(join(siteDir(dataDir, id), "turns.jsonl"), n);
    if (!entries.length) console.error(`No turns logged for ${id} yet.`);
    for (const { at, chat, event, ...rest } of entries) {
      const time = String(at).replace("T", " ").slice(0, 19);
      console.log(`${time}  ${String(chat).slice(-6)}  ${String(event).padEnd(8)} ${JSON.stringify(rest)}`);
    }
  } else if (command === "login") {
    await login(dataDir, await loadAdapter(id), profileArg());
  } else if (command === "record") {
    const url = rest[0];
    if (!url || !/^https:\/\//.test(url)) throw new Error(`record needs the site's https URL\n${USAGE}`);
    const dir = await record(dataDir, id, url);
    console.error(`Recorded to ${dir}`);
  } else if (command === "doctor" && rest.includes("--detect")) {
    const wanted = rest[rest.indexOf("--engine") + 1];
    const adapter = await loadAdapter(id).catch(() => ({ id }));
    const engines: EngineName[] =
      rest.includes("--engine") ? (wanted === "all" ? [...ENGINES] : isEngine(wanted) ? [wanted] : []) : [engineFor(dataDir, adapter)];
    if (!engines.length) throw new Error(`--engine must be one of ${ENGINES.join(", ")}, all`);
    let bad = 0;
    for (const engine of engines) {
      try {
        const report = await detect(engine, { headless: !rest.includes("--headed") });
        console.error(formatReport(report));
        bad += report.rows.filter((r) => !r.ok).length + (report.sannysoftFailed?.length ?? 0);
      } catch (e) {
        console.error(`${engine}: couldn't launch — ${e instanceof Error ? e.message : String(e)}`);
        bad++;
      }
    }
    process.exit(bad ? 1 : 0);
  } else if (command === "doctor" && rest.includes("--tools")) {
    const adapter = await loadAdapter(id);
    if (!adapter.localTools) throw new Error(`${adapter.label} doesn't have local tools on (adapter \`localTools\`).`);
    console.error(`${adapter.label}: asking "${TOOLS_PROMPT}" with the local-tools guide, in a new chat (nothing is run)…`);
    const report = await doctor(dataDir, adapter, { headless: !rest.includes("--headed"), tools: true });
    if (report.ok) console.error(`✅ asked to run: ${report.calls!.map((c) => JSON.stringify(c)).join(", ")} (${(report.ms / 1000).toFixed(1)}s, conversation ${report.ref})`);
    else console.error(`❌ ${report.error ?? `no \`\`\`run block found in: ${JSON.stringify(report.text?.slice(0, 400))}`}`);
    process.exit(report.ok ? 0 : 1);
  } else if (command === "doctor") {
    const adapter = await loadAdapter(id);
    console.error(`${adapter.label}: sending "${PONG_PROMPT}" in a new chat…`);
    const report = await doctor(dataDir, adapter, { headless: !rest.includes("--headed"), profile: profileArg(), copy: rest.includes("--copy") });
    if (report.ok) console.error(`✅ pong in ${(report.ms / 1000).toFixed(1)}s (conversation ${report.ref})`);
    else console.error(`❌ ${report.error ?? `answer didn't contain pong: ${JSON.stringify(report.text?.slice(0, 200))}`}`);
    if (report.snapshot) console.error(`   the page it failed on: ${report.snapshot} (+ .png)`);
    process.exit(report.ok ? 0 : 1);
  } else {
    throw new Error(`unknown command: ${command}\n${USAGE}`);
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
