---
name: report
description: Write trusted HTML fragments and assemble them in the standalone Botling report shell.
---

使用者明確要求報告頁時，用 Botling 外殼組裝。先以 `node src/daemon.ts plugin guide report` 讀取同一 active revision 的寫作及建置說明。

用 `<main class="rp">` 撰寫正文，每節先放帶有資料或證據的圖或表。將次要細節放在收合區。將圖片內嵌成 data URI，並提供替代文字。

在 core-v5 目錄執行 `node plugins/report/cli.mjs --build-report body.html report.html`。Kit、離線 Plotly、原生流程圖及公式見同目錄的 `guide.md`。小型純內嵌報告可用 `report.build`。修正警告並檢查淺深色，再交付結果。
