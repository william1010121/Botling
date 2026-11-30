/** The shell's own words in Traditional Chinese: the keys of `../en/shell.ts`. */
import type { shell as en } from "../en/shell";
import type { Word } from "../en";

export const shell: Record<keyof typeof en, Word> = {
  // worker-limit-text.ts
  "shell.workerLimit.label": "同時執行的 Claude 工作者",
  "shell.workerLimit.hint": "每個 bot 各自計算。超過的會排隊等候。Codex 與 Antigravity 工作者不受限制。",
  // approval-text.ts
  "shell.approval.title": "允許執行這個指令嗎？",
  "shell.approval.line": "「{card}」的資料來自執行這個指令，執行位置：",
  "shell.approval.detailLine": "另外，打開詳細內容時會執行這個指令：",
  "shell.approval.remembered": "這個資料夾會記住這個指令的允許，之後執行不再詢問。",
  "shell.approval.cancel": "取消",
  "shell.approval.allow": "允許並執行",
  "shell.approval.refused": "沒有允許這個指令：卡片已經變了或不見了。請關掉這個視窗，再從卡片重按一次。",
  "shell.approval.failed": "無法允許這個指令：{why}",
};
