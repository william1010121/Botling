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
} as const satisfies Record<string, Word>;
