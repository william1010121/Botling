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
  // discuss-text.ts
  "shell.discuss.about": "開一個用完即丟的討論室（子 bot），離開時可選擇保留或刪除它的檔案",
  "shell.discuss.closeTitle": "離開討論「{name}」？",
  "shell.discuss.closeBody": "它的記憶、筆記、排程、成品、附件和進度檔可以一起刪除，也可以保留。對話紀錄一律保留。",
  "shell.discuss.cancel": "取消",
  "shell.discuss.keep": "保留並關閉",
  "shell.discuss.keepTip": "關閉討論室，保留它的記憶、筆記、排程、成品、附件和進度檔",
  "shell.discuss.delete": "刪除並關閉",
  "shell.discuss.deleteTip": "關閉討論室，並刪除它的記憶、筆記、排程、成品、附件和進度檔；對話紀錄仍保留",
  "shell.discuss.notDeleted": "討論已關閉，但有些檔案沒能刪除。",
};
