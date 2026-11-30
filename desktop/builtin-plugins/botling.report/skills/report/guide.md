# 寫一份好讀的報告頁

先想讀者讀完要能解釋什麼，或做什麼決定。開頭就帶讀者進入那個問題。以下順序按內容選用：

- **架構或概念**先說它解決什麼問題，再帶讀者走一次資料或操作流程。等讀者看過全貌，再拆開機制。
- **進度或決策**先交代現況和影響。若需要決策，寫清楚選項的取捨、誰要決定，以及期限。
- **實驗結果**先說比較了什麼、差多少，再交代比較條件、看得出的結論與限制。需要更多方法建議時讀 `ml-experiments.md`。

每段推進一個想法。用平常說話的動詞，保留「因為」「所以」交代因果。標題寫成讀者找得到的問題或重點。先用白話說明概念，再給必要的縮寫。程式識別字留給需要定位程式的地方。

把理解主線所需的圖、表、數字和限制放在正文。架構說明也在正文交代各階段的輸入與輸出、關鍵尺寸和分支如何接回主路徑。收合區留給精確數值表、來源和重現步驟。比較數字時交代單位、基準與測量條件。根據來源說明觀察到什麼，推論要附理由和還缺的證據。

## 用 HTML 寫正文

寫一個 `body.html`。外殼提供版面、淺深色、展開控制和圖表放大。內容用 HTML，CSS、腳本和 SVG 交給外殼或工具。

```html
<main class="rp" lang="zh-Hant">
  <header class="rp-head">
    <h1>一眼看懂的標題</h1>
    <p class="subtitle">一句話交代範圍或讀者要理解的問題。</p>
  </header>
  <section class="sec" id="mechanism">
    <h2>核心機制</h2>
    <p>用短段落說明因果，再放讀者需要的證據。</p>
    <figure class="blk blk-figure figure-card">
      <div class="fl-wrap" data-diagram="figs/flow.json"></div>
      <figcaption>說明該怎麼讀圖。</figcaption>
    </figure>
  </section>
  <details class="more"><summary>實作與資料來源</summary><p>供追查的細節。</p></details>
</main>
```

副標、圖、表和收合區按需要用。頁內索引用 `.rp-tools > .rp-jump`，數值表用 `.tbl-scroll > table.tbl`，數字欄加 `.r`。並排比較用 `.grid-2 > .layout-card`，窄窗會自動調整。既有結論卡樣式也可按需使用。

## 公式和圖表

關鍵公式獨立成段，前面先說它回答什麼，下面解釋符號和怎麼讀結果。例如 `<p>$$R + \\lambda D$$</p>`。多行可用 `aligned`，行內只放短式，例如 `$\\lambda$`。LaTeX 在建置時離線排版。HTML 裡的 `&`、`<` 請寫成 `&amp;`、`&lt;`。字面的錢字號可用 `\\$`，程式碼區會保留原樣。

- **流程圖**寫 JSON，例如 `{"dir":"LR","nodes":[{"id":"a","label":"讀取影像"},{"id":"b","label":"寫出位元流"}],"edges":[{"from":"a","to":"b"}]}`。`LR` 適合短橫向流程，`TB` 適合直向分支。節點用簡短的動作或資料名稱，可加 `sub`、`kind`（`start|step|decision|end`）和 `status`。邊可加 `label` 或 `kind:"dashed"`。架構圖保留真正改變資料的步驟、分支與合流。編碼和解碼可分成並排的兩張圖，用同一組術語標示接點。直向圖可用 `minNodeWidth`（98–190 px）拉齊節點寬度，並在窄窗檢查走線和標籤。
- **時序圖**寫 `{"actors":["讀者","解碼器"],"messages":[{"from":0,"to":1,"label":"讀取位元流"},{"from":1,"to":0,"label":"回傳影像","kind":"reply"}]}`。`from`、`to` 可用名稱或索引，`kind` 也支援 `call`、`note`。用 `.sq-wrap` 和 `data-diagram` 嵌入。兩種圖都可用報告指令的 `--diagram figs/flow.json figs/flow.svg` 單獨預覽。
- **數據圖**由 `python3 '<skill-dir>/kit/mkfig.py' figs/name plot.py data.csv` 產生淺深色 PNG。從資料檔讀值，用 `C0` 至 `C5` 配色。把兩張圖放在 `.fg` 中，分別加 `.fg-l`、`.fg-d` 和替代文字。優先在圖上直接標示系列和重要數值。

## 建置後實際讀一遍

執行系統提供的 `<report command> body.html /絕對路徑/.bot/artifacts/name.html --strict`。它把本機圖片和公式字型嵌進 HTML，展開圖表 JSON，並檢查標題、圖片、公式和離線資源。依建置結果修正。

執行 `python3 '<skill-dir>/kit/shot.py' /絕對路徑/.bot/artifacts/name.html /tmp/report-check 1280`，另外用 `680` 跑一次。打開淺深色截圖，確認正文讀得順、圖與公式看得清楚、寬圖和表格可以在區塊內捲動。
