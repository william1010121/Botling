/** The shell's own words in English (the *-text.ts files of desktop/src/renderer, keys `shell.<file>.<name>`; see `../en.ts`). */

import type { Word } from "../en";

export const shell = {
  // worker-limit-text.ts
  "shell.workerLimit.label": "Claude workers at once",
  "shell.workerLimit.hint": "For each bot. More wait in line. Codex and Antigravity workers are not limited.",
} as const satisfies Record<string, Word>;
