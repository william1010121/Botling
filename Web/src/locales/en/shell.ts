/** The shell's own words in English (the *-text.ts files of desktop/src/renderer, keys `shell.<file>.<name>`; see `../en.ts`). */

import type { Word } from "../en";

export const shell = {
  // worker-limit-text.ts
  "shell.workerLimit.label": "Claude workers at once",
  "shell.workerLimit.hint": "For each bot. More wait in line. Codex and Antigravity workers are not limited.",
  // approval-text.ts
  "shell.approval.title": "Allow this command to run?",
  "shell.approval.line": "“{card}” gets its data by running this command in",
  "shell.approval.detailLine": "and, for details when you open one, this command:",
  "shell.approval.remembered": "Remembered for this command in this folder: it runs again without asking.",
  "shell.approval.cancel": "Cancel",
  "shell.approval.allow": "Allow and run",
  "shell.approval.refused": "This command was not allowed: the card changed or is gone. Close this and try again from the card.",
  "shell.approval.failed": "Could not allow this command: {why}",
  // discuss-text.ts
  "shell.discuss.about": "Open a throw-away discussion room (a sub bot); on leaving, you choose to keep or delete its files",
  "shell.discuss.closeTitle": "Leave the discussion \"{name}\"?",
  "shell.discuss.closeBody": "Delete its memory, notes, routines, artifacts, attachments and progress files with it, or keep them. The conversation record stays either way.",
  "shell.discuss.cancel": "Cancel",
  "shell.discuss.keep": "Keep and close",
  "shell.discuss.keepTip": "Close the room and keep its memory, notes, routines, artifacts, attachments and progress files",
  "shell.discuss.delete": "Delete and close",
  "shell.discuss.deleteTip": "Close the room and delete its memory, notes, routines, artifacts, attachments and progress files; the conversation record stays",
  "shell.discuss.notDeleted": "The discussion is closed, but some of its files could not be deleted.",
} as const satisfies Record<string, Word>;
