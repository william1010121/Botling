/** The shell's own words in Traditional Chinese: the keys of `../en/shell.ts`. */
import type { shell as en } from "../en/shell";
import type { Word } from "../en";

export const shell: Record<keyof typeof en, Word> = {
  // worker-limit-text.ts
  "shell.workerLimit.label": "同時執行的 Claude 工作者",
  "shell.workerLimit.hint": "每個 bot 各自計算。超過的會排隊等候。Codex 與 Antigravity 工作者不受限制。",
};
