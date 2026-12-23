---
name: chart
description: Select and produce Botling charts for chat or reports, including statistical graphics, schedules, diagrams and matrices. Use when /chart is invoked or a Botling chart needs an appropriate encoding and verified figure input.
---

# 先定目標

**使用者指定圖名或 ID（如「用時間軸」、`a004`）時，直接用該圖。** 先寫一句讀者應帶走的結論，讓最先看到的文字或圖形把它說清楚。只有一張圖講不清楚時才拆成兩個互補視圖。估算口徑、缺值與來源合在末尾一行註記。

平常照本檔畫。開關的提示或使用者要求「精美」時才讀[精美畫法](references/polished.md)，要求「簡報圖」時才讀[簡報圖畫法](references/slides.md)；兩者都要就都讀。下面的聊天圖條件三種畫法共用，取捨不同時（如簡報圖不放標題和圖例），以所讀的那份為準。

## 聊天圖的條件

- 寬度等於該則回覆的文字欄（手機約 360px，白板最寬約 1000px；`html_preview` 以 728px 預覽），用流體寬度，不設最大寬度也不置中，圖區用固定 px 高度。透明背景，省去外層卡片與邊框。文字 13–16px，用 Botling 的 `--fg`、`--fg-2`、`--fg-3`、`--bg`、`--grid`、`--axis`、`--c1` 到 `--c8` 等主題變數。避免用 `viewBox` 縮放整圖。同一組數字只放表或圖。
- 樣式和互動寫在同一份離線 HTML。少量數字直接寫進去；已有的檔案（log、JSON、CSV、diff 等）不重打，用 `data` 給路徑，頁面以 `await botling.text(名稱)`、`botling.json(名稱)` 或 `botling.blob(名稱)` 讀。卡片每次打開都讀原檔，顯示的是當時內容；圖要停在現在的樣子、而檔案之後會被覆寫或刪掉時加 `copy: true`，附上圖時留一份副本。要重複畫的頁面存進 artifacts，下次用同一個 `file` 換 `data`。網頁本身上限 2 MiB，資料檔不算在內；很大的資料在頁面裡彙總或抽樣後再畫。先讀 [圖表經驗](LESSONS.md)，再用 `html_preview` 看診斷及截圖（有提供時）。核對數值與尺度，確定五秒內看得懂結論、文字易讀、無裁切或溢出。修完再預覽。也檢查淺深色及約 360px 窄欄。
- 再用 `html_render` 附上圖：給預覽回傳的 `preview` 代號、簡短 `title`、唯一 `requestId`，就會附上預覽過的同一份文件，不必重寫 HTML，高度預設為量得的 `contentHeight`。代號只在同一回合有效；沒有代號時改給 `html` 或 `file`，並用 `contentHeight` 作為 `height`（超出 80–2000px 會自動夾到範圍內）。在回覆中獨立一行寫 `<render id="ID"/>`，填工具回傳的 ID。重試同一份附件時沿用 `requestId`。

使用者指出問題或稱讚圖表時，用 `<choices>` 問是否將這次經驗記入圖表經驗。說清要記的內容，等使用者明確同意才記。掛載的 skill 是 App 內的副本，改了會遺失：由 Botling 專案 bot 寫入原始碼的 `desktop/common-skills/bundled/chart/LESSONS.md`，其他 bot 在回覆中用一行開頭為 `@botling` 的訊息請它記下。

## 四個例子

以下是品質參考，版型可自由發揮。

- [a103 時間軸](references/a103.md)　工時由長度表示，輪數由色塊段數表示，等候和 commit 各有位置。
- [a104 發散長條與淨值](references/a104.md)　左右沿同一零線展開，標記指出正負抵銷後的淨值。
- [a105 KPI 與比較列](references/a105.md)　卡片先給概況，下面的同尺度比較列補上各類細節。
- [a106 倍數／指數點圖](references/a106.md)　各指標先換算成同方向的變好倍數，細莖從 1× 拉到點，顏色和左右都說明好壞。

## 配方索引

使用者點名圖種，或需要不常見的圖法時，才查[配方索引](references/index.md)。只讀用得上的配方和樣本。報告頁是手寫的單一離線 HTML，依配方把圖畫進頁內，分別驗原版及放大後的文字。
