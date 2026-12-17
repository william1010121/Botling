// The files of a child chat (a hidden chat under a project bot: a /discuss room, a plugin's chat; once a sub bot) and the
// folder names the removed sub-bot feature used: `.bot/sub-bots/<id>/` for its notes, `.bot/subagents/<token>/` for the
// handoff.md and progress.md of a moved worker. Only reading and closing use these now; nothing writes a progress file.
import { lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

/** An id that is one plain name (L-006). */
export const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A real directory at its expected canonical path, including its intermediate components. */
export function guardedDirectory(folder: string, expected: string): "present" | "absent" | "unsafe" {
  try {
    const info = lstatSync(folder, { throwIfNoEntry: false });
    if (info) return info.isDirectory() && realpathSync.native(folder) === expected ? "present" : "unsafe";
    // An absent leaf can still sit below a redirected parent. Check the nearest existing ancestor
    // before anybody treats the path as safe to create when closing the bot.
    let ancestor = dirname(folder);
    let expectedAncestor = dirname(expected);
    while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
      ancestor = dirname(ancestor);
      expectedAncestor = dirname(expectedAncestor);
    }
    return realpathSync.native(ancestor) === expectedAncestor ? "absent" : "unsafe";
  } catch {
    return "unsafe";
  }
}

/** A folder-safe form of an agent id (the id is the engine's, but it is written into a path). */
export function safeToken(token: string): string {
  const safe = token.trim().replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
  return safe || "subagent";
}

/** <folder>/.bot/subagents/<id>/: where a moved subagent's handoff.md and its sub bot's progress.md were written. */
export function handoffFolder(folder: string, token: string): string {
  return `${folder.replace(/\/+$/, "")}/.bot/subagents/${safeToken(token)}`;
}
export const progressFile = (folder: string, token: string) => `${handoffFolder(folder, token)}/progress.md`;

/** progress.md's first "Status:" line, lower-cased ("done", "working"…), or null. */
export function progressStatus(text: string): string | null {
  const match = /^\s*status\s*:\s*([^\n]*)/i.exec(text);
  return match ? match[1]!.trim().toLowerCase().slice(0, 60) || null : null;
}
