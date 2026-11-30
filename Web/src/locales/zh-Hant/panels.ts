import type { panels as en } from "../en/panels";
import type { Word } from "../en";

/** The chat page's words in Traditional Chinese, area `panels`: the keys of `../en/panels.ts`. */
export const panels: Record<keyof typeof en, Word> = {
  // common words
  "common.open": "開啟",
  "common.close": "關閉",
  "common.cancel": "取消",
  // artifacts.ts
  "artifact.kind": "Artifact",
  "artifact.openLabel": "在瀏覽器開啟 {title}",
  // report-button.ts, long-reply.ts
  "report.open": "開啟",
  "report.openLabel": "開啟報告 {title}",
  // lightbox.ts
  "lightbox.picture": "圖片",
  "lightbox.openInPreview": "用「預覽程式」開啟",
  "lightbox.showInFinder": "在 Finder 中顯示",
  "lightbox.closeEsc": "關閉（Esc）",
  "chart.showTable": "檢視原始表格",
  "chart.hideTable": "隱藏原始表格",
  "block.card": "報告區塊",
  "block.writing": "區塊繪製中…",
  "block.badData": "這個區塊畫不出來，先顯示原始資料。",
  "block.copyJSON": "複製報告區塊資料",
  "chart.card": "圖表",
  "chart.writing": "圖表繪製中…",
  "chart.expand": "放大",
  "chart.copyJSON": "複製圖表資料",
  "chart.badJSON": "圖表設定讀不出來，先顯示原始資料。",
  "chart.badShape": "這張圖畫不出來，先顯示原始資料。",
  "panel.notReady": "這個面板還沒準備好。",
  "pins.command": "指令",
  "pins.refresh": "重新整理",
  "pins.suggested": "建議",
  "browser.header": "瀏覽器",
  "browser.headerHint": "在聊天旁顯示或隱藏瀏覽器",
  // The header's dynamic tabs (desktop TabMore.tsx): only Chat, Note and Storage are always there
  "tabs.more": "更多分頁",
  "tabs.pin": "釘選「{name}」",
  "tabs.unpin": "取消釘選「{name}」",
  "tabs.pinHint": "釘選的分頁會一直留在上方；沒釘選的只在使用時出現。",
  "board.showFull": "顯示整塊白板",
  "board.showSummary": "顯示摘要",
  "board.summarize": "為這塊白板做摘要",
  "board.summarizing": "正在寫摘要…",
  "board.summarizeFailed": "摘要失敗了，按一下重試",
  "board.stale": "白板有新的回覆，按一下重新摘要",
};
