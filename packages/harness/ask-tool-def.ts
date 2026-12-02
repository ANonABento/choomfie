/** The `ask_brain` tool a harness gets: name and description, shared by the stdio relay and tests. */

export const ASK_TOOL = "ask_brain";

export function askToolDescription(brains: string): string {
  return (
    "Hand a task to another AI the owner has connected, and get its answer back. Use it when someone else can do it " +
    "and you can't (making an image or music, searching the live web), or when it's cheap text work you don't need to " +
    "spend your own quota on: `to: \"free\"` for summaries, translation, first drafts. Not for chat, and not for work " +
    `you can do yourself in this folder.${brains ? ` Who's there: ${brains}` : ""}`
  );
}
