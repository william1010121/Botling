# 寫一份好讀的報告頁

先想讀者讀完要能解釋什麼，或做什麼決定。開頭就帶讀者進入那個問題。以下順序按內容選用：

- **架構或概念**先說它解決什麼問題，再帶讀者走一次資料或操作流程。等讀者看過全貌，再拆開機制。
- **進度或決策**先交代現況和影響。若需要決策，寫清楚選項的取捨、誰要決定，以及期限。
- **實驗結果**先說比較了什麼、差多少，再交代比較條件、看得出的結論與限制。需要更多方法建議時讀 `ml-experiments.md`。

每段推進一個想法。用平常說話的動詞，保留「因為」「所以」交代因果。標題寫成讀者找得到的問題或重點。先用白話說明概念，再給必要的縮寫。程式識別字留給需要定位程式的地方。

把理解主線所需的圖、表、數字和限制放在正文。架構說明也在正文交代各階段的輸入與輸出、關鍵尺寸和分支如何接回主路徑。收合區留給精確數值表、來源和重現步驟。比較數字時交代單位、基準與測量條件。根據來源說明觀察到什麼，推論要附理由和還缺的證據。

- 用日誌、原始碼或其他直接證據確認因果與責任歸屬。絕不臆測歸因。
- 分開已驗證的事實與推論，交代推論理由和還缺的證據。
- 不宣稱沒做過的驗證。寫清楚會影響讀者判斷的限制或失敗結果。
- 省略例行免責聲明，保留會影響讀者決定的實質風險。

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

## 選哪種圖

看差距用排序橫條，看數值隨時間的趨勢用折線，比較多組用共用尺度的小倍數圖。看關係用散佈圖，看層級組成用矩形樹圖，看多階段流量用桑基圖。要查精確值可補表格。圖說交代比較基準與讀法，圖上直接標系列、關鍵值與單位。長條從 0 起畫，雙 Y 軸拆成共用 X 軸的兩圖。

要看一個總量由哪些部分組成，用環形圖或單一堆疊長條，並在標題或圖中央標出總量。要看總量如何從起點經各項增量累積到終點或高點，用瀑布圖。

計畫、排程或隨時間推進的進度優先用甘特圖，使用 `gantt` 範本或 Plotly，標出任務起訖與相依關係。估計的時間明確標「預估」（ESTIMATED），日期未確認時改用相對天數或週數，切勿編造精確日期。沒有時間維度的分支或轉換才用流程圖。

數據圖優先寫 Plotly figure JSON（`data` 與 `layout`）。參考 `kit/plotly-examples/` 的六份 JSON，放在正文旁，並嵌入：

```html
<div class="fg" data-plotly="figs/name.json" aria-label="圖表要讓讀者看見的比較"></div>
```

Botling 內建的 Chromium 會在建置時離線產生一份隨主題變色的 SVG。選圖與配色見 [charts.md](charts.md)。

## 不再維護（Unmaintained）

`kit/mkfig.py`（matplotlib）與 `kit/mkvl.py`（Altair）已不再維護，下一版移除；新報告一律用 `kit/mkplotly.py` 的 Plotly 路徑。兩支工具現在仍可執行，會在 stderr 印出提示。

## 公式和圖表

關鍵公式獨立成段，前面先說它回答什麼，下面解釋符號和怎麼讀結果。例如 `<p>$$R + \\lambda D$$</p>`。多行可用 `aligned`，行內只放短式，例如 `$\\lambda$`。LaTeX 在建置時離線排版。HTML 裡的 `&`、`<` 請寫成 `&amp;`、`&lt;`。字面的錢字號可用 `\\$`，程式碼區會保留原樣。

- **流程圖**預設用手寫標籤、輕微筆觸和直角走線。只需 `nodes`、`edges` 就可自動排版，`dir` 選 `LR` 或 `TB`。標籤可用 `label`、`sub`，張量輸出用 `shape`（如 `[B,256,H/16,W/16]`），縮放、kernel 或 stride 放在 `sub`。短公式可寫行內 `$…$`。先定義尺寸的順序、補邊與取整方式。架構說明優先用一張完整的圖。把主步驟標成 ①②③，正文照同一組編號解釋。圖上保留算子、尺寸、支路與合流，讓讀者沿同一張圖追完資料。
- **格線**用 `"layout":"grid"`，每個節點給 `"at":[欄,列]`（從 0 起算）。對齊的節點直接連線。轉彎可用 `"route":"hv"`、`"vh"`、`"hvh"`、`"vhv"`；也可用 `"via":[[欄,列],…]` 指定轉角，例如 0.5 表示兩個中心的中間。轉角之間須水平或垂直，箭頭從節點邊緣進出，穿節點的路線會報錯。保留 44 px 左右的間距，讓短分支在相鄰格合流。需要統一節點寬度時可設 `minNodeWidth`（98–190 px）。
- **大圖**在 `figure` 加 `figure-wide`，讓它延伸至正文欄外。內層 `fl-wrap` 保留原尺寸與點圖放大，加 `tabindex="0"` 和可讀的 `aria-label` 讓鍵盤也能捲動。用 `"regions":[{"kind":"lane","label":"編碼端","nodes":["input","encoder"]}]` 畫同寬區帶。 `"kind":"group"` 圍住列出的支路節點，可以放在區帶內。邊上的 `label` 可填張量尺寸，必要時用 `"labelAt":[欄,列]` 移到線旁。 `"gridGap":[欄距,列距]` 加大標籤或區帶需要的留白（各 44–140 px）。
- **圖例**用頂層 `"legend":[{"id":"tensor","label":"張量","tone":"purple"}]`，節點加 `"group":"tensor"` 對應。可用 `blue`、`purple`、`orange`。每種顏色代表資料或運算的類別，階段名稱放在圖中區帶或步驟標籤。淺色與深色預覽都要確認字型、尺寸、線條和窄窗裁切。
- **時序圖**寫 `{"actors":["讀者","解碼器"],"messages":[{"from":0,"to":1,"label":"讀取位元流"},{"from":1,"to":0,"label":"回傳影像","kind":"reply"}]}`。`from`、`to` 可用名稱或索引，`kind` 也支援 `call`、`note`。用 `.sq-wrap` 和 `data-diagram` 嵌入。兩種圖都可用報告指令的 `--diagram figs/flow.json figs/flow.svg` 單獨預覽。
## 建置後實際讀一遍

執行系統提供的 `<report command> body.html /絕對路徑/.bot/artifacts/name.html --strict`。它把本機圖片和公式字型嵌進 HTML，展開圖表 JSON，並檢查標題、圖片、公式和離線資源。依建置結果修正。

執行 `python3 '<skill-dir>/kit/shot.py' /絕對路徑/.bot/artifacts/name.html /tmp/report-check 1280`，另外用 `680` 跑一次。打開淺深色截圖，確認正文讀得順、圖與公式看得清楚、寬圖和表格可以在區塊內捲動。
