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

## 選哪種圖

每節先寫出讀者要回答的問題。凡是圖比文字更快說清楚差異、趨勢、組成或機制，就把圖放進正文。不同問題可各有一張圖，並在圖說交代看哪裡、用什麼基準。

| 問題 | 首選 | 替代 | 畫法 |
|---|---|---|---|
| 哪個類別較高、差多少？ | 排序橫條圖 | 棒棒糖圖、點圖 | mkfig 的 `barh` 或 `recipes.lollipop` |
| 同一組前後差多少？ | 啞鈴圖 | 差值長條圖、斜率圖 | mkfig 的 `recipes.dumbbell` |
| 指標隨時間怎麼變？ | 折線圖 | 階梯圖、預測區間圖 | mkfig 的 `plot`、`step` 或 `fill_between` |
| 同一走勢在多組是否一致？ | 共用尺度的小倍數圖 | 疊線圖（少量系列） | mkfig 的 `recipes.small_multiples` |
| 各部分占整體多少？ | 100% 堆疊橫條圖 | 圓餅圖、矩形樹圖 | mkfig 的 `barh`、`pie` 或 `recipes.treemap` |
| 階層分類各自占多少？ | 矩形樹圖 | 階層表、排序橫條圖 | mkfig 的 `recipes.treemap` 或 HTML 表格 |
| 數值分散在哪裡？ | 直方圖 | 箱型圖、累積分布圖 | mkfig 的 `hist`、`boxplot` 或 `step` |
| 兩個量一起變動嗎？ | 散佈圖 | 六角分箱圖、熱力圖 | mkfig 的 `scatter`、`hexbin` 或 `imshow` |
| 估計有多不確定？ | 點與區間 | 森林圖、預測區間圖 | mkfig 的 `errorbar` 或 `fill_between` |
| 哪些因素把總值推高或拉低？ | 瀑布圖 | 正負貢獻長條圖 | mkfig 的 `recipes.waterfall` |
| 多少流量從哪裡到哪裡？ | 桑基圖 | 來源 × 去向交叉表 | mkfig 的 `recipes.sankey` 或 HTML 表格 |
| 工作何時開始、相依或結束？ | 甘特圖 | 里程碑時間軸 | mkfig 的 `recipes.gantt` |
| 資料經過什麼步驟或分支？ | 流程圖 | 泳道圖、樹狀圖 | diagram JSON（`type: "flowchart"`） |
| 角色之間何時呼叫、回覆？ | 循序圖 | 高階流程圖 | sequence JSON（`type: "sequence"`） |
| 要查哪個精確值或設定？ | HTML 表格 | 正文圖表加收合區明細 | `.tbl-scroll > table.tbl` |

- 長條從 0 起畫。圓餅最多五片，比例接近時用長條圖。
- 雙 Y 軸拆成共用 X 軸的兩圖。不畫 3D。
- 直接標系列、關鍵值與單位。用 `C0`–`C5` 表示類別（包含貢獻方向），連續數值用連續色階並附色條。
- 區間標明是 SD、SE 或 CI。CI 加上信賴水準，預測區間標涵蓋率。
- 範本放在 `kit/recipes/`。在交給 mkfig 的腳本中寫 `from recipes import gantt`，讀入資料後呼叫 `gantt.plot(tasks, xlabel="累計輪數")` 即可用相同版型產生淺／深圖。其他範本的資料格式見 `charts.md`。

## 公式和圖表

關鍵公式獨立成段，前面先說它回答什麼，下面解釋符號和怎麼讀結果。例如 `<p>$$R + \\lambda D$$</p>`。多行可用 `aligned`，行內只放短式，例如 `$\\lambda$`。LaTeX 在建置時離線排版。HTML 裡的 `&`、`<` 請寫成 `&amp;`、`&lt;`。字面的錢字號可用 `\\$`，程式碼區會保留原樣。

- **流程圖**預設用手寫標籤、輕微筆觸和直角走線。只需 `nodes`、`edges` 就可自動排版，`dir` 選 `LR` 或 `TB`。標籤可用 `label`、`sub`，張量輸出用 `shape`（如 `[B,256,H/16,W/16]`），縮放、kernel 或 stride 放在 `sub`。短公式可寫行內 `$…$`。先定義尺寸的順序、補邊與取整方式。架構說明優先用一張完整的圖。把主步驟標成 ①②③，正文照同一組編號解釋。圖上保留算子、尺寸、支路與合流，讓讀者沿同一張圖追完資料。
- **格線**用 `"layout":"grid"`，每個節點給 `"at":[欄,列]`（從 0 起算）。對齊的節點直接連線。轉彎可用 `"route":"hv"`、`"vh"`、`"hvh"`、`"vhv"`；也可用 `"via":[[欄,列],…]` 指定轉角，例如 0.5 表示兩個中心的中間。轉角之間須水平或垂直，箭頭從節點邊緣進出，穿節點的路線會報錯。保留 44 px 左右的間距，讓短分支在相鄰格合流。需要統一節點寬度時可設 `minNodeWidth`（98–190 px）。
- **大圖**在 `figure` 加 `figure-wide`，讓它延伸至正文欄外。內層 `fl-wrap` 保留原尺寸與點圖放大，加 `tabindex="0"` 和可讀的 `aria-label` 讓鍵盤也能捲動。用 `"regions":[{"kind":"lane","label":"編碼端","nodes":["input","encoder"]}]` 畫同寬區帶。 `"kind":"group"` 圍住列出的支路節點，可以放在區帶內。邊上的 `label` 可填張量尺寸，必要時用 `"labelAt":[欄,列]` 移到線旁。 `"gridGap":[欄距,列距]` 加大標籤或區帶需要的留白（各 44–140 px）。
- **圖例**用頂層 `"legend":[{"id":"tensor","label":"張量","tone":"purple"}]`，節點加 `"group":"tensor"` 對應。可用 `blue`、`purple`、`orange`。每種顏色代表資料或運算的類別，階段名稱放在圖中區帶或步驟標籤。淺色與深色預覽都要確認字型、尺寸、線條和窄窗裁切。
- **時序圖**寫 `{"actors":["讀者","解碼器"],"messages":[{"from":0,"to":1,"label":"讀取位元流"},{"from":1,"to":0,"label":"回傳影像","kind":"reply"}]}`。`from`、`to` 可用名稱或索引，`kind` 也支援 `call`、`note`。用 `.sq-wrap` 和 `data-diagram` 嵌入。兩種圖都可用報告指令的 `--diagram figs/flow.json figs/flow.svg` 單獨預覽。
- **數據圖**由 `python3 '<skill-dir>/kit/mkfig.py' figs/name plot.py data.csv` 產生淺深色 PNG。從資料檔讀值，類別用 `C0` 至 `C5` 配色。把兩張圖放在 `.fg` 中，分別加 `.fg-l`、`.fg-d` 和替代文字。優先在圖上直接標示系列和重要數值。

### 選用 Altair（mkvl）

- 統計圖、折線、散佈、多系列與分面圖可用 Altair。資料可用 `alt.InlineData(values=…)` 傳入字典列表。
- 桑基圖、矩形樹圖、甘特圖和自訂圖形用 mkfig。mkvl 缺少套件時也用 mkfig。
- 執行 `python3 '<skill-dir>/kit/mkvl.py' figs/name plot.py [args...]`，腳本把 Altair 圖指定給 `chart`。也可直接傳入含內嵌資料的 Vega-Lite `spec.json`。
- 產物沿用 mkfig 的 144 dpi 淺／深 PNG 命名。在輸出名稱前加 `--svg` 可同時產生保留原文字的淺／深 SVG。
- 最低版本為 Altair 6.0.0、vl-convert-python 1.9.0.post1（已驗證 Python 3.9）。套件與範例見 `kit/requirements-vl.txt` 和 `kit/vl-examples/`。
- 無系統中文字型時，可在腳本中以 `vl_convert.register_font_directory("/path/to/fonts")` 載入本機字型。

## 建置後實際讀一遍

執行系統提供的 `<report command> body.html /絕對路徑/.bot/artifacts/name.html --strict`。它把本機圖片和公式字型嵌進 HTML，展開圖表 JSON，並檢查標題、圖片、公式和離線資源。依建置結果修正。

執行 `python3 '<skill-dir>/kit/shot.py' /絕對路徑/.bot/artifacts/name.html /tmp/report-check 1280`，另外用 `680` 跑一次。打開淺深色截圖，確認正文讀得順、圖與公式看得清楚、寬圖和表格可以在區塊內捲動。
