#!/usr/bin/env bun
/**
 * The "where it works" table in docs/commands.md, generated from each
 * command's `where`.
 *
 *   bun run command-places          # print the table
 *   bun run command-places --write  # rewrite it in docs/commands.md
 *   bun run command-places --check  # exit 1 if the docs are out of date (a test runs this)
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { placesTable } from "@choomfie/shared";
import { registerAllHandlers } from "../lib/interactions.ts";
import "@choomfie/tutor";

await registerAllHandlers();

const START = "<!-- command-places:start -->";
const END = "<!-- command-places:end -->";
const DOC = join(import.meta.dir, "../../../docs/commands.md");

const table = placesTable();
const mode = process.argv[2];
if (!mode) {
  console.log(table);
  process.exit(0);
}

const doc = readFileSync(DOC, "utf8");
const a = doc.indexOf(START);
const b = doc.indexOf(END);
if (a < 0 || b < a) {
  console.error(`docs/commands.md has no ${START} … ${END} block`);
  process.exit(1);
}
const next = `${doc.slice(0, a + START.length)}\n${table}\n${doc.slice(b)}`;
if (mode === "--check") {
  if (next !== doc) {
    console.error("docs/commands.md's command table is out of date: run `bun run command-places --write`");
    process.exit(1);
  }
} else if (mode === "--write") {
  writeFileSync(DOC, next);
  console.error("docs/commands.md updated");
}
