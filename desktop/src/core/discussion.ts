// /discuss (core half): a throw-away sub bot under a project bot. What it is told, and what closing it may delete.
// `CoreSubBots.discussSubBot` makes it (server/sub-bots.ts); the prompt fragments are untouched: the room's job (`BotProfile.job`)
// and its instructions file (`instructionsFile`, which the sub bot's prompt says wins over its job) both carry DISCUSSION_TEXT.
//
// What the renderer calls (contract/commands.ts, results.ts, views-settings.ts):
//   { type: "subbot.discuss", botId: <project bot id> }  ->  { subBotId }   the new room's id; the caller then selects it
//        (`store.select`, as it does after `subbot.close`). Only a project bot (role "manager", not Maintainer) can have one. Refused: main bot / Maintainer
//        (forbidden), a sub bot or a room, or a bot of its own (role "bot", no parent) (bad_request), a project whose folder is missing (`problem`: conflict,
//        nothing is made, the folder is not created again), unknown id (not_found).
//   BotView.ephemeral === true marks a room (absent otherwise); it also has `parent` and shows in its project bot's subagentRows like any sub bot.
//        The core keeps it out of every core-side name list (@ resolution, the project bot's wake note); the renderer's own @ menu must filter `ephemeral` too.
//   { type: "subbot.close", botId: <room id>, deleteFiles?: boolean }  ->  { closed, parentBotId, returned, stopped, filesDeleted? }
//        deleteFiles absent/false: exactly the old close (a room just leaves, saying nothing to its project bot, and its files stay).
//        deleteFiles true: only for a room (anything else is refused, bad_request, nothing closed); after it is closed its scratch files are deleted
//        (`deleteDiscussionFiles`), its archive/ and the chat archive stay. `filesDeleted` (only then): false when some file could not be deleted.
import { lstatSync, readdirSync, realpathSync, rmSync, rmdirSync, type Stats } from "node:fs";
import { join } from "node:path";
import { handoffFolder } from "./sub-bots";

/** The name of a new room; a second one is numbered ("Discuss 2") by `makeSubBot`. */
export const DISCUSSION_NAME = "Discuss";

/** The one text that says what a room is: its job and its instructions file are this text, nothing else. */
export const DISCUSSION_TEXT = [
  "This is a free discussion room with the user, not a job: nothing to finish, no handoff.md to read, no progress.md to keep, and no project bot to report to.",
  "Where your other instructions talk about a job, a handoff, a progress file or reporting to the project bot, ignore them.",
  "Talk with the user about whatever they bring. Do not write memory.md or the Note unless the user asks, and edit project files only when the user asks you to.",
  "The room is thrown away: when the user leaves, they choose whether its notes are deleted.",
].join(" ");

/** An id that is one plain name (L-006): it becomes a path part below. */
const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Empties `folder` (everything in it but the names in `keep`), when it really is `expected`: a real folder whose own real path is the
 * one it should have, with no link anywhere on the way (L-002). A link inside it is removed as a link, never followed. Absent: nothing to do.
 */
function empty(folder: string, expected: string, keep: readonly string[]): boolean {
  let info: Stats;
  try { info = lstatSync(folder); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  if (!info.isDirectory() || realpathSync.native(folder) !== expected) return false;
  // Each entry on its own, under the path that was just checked: one that cannot be removed does not stop the others.
  let all = true;
  for (const name of readdirSync(folder)) {
    if (keep.includes(name)) continue;
    try { rmSync(join(expected, name), { recursive: true, force: true }); } catch { all = false; }
  }
  return all;
}

/**
 * Deletes a room's scratch files once it is closed: everything in `<folder>/.bot/sub-bots/<id>/` but its archive/ (memory.md, note.md and
 * its database, routines.cron, artifacts/, attachments/, instructions.md) and its `<folder>/.bot/subagents/<id>/` (progress.md, handoff.md).
 * The chat archive (the app's own copy of the conversation) is not here and stays. True when nothing is left to delete; false when the id
 * is not a plain name, a folder on the way is a link, or a file could not be removed (nothing outside the room is ever touched).
 */
export function deleteDiscussionFiles(folder: string, id: string): boolean {
  if (!PLAIN_ID.test(id)) return false;
  try {
    const project = realpathSync.native(folder);
    const room = join(project, ".bot", "sub-bots", id);
    const progress = join(project, ".bot", "subagents", id);
    const roomOk = empty(join(folder, ".bot", "sub-bots", id), room, ["archive"]);
    // progress.md and handoff.md sit where the sub bot's own paths put them (`progressFile`, `handoffFile`).
    const progressFolder = handoffFolder(folder, id);
    const progressOk = empty(progressFolder, progress, []);
    if (progressOk) { try { rmdirSync(progressFolder); } catch { /* absent, or not empty: left */ } }
    return roomOk && progressOk;
  } catch {
    return false;
  }
}
