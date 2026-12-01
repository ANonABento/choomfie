/**
 * Project root + data directory resolution — resilient to restructuring.
 *
 * Walks up from a starting directory until it finds the root package.json
 * (the one with "workspaces"). This replaces fragile import.meta.dir + "../.."
 * patterns throughout the codebase.
 */

import { join, dirname } from "node:path";
import { existsSync, readFileSync } from "node:fs";

/** Walk up from a starting dir until we find the root package.json (the one with "workspaces"). */
export function findMonorepoRoot(from: string): string {
  let dir = from;
  while (dir !== "/") {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, "utf-8"));
        if (parsed.workspaces) return dir;
      } catch {}
    }
    dir = dirname(dir);
  }
  // Fallback: assume 2 levels up from any package
  return join(from, "..", "..");
}

/** Where Choomfie keeps its token, access list, database, and inbox. */
export const DEFAULT_DATA_DIR_SUFFIX = ".claude/plugins/data/choomfie-inline";

/**
 * Where a Claude chat runs when nobody picked a project (`/clear cwd:`): an
 * empty folder, so a session loads no project's CLAUDE.md, settings or
 * auto-memory it doesn't need — a chat in the Choomfie repo paid ~8k tokens of
 * developer docs per session.
 *
 * Never under `~/.claude/`: Claude Code looks for CLAUDE.md in every folder
 * above the cwd, so a home inside the default data dir loaded the owner's
 * `~/.claude/CLAUDE.md` into every bot session as if it were project
 * instructions (measured Dec 1). A data dir elsewhere keeps its home inside it.
 */
export function chatHomeDir(dataDir: string, home = process.env.HOME ?? ""): string {
  const claudeDir = home ? join(home, ".claude") : "";
  if (claudeDir && (dataDir === claudeDir || dataDir.startsWith(`${claudeDir}/`))) {
    return join(home, ".local", "share", "choomfie", "home");
  }
  return join(dataDir, "home");
}

/** The chat home before Dec 1 (`<data dir>/home`); chats created there keep it, since a resume needs its cwd. */
export function legacyChatHomeDir(dataDir: string): string {
  return join(dataDir, "home");
}

/**
 * Resolve the runtime data directory.
 *
 * Single source of truth for every entry point — supervisor, worker, daemon,
 * and the scripts. Both env var names are honored, in a
 * fixed order, so that setting either one moves *all* of them together.
 * (Previously each call site hardcoded the default and read only one of the
 * two names, so `CHOOMFIE_DATA_DIR` could point install.sh at a directory the
 * runtime never read.)
 */
export function resolveDataDir(
  env: Record<string, string | undefined> = process.env,
): string {
  return (
    env.CHOOMFIE_DATA_DIR ||
    env.CLAUDE_PLUGIN_DATA ||
    join(env.HOME ?? ".", DEFAULT_DATA_DIR_SUFFIX)
  );
}
