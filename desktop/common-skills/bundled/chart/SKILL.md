---
name: chart
description: Select and produce Botling charts for chat or reports, including statistical graphics, schedules, diagrams and matrices. Use when /chart is invoked or a Botling chart needs an appropriate encoding and verified figure input.
---

# 先定目標

**使用者指定圖名或 ID（如「用時間軸」、`a004`）時，直接用該圖。** 先寫一句讀者應帶走的結論，讓最先看到的文字或圖形把它說清楚。只有一張圖講不清楚時才拆成兩個互補視圖。估算口徑、缺值與來源合在末尾一行註記。

## 聊天圖的條件

- 寬度等於該則回覆的文字欄（手機約 360px，白板最寬約 1000px；`html_preview` 以 728px 預覽），用流體寬度，不設最大寬度也不置中，圖區用固定 px 高度。透明背景，省去外層卡片與邊框。文字 13–16px，用 Botling 的 `--fg`、`--fg-2`、`--fg-3`、`--bg`、`--grid`、`--axis`、`--c1` 到 `--c8` 等主題變數。避免用 `viewBox` 縮放整圖。同一組數字只放表或圖。
- 把資料、樣式和互動放進同一份離線 HTML。先讀 [圖表經驗](LESSONS.md)，再用 `html_preview` 看診斷及截圖（有提供時）。核對數值與尺度，確定五秒內看得懂結論、文字易讀、無裁切或溢出。修完再預覽。也檢查淺深色及約 360px 窄欄。
- 再用 `html_render` 附同一份 `html`、簡短 `title`、唯一 `requestId`，並用量得的 `contentHeight` 作為 `height`（超出 80–2000px 會自動夾到範圍內）。在回覆中獨立一行寫 `<render id="ID"/>`，填工具回傳的 ID。重試同一份附件時沿用 `requestId`。

使用者指出問題或稱讚圖表時，用 `<choices>` 問是否將這次經驗記入圖表經驗。說清要記的內容，等使用者明確同意才記。掛載的 skill 是 App 內的副本，改了會遺失：由 Botling 專案 bot 寫入原始碼的 `desktop/common-skills/bundled/chart/LESSONS.md`，其他 bot 在回覆中用一行開頭為 `@botling` 的訊息請它記下。

## 圖文套件

版面和樣式依內容自由設計，可自寫 CSS；套件是可選工具箱。HTML 開頭寫 `<link rel="stylesheet" href="botling-kit.css">` 會內嵌 [kit.css](assets/kit.css)（淺深色主題變數、純 CSS 標籤頁、下列零件），可用、可改、可略過。標記見[範例頁](assets/kit-gallery.html)，含 [chart.css](assets/chart.css) 的零件。

- `bt-h` 段首標題（`<small>` 放副標）；`bt-lead` 結論句；`bt-quote` 引言
- `bt-card` 卡片，加 `bt-rec` 為建議；`bt-grid`（`bt-grid-3`）2～3 欄，窄欄變一欄
- `bt-n` 編號圓圈（`--series` 換色）；`bt-flow` 流程框與箭頭，窄欄改直排
- `bt-steps` 自動編號步驟，`<li><div>…</div><span class="bt-time">…</span></li>`；`bt-dur` 工期條（`--from`、`--len`）
- `bt-kpis`／`bt-kpi`、`bt-legend`、`bt-comparison-row` 數字卡與比較列
- `bt-matrix` 對照表，格子加 `bt-yes`／`bt-no`／`bt-part`（✓✗△），寬表包 `bt-scroll`
- `bt-tag` 狀態、`bt-chip` 關鍵字；`bt-good`／`bt-bad` 優缺點清單；`bt-note` 提示框；`bt-code` 程式碼
- 色調類 `bt-pos`／`bt-neg`／`bt-warn`／`bt-acc` 可加在 tag、chip、note、card

標籤頁 `bt-tabs` 適合比較方案、先結論後細節、多台主機或 worker 狀態；結構固定（radio 全在 tablist 前，每組 `name` 不同，最多 10 頁）：

```html
<div class="bt-tabs" data-bt-tabs>
  <input type="radio" name="T" id="T-1" checked><input type="radio" name="T" id="T-2">
  <div class="bt-tabbar" role="tablist"><label for="T-1" role="tab">結論</label><label for="T-2" role="tab">細節</label></div>
  <div class="bt-panels"><div class="bt-panel" role="tabpanel">…</div><div class="bt-panel" role="tabpanel">…</div></div>
</div>
```

## 四個例子

以下是品質參考，版型可自由發揮。

- [a103 時間軸](references/a103.md)　工時由長度表示，輪數由色塊段數表示，等候和 commit 各有位置。
- [a104 發散長條與淨值](references/a104.md)　左右沿同一零線展開，標記指出正負抵銷後的淨值。
- [a105 KPI 與比較列](references/a105.md)　卡片先給概況，下面的同尺度比較列補上各類細節。
- [a106 倍數／指數點圖](references/a106.md)　各指標先換算成同方向的變好倍數，細莖從 1× 拉到點，顏色和左右都說明好壞。

## 配方索引

使用者點名圖種，或需要不常見的圖法時，才查[配方索引](references/index.md)。只讀用得上的配方和樣本。報告可依配方用 `data-plotly` 或 `data-diagram` 建置，分別驗原版及放大後的文字。
