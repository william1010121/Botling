# 讓讀者看圖讀完報告

- **標題後先放一排重點數字卡。** 沿用 `.blk-kpi > .kpis > .kpi`，一排最多四張。大字標數字，旁邊標單位或對照值，例如 86%／83%。每張的標籤和數字欄各以 40 字為上限。這排卡算圖表。
- **每節先放能回答該節問題的圖。** 每節合計最多兩句圖說，交代看哪裡、看出了什麼。架構或概念先給一張可放大的完整圖，用 ①②③ 標主流程，保留支路與合流。進度或決策畫現況、選項與影響。實驗結果先畫比較與差距，詳見 `ml-experiments.md`。
- **把研究細節放進圖。** 節點標算子、模型與輸入輸出，邊標張量尺寸，軸與圖例標單位、基準、條件和關鍵數字。關鍵限制也可直接註記在圖上。
- **其餘預設收合。** 精確數值表、完整公式、方法、來源、重現步驟放在 `<details class="more">`，標題用「細節」，省略 `open`。
- **證據確定到哪，就寫到哪。** 用日誌、原始碼等直接證據確認原因與責任歸屬。絕不臆測歸因。分開已驗證的事實與推論，標明推論依據與缺的證據。不宣稱沒做過的驗證，保留會影響判斷的限制，省略例行免責聲明。

## 用 HTML 寫正文

寫一個 `body.html`。外殼提供版面、淺深色、展開控制和圖表放大。內容用 HTML，CSS、腳本和 SVG 交給外殼或工具。

```html
<main class="rp" lang="zh-Hant">
  <header class="rp-head">
    <h1>一眼看懂的標題</h1>
    <p class="subtitle">一句話交代範圍或讀者要理解的問題。</p>
  </header>
  <div class="blk blk-kpi">
    <dl class="kpis">
      <div class="kpi t-info">
        <dt>S02／S04 占低信心錯題（R1／R2）</dt>
        <dd class="kv"><b>86%</b><small>／83%</small></dd>
      </div>
    </dl>
  </div>
  <section class="sec" id="mechanism">
    <h2>核心機制</h2>
    <figure class="blk blk-figure figure-card">
      <div class="fl-wrap" data-diagram="figs/flow.json"></div>
      <figcaption>沿編號看輸入如何經兩條支路合流。</figcaption>
    </figure>
    <details class="more"><summary>細節</summary><p>實作與資料來源。</p></details>
  </section>
</main>
```

頁內索引用 `.rp-tools > .rp-jump`。收合區的精確數值表用 `.tbl-scroll > table.tbl`，數字欄加 `.r`。

## 選哪種圖

看差距用排序橫條，看數值隨時間的趨勢用折線，比較多組用共用尺度的小倍數圖。看關係用散佈圖，看層級組成用矩形樹圖，看多階段流量用桑基圖。精確數值表放入「細節」。圖上直接標系列、比較基準、關鍵值與單位。長條從 0 起畫，雙 Y 軸拆成共用 X 軸的兩圖。

要看一個總量由哪些部分組成，用環形圖或單一堆疊長條，並在標題或圖中央標出總量。要看總量如何從起點經各項增量累積到終點或高點，用瀑布圖。

計畫、排程或隨時間推進的進度優先用甘特圖，使用 `gantt` 範本或 Plotly，標出任務起訖與相依關係。估計的時間明確標「預估」（ESTIMATED），日期未確認時改用相對天數或週數，切勿編造精確日期。沒有時間維度的分支或轉換才用流程圖。

數據圖優先寫 Plotly figure JSON（`data` 與 `layout`）。參考 `kit/plotly-examples/` 的六份 JSON，放在正文旁，並嵌入：

```html
<div class="fg" data-plotly="figs/name.json" aria-label="圖表要讓讀者看見的比較"></div>
```

本機的 Google Chrome、Playwright Chromium 或 `BOTLING_REPORT_CHROMIUM` 指定的 Chromium 會在建置時離線產生一份隨主題變色的 SVG。選圖與配色見 [charts.md](charts.md)。

## 不再維護（Unmaintained）

`kit/mkfig.py`（matplotlib）與 `kit/mkvl.py`（Altair）已不再維護，下一版移除；新報告一律用 `kit/mkplotly.py` 的 Plotly 路徑。兩支工具現在仍可執行，會在 stderr 印出提示。

## 公式和圖表

圖上用短式（例如 `$\lambda$`），完整公式、符號定義和推導放在「細節」（例如 `<p>$$R + \lambda D$$</p>`）。HTML 中的 `&`、`<` 請寫成 `&amp;`、`&lt;`。LaTeX 在建置時離線排版，字面的錢字號用 `\$`。

- **流程圖**用 `nodes`、`edges` 自動排版，`dir` 選 `LR` 或 `TB`。節點用 `label` 標步驟與算子、`sub` 標 kernel／stride、`shape` 標張量輸出（如 `[B,256,H/16,W/16]`）。尺寸順序、補邊和取整方式放在圖例或節點旁。
- **格線**用 `"layout":"grid"`，每個節點給 `"at":[欄,列]`（從 0 起算）。對齊的節點直接連線。轉彎可用 `"route":"hv"`、`"vh"`、`"hvh"`、`"vhv"`；也可用 `"via":[[欄,列],…]` 指定轉角，例如 0.5 表示兩個中心的中間。轉角之間須水平或垂直，箭頭從節點邊緣進出，穿節點的路線會報錯。保留 44 px 左右的間距，讓短分支在相鄰格合流。需要統一節點寬度時可設 `minNodeWidth`（98–190 px）。
- **大圖**在 `figure` 加 `figure-wide`，讓它延伸至正文欄外。內層 `fl-wrap` 保留原尺寸與點圖放大，加 `tabindex="0"` 和可讀的 `aria-label` 讓鍵盤也能捲動。用 `"regions":[{"kind":"lane","label":"編碼端","nodes":["input","encoder"]}]` 畫同寬區帶。 `"kind":"group"` 圍住列出的支路節點，可以放在區帶內。邊上的 `label` 可填張量尺寸，必要時用 `"labelAt":[欄,列]` 移到線旁。 `"gridGap":[欄距,列距]` 加大標籤或區帶需要的留白（各 44–140 px）。
- **圖例**用頂層 `"legend":[{"id":"tensor","label":"張量","tone":"purple"}]`，節點加 `"group":"tensor"` 對應。可用 `blue`、`purple`、`orange`。每種顏色代表資料或運算的類別，階段名稱放在圖中區帶或步驟標籤。淺色與深色預覽都要確認字型、尺寸、線條和窄窗裁切。
- **時序圖**寫 `{"actors":["讀者","解碼器"],"messages":[{"from":0,"to":1,"label":"讀取位元流"},{"from":1,"to":0,"label":"回傳影像","kind":"reply"}]}`。`from`、`to` 可用名稱或索引，`kind` 也支援 `call`、`note`。用 `.sq-wrap` 和 `data-diagram` 嵌入。兩種圖都可用報告指令的 `--diagram figs/flow.json figs/flow.svg` 單獨預覽。
## 建置後實際讀一遍

執行 `node plugins/report/cli.mjs --build-report body.html /絕對路徑/.bot/artifacts/name.html --strict`。它把本機圖片和公式字型嵌進 HTML，展開圖表 JSON，並檢查標題、圖片、公式和離線資源。每節可見正文超過 120 字、全頁超過 600 字，或 `section.sec` 缺少可見圖表時會警告。字數計入非空白字元，略過標題、圖、圖說、表格、重點數字卡與關閉的收合區。開啟的收合區照常計入正文。單張圖說超過 90 字或兩句時另發警告。數字卡的標籤或數字欄超過 40 字時另發警告。警告時優先縮短正文，把資訊移到圖上或收合區。

執行 `python3 '<skill-dir>/kit/shot.py' /絕對路徑/.bot/artifacts/name.html /tmp/report-check 1280`，另外用 `680` 跑一次。打開淺深色截圖，確認圖與公式看得清楚、寬圖和表格可以在區塊內捲動。
