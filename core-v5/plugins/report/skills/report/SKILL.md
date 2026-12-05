---
name: report
description: Write trusted HTML fragments and assemble them in the standalone Botling report shell.
---

使用者明確要求報告頁時，用 Botling 外殼組裝。先以 `node src/daemon.ts plugin guide report` 讀取同一 active revision 的寫作及建置說明。

用 `<main class="rp">` 撰寫正文，每節先放帶有資料或證據的圖或表。將次要細節放在收合區。將圖片內嵌成 data URI，並提供替代文字。

呼叫 `report.build` 工具，傳入標題和正文 HTML，將成功的 `html` 存成獨立檔案。使用本機 CLI 時可執行 `node plugins/report/cli.mjs "標題" body.html > report.html`。修正警告並檢查淺深色，再交付結果。
