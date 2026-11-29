# 寫報告頁（自由寫法）

你寫的是一份給人讀的報告頁。沒有 JSON spec、沒有區塊目錄、沒有報告種類：你自己決定有幾節、每節放什麼，只守下面的寫作規則，把內容填進固定外殼（`shell.html`），再跑建置檢查（`--build-report`）。外觀（淺色／深色、字型、收合、點圖放大、離線數學）全由外殼負責，**你不寫 CSS、不寫 `<script>`、不手寫 SVG**（工具產生的流程圖／時序圖是唯一例外）。

> **若這是一份機器學習／基準實驗報告**：再讀同資料夾的 `ml-experiments.md`。

設 `<skill-dir>` 為這份 `guide.md` 所在的資料夾，`<report command>` 為系統指示中引號包好的 `--build-report` 指令。

## 流程
1. **先問自己**：第一句能不能直接回答使用者的問題？不能，就別出頁，改在聊天裡回答。
2. **圖表與架構圖**：
   - **數據圖（matplotlib PNG）**：每張圖寫一支 `.py`（資料從檔案讀，不把數字打進程式），用**一般 `python3`（不要加 `-I`）**跑：
     `python3 '<skill-dir>/kit/mkfig.py' figs/名稱 script.py 資料檔…`
     得到 `名稱-light.png`、`名稱-dark.png`（預設 144 dpi＋256 色量化，保留透明背景並把檔案壓小約 60–70%）。
   - **流程圖／架構圖／時序圖（原生工具 SVG）**：寫一小份 JSON（`nodes`/`edges` 或 `actors`/`messages`，**絕不自己算座標**），在 `body.html` 裡放 `<div class="fl-wrap" data-diagram="figs/arch.json"></div>`（建置時自動展開），或先跑 `<report command> --diagram figs/arch.json figs/arch.svg`。
3. **寫 `body.html`**：只寫 `<main class="rp">…</main>` 這一段，使用下方外殼類別。
4. **建置與檢查**：
   `<report command> body.html /絕對路徑/.bot/artifacts/<english-name>.html`
   會自動套進 `shell.html`、展開 `data-diagram`、把本機圖片轉 base64、排版離線 KaTeX 數學、加點圖放大與 `aria-label`、**擋掉外連 URL／`<script>`／路徑越界**，並印出警告。把警告處理掉再交（最多修兩輪）。
5. **交件前必做淺色＋深色截圖自檢**：
   `python3 '<skill-dir>/kit/shot.py' /絕對路徑/.bot/artifacts/<english-name>.html /tmp/report-check`
   親自打開 `-light.png` 與 `-dark.png`。第三個參數可指定寬度，建議桌面用 `1280`，窄窗加驗 `420` 與 `680`。檢查表格與圖的捲動、展開細節後的留白、文字對比與標籤是否截斷。

## 寫作規則（為什麼：讀者只掃結論卡和各節標題）
- **答案先行，第一句精簡。** 結論卡 `.vline` 第一句就是答案（「你問 X，答案是 Y」），**控制在約 80 個中文字（units）內**，不是背景、不是「本報告…」。只讀結論卡和各節標題，就要知道結論、意義、需要誰決定什麼。
- **第一頁五件事**，全在結論卡與其下的「需要你」：
  1. 一句話結論（`.vline` ≤ 80 字）；
  2. 影響（`.vimpact`，用讀者的單位：使用者、時間、金額、研究問題）；
  3. 最大風險與因應（`.vrisk`，**全卡最多 2 條**；風險句**不可與頁內圖表或數字矛盾**）；
  4. **「接下來」（`.plan`）**：只放**作者或團隊自己要做**的事（最多 3 步），不放要讀者決定的事；
  5. **「需要你」（`.asks`）**：只放**必須由讀者拍板或幫忙**的決定（含對象與期限，不可與「接下來」重複）；沒有就寫 `<section class="asks noask" aria-label="需要你">不需要你處理。</section>`，以一行呈現並保留建置器的 `.asks` 檢查。
- **結論卡數字可追溯。** 結論卡出現的每一個關鍵數字，都必須在正文圖表或收合區 `<details class="more">` 裡找得到出處與口徑，不可憑空冒出。
- **副標定義口徑。** `.subtitle` 要交代統計範圍與口徑（例如「測試」算檔案還是案例、「行數」是否含測試與 git rename、資料時間窗或 commit 範圍）。
- **兩份資料來源對不上時**：每一節只選**一個主要口徑／來源**，並把差異原因用一句話寫在收合區 `<details class="more">`，不要在正文讓兩個打架的數字並排。
- **標題就是結論。** 每節 `<h2>` 寫成一句結論（約 22 字內，調查／說明類最多約 48 單位），例如「登入延後 1 週，原因是 API 限流」；`kicker` 才放主題。只讀各節標題要能串出整個論證。
- **以圖為主，細節收起來。** 用圖和簡短比較卡直接呈現結論所需的證據。基準檢查、完整限制、精確數值表、名詞表、重現方式與來源放進 `<details class="more">`。
  - 主體不放數字表或文字長表（改成圖，精確值放收合區）；**唯一例外：純符號能力矩陣（只用 `●○◐✓✗—`，不含數字）可放主體**。
  - **KPI 與圖可同節，但 KPI 不可重複圖裡已有的數字；全頁最多 1 組 `.kpi-grid` 或 `.blk-kpi`**。
  - 主體每個清單最多 3 點、最多 1 個 callout、一節最多 2 張圖、全頁最多 8 張。一節一個重點。
- **先講人話，術語首次定義（附白名單）。** 專案專有縮寫、模型或資料集名稱、指標符號第一次出現時，用白話括號定義（「留一受試者驗證（LOSO）」）或放進名詞表；**在結論卡內寫的括號定義算數**。常見通用縮寫（`HTML`、`CSS`、`JS`、`TS`、`JSON`、`API`、`CLI`、`URL`、`PNG`、`SVG`、`KB`、`MB`、`GB`、`HTTP`、`SQL`、`CPU`、`GPU`、`RAM`、`SSD`、`OS`、`UI`、`UX`、`PR`、`CI`、`CD`、`PDF`、`CSV`、`AI`、`ML`、`LLM`、`MCP`、`ACP`、`SDK`、`KPI`、`P50`/`P95`/`P99` 等）列入白名單，不需定義。同一件事全篇用同一個詞。
- **每個數字有對照與意義。** 給比較基準（計畫、上一版、上週、隨機水準、論文分數）和單位，再說差距對讀者代表什麼：不是「準確率 92%」，而是「92%（現行 85%）：每 100 張多抓對 7 張」。能說「完成／未完成＋日期」就不要說「完成 80%」。
- **語句與因果。** 主動語態、直接動詞、誰做什麼；句子短，但因果要留在同一句（「X 因為 Y，所以 Z」不要拆斷、不要刪掉「因為」）；**因果鏈必須從 log 或原始碼確認「哪一個元件／角色做了哪一步」**，絕不臆測歸因。
- **講清楚不確定性。** 分開「已驗證的事實」和「待驗證的推論」，每個推論附理由並寫出還沒查的部分；沒有方法支撐就不給機率百分比。因果鏈優先用原生流程圖工具，並用實線／虛線或狀態標出觀察與推論。
- **提早講壞消息。** 風險與壞消息在第一頁，不在最後一行。寫成果不寫活動。黃燈或紅燈附「誰、何時、做什麼」才會轉綠。只寫事與修法，不點名人；紅就是紅，不要寫成橘。
- **為讀者寫。** 省略例行免責聲明、內部協作術語、測試指令與預覽工具細節。證據要短：每個主張一個短來源加一個數字，來源最多 4 條，內文不放長路徑、雜湊或 log。會影響決策的不確定與失敗檢查要寫，並說實際影響；不隱瞞缺陷，不宣稱沒做過的驗證。
- **數學。** 文字裡直接寫 LaTeX：行內 `$x^2$`，獨立式 `$$\frac{a}{b}$$`；「$4 與 $20」這類價格保持原樣，字面錢字號寫 `\$`；`<code>` 內不轉換。圖內數學用 matplotlib `$…$`。
- **不要：** 只有主題的標題、照時間順序敘述過程、結論放最後、活動清單、證據傾倒、裝飾性圖表、沒有基準的數字、沒解釋的專有縮寫、只有一個選項、含糊避險語、外連圖片或字型 URL。

## 外殼：你怎麼填
`shell.html` 固定提供外觀、收合與點圖放大；你只寫 `<main class="rp">` 內的 HTML（色調 `t-good|t-warn|t-bad|t-info|t-neutral`）：
```html
<main class="rp" lang="zh-Hant">
<header class="rp-head">
  <p class="eyebrow">Botling 技術報告</p>
  <h1>標題</h1>
  <p class="subtitle">口徑與範圍（例如：統計 2026-11-01–11-30 主幹提交，行數以 git --find-renames 計算、不含產生檔）</p>
  <div class="rp-meta"><span class="pill">2026-11-30</span><span class="pill">App 3.3.0</span></div>
  <div class="rp-tools">
    <nav class="rp-jump" aria-label="跳轉章節"><a href="#findings">主要發現</a><a href="#checks">查核細節</a></nav>
  </div>
</header>
<section class="verdict t-warn" aria-label="結論">
  <p class="vlabel"><span>結論</span><span class="pill t-warn">有風險</span><span class="vreason">一句原因</span></p>
  <p class="vline">第一句直接答問題（約 80 中文字內）。</p>
  <dl class="vmore">
    <div class="vimpact"><dt>影響</dt><dd>…</dd></div>
    <div class="vrisk"><dt>最大風險</dt><dd>…<span class="vplan">因應：…</span></dd></div>
  </dl>
  <div class="plan"><span class="plabel">接下來</span>
    <span class="pstep-wrap"><span class="pstep"><i>1</i>作者／團隊要做的事</span></span>
    <span class="pstep-wrap"><span class="parr">→</span><span class="pstep"><i>2</i>第二步</span></span>
  </div>
</section>
<section class="asks"><h2>需要你</h2>
  <ol><li><i>1</i><p><b>只有要讀者自己決定的事</b><span>你 · 期限</span></p></li></ol>
</section> <!-- 沒有就寫 <section class="asks noask" aria-label="需要你">不需要你處理。</section> -->

<section class="sec" id="findings">
  <header class="sh"><p class="kicker">主題</p><h2>這一節的結論</h2></header>
  <figure class="blk blk-figure figure-card">
    <header class="bh"><h3>圖的行動標題</h3></header>
    <div class="fg">
      <img class="fg-l" alt="圖的文字描述" src="figs/x-light.png">
      <img class="fg-d" alt="圖的文字描述" src="figs/x-dark.png">
    </div>
    <figcaption><p>看圖指南與意義。</p></figcaption>
  </figure>
  <div class="blk blk-prose"><div class="md"><p>說明段落（可含 <code>代碼</code>、<strong>粗體</strong>、至多 3 點的 <ul>）。</p></div></div>
</section>

<p class="more-h">細節</p>
<details class="more" id="checks"><summary><span class="kicker">主題</span><h2>收合節結論</h2></summary>
  <section class="sec">…精確數值表、口徑差異說明、名詞表、來源…</section>
</details>
<footer class="rp-foot">Botling · 資料來源簡述</footer>
</main>
```

### 頁首、比較與圖文並排

- **頁首**：`.eyebrow` 放文件類型，`.subtitle` 放口徑，`.rp-meta` 的 `.pill` 放日期、版本等查閱資訊。可在 `.rp-tools` 裡用 `.rp-jump` 放頁內連結（`href="#id"`）。外殼會在 `.rp-head` 補上展開／收合與深色切換，初始配色依 App 設定或系統偏好，切換只作用於當前頁面。
- **比較卡**：用 `.grid-2` 或 `.grid-3` 直接排列 `<article class="layout-card">`，每張放一個標題和少量比較依據。窄窗會依欄數改成直排。需要不等寬欄位時用 `.row` 的 12 欄格線與 `.cell`，以 `style="--span:7"` 設寬度，其餘欄使用 `--span:5`。小節主題用 `.kicker`，有閱讀順序時可加 `<span class="sec-index">01</span>`。
- **KPI 快覽**：可接在結論下方，用 `<dl class="kpi-grid"><div class="kpi"><dt>指標名稱</dt><dd class="kv"><b>3</b><small>階段</small></dd><dd class="kd"><span class="tg">口徑或對照</span></dd></div></dl>`。每頁一組，最多四項。舊的 `.blk-kpi .kpis` 仍可使用。
- **圖表**：在 `.blk-figure` 加上 `.figure-card`，用 `.bh` 放圖名、`figcaption` 放讀圖要點。直向流程圖可用 `<div class="split-fig"><figure class="blk blk-figure figure-card">…</figure><aside class="layout-card">…</aside></div>` 並排圖與說明。窄窗自動改成直排。原生 SVG 放在 `.fl-wrap` 或 `.sq-wrap`，保留原圖尺寸，容器較窄時橫向捲動，點圖可放大。
- **細節與表格**：`<details class="more">` 的 `summary` 後可直接放 `p`、`ul`、`pre`、`nav` 或 `.tbl-scroll`，也支援 `.sec` 和 `.overview`。表格使用 `.tbl-scroll > .tbl`，數字欄用 `.r`，置中欄用 `.c`。狀態用 `<span class="badge warn">有限</span>`，色調可選 `ok`、`warn`、`err`、`info` 或原本的 `t-*`。保留文字狀態，讓讀者也能在單色模式理解。

其他可用區塊（放在 `.sec` 裡）：
- **KPI 列**（全頁最多 1 組、最多 4 項，不重複圖內數字）：`<figure class="blk blk-kpi n4"><dl class="kpis"><div class="kpi"><dt>名稱</dt><dd class="kv"><b>1,172</b><small>秒</small></dd><dd class="kd"><span class="dl t-bad">+152s</span><span class="tg">對照說明</span></dd></div>…</dl></figure>`
- **純符號能力矩陣**（可放主體，只用 `●○◐✓✗—`，不含數字）或**數值表**（放收合區）：`<div class="tbl-scroll"><table class="tbl"><thead><tr><th>…</th><th class="c">項目</th></tr></thead><tbody><tr><th scope="row">功能</th><td class="c">●</td></tr></tbody></table></div>`（數字欄用 `class="r"`）
- **步驟**：`<figure class="blk blk-steps"><header class="bh"><h3>…</h3></header><ol class="stp"><li><i class="n">1</i><div><p class="st">標題</p><p class="sx">說明</p></div></li></ol></figure>`
- **時間軸**：`<figure class="blk"><ol class="ev"><li class="t-bad"><time>22:16</time><i></i><div><p class="evl">事件</p><p class="evt">說明</p></div></li></ol></figure>`
- **Callout**（主體最多 1 個）：`<aside class="blk blk-callout t-warn"><i class="cg">!</i><div><p class="ct">標題</p><p class="cx">內文</p></div></aside>`
- **名詞表**（放收合區）：`<figure class="blk blk-glossary"><dl><div class="gi"><dt>詞</dt><dd>白話</dd></div></dl></figure>`
- **來源**（最多 4 條）：`<nav class="blk blk-sources"><h3>來源</h3><ul><li><code>路徑</code><span>說明</span></li></ul></nav>`

## 數據圖表（matplotlib PNG）
- 圖由 `python3 '<skill-dir>/kit/mkfig.py' figs/名稱 script.py [資料檔…]` 繪製（**不要加 `-I`**）；顏色只用 `"C0"`…`"C5"`（藍、橘、綠、紫、紅、灰），不要寫死色碼。藍／橘代表好／壞或方法／基準，灰是背景／不顯著／參照；不用紅綠配。
- **尺寸與字級**：`figsize` **寬度 ≤ 9 吋**（單圖約 `8.5×3.2`–`9×4.5`，小多圖每格約 3 吋），字型保持預設 11.5–12 pt 不縮小，讓頁面上實繪文字 **≥ 12 px**（低於 12 px 或超寬時建置會發警告）。**超過 10 列分類時，取 Top N 加「其他」**，避免細字擠成一團。
- **直接標註優先**：直接在線尾或長條旁標數字與系列名；**只有 3 條以上系列時才用圖例**，並放在資料區外側、沿用內文字色。只標平均、極端值、重點，不每點都標。
- **一圖一問**：行動標題放在圖上方 `<h3>`，圖內不再放標題；圖下一句看圖指南。金額與數量軸從 0 起跳；不用圓餅比相近值、不用雙 y 軸、不用 3D。同一張圖只出現一次。

## 流程圖與時序圖（原生工具產生 SVG，唯一允許的內嵌 SVG）
凡架構圖、流程圖、因果鏈、時序互動圖，**一律用原生工具從 JSON 產生**，不要用 matplotlib 手算方框座標，也不要手寫 `<svg>`。在 `body.html` 放：
```html
<figure class="blk blk-figure">
  <header class="bh"><h3>請求如何經過路由與審批</h3></header>
  <div class="fl-wrap" data-diagram="figs/arch.json"></div>
  <figcaption><p>實線為同步呼叫，虛線為回傳或推論；紅框標出阻塞點。</p></figcaption>
</figure>
```
或先單獨跑 `<report command> --diagram figs/arch.json figs/arch.svg`。工具會自動排版並標上 `data-botling-diagram`、支援淺深色與點擊放大。

**流程圖 JSON 範例**（`dir`: `"LR"` 或 `"TB"`；`status`: `done|active|pending|blocked|risk|unverified|skipped`；`kind`: `start|step|decision|end`）：
```json
{
  "type": "flowchart",
  "title": "發布管線卡在安裝驗證",
  "dir": "LR",
  "nodes": [
    { "id": "build", "label": "編譯打包", "status": "done" },
    { "id": "check", "label": "簽章檢查", "kind": "decision" },
    { "id": "install", "label": "安裝驗證", "sub": "退回舊版", "status": "blocked" }
  ],
  "edges": [
    { "from": "build", "to": "check" },
    { "from": "check", "to": "install", "label": "通過" }
  ]
}
```

**時序圖 JSON 範例**（`from`/`to` 可用角色名或 0 起算索引；`kind`: `call|reply|note`；`tone`: `good|warn|bad|info|neutral`）：
```json
{
  "type": "sequence",
  "title": "工具審批往返流程",
  "actors": ["使用者", "主對話頭", "WorkerCore", "執行端"],
  "messages": [
    { "from": "使用者", "to": "主對話頭", "label": "送出需求" },
    { "from": "主對話頭", "to": "WorkerCore", "label": "app_handoff" },
    { "from": "執行端", "to": "使用者", "label": "轉出審批卡", "tone": "warn" },
    { "from": "使用者", "to": "執行端", "label": "允許", "kind": "reply" }
  ]
}
```

## 建置會阻擋與警告的事
- **直接阻擋（exit 1，不寫出檔案）**：作者寫的 `<script>`、任何外連 URL（`http://`、`https://`、`//`、`javascript:`、`src="file://..."`）、不存在或越出 `body.html` 目錄的本機圖檔／JSON、無效的圖表 JSON。
- **警告（交件前清掉）**：缺少 `<h1>`／結論卡／`.vline`／影響／最大風險／下一步／「需要你」；`.vline` 超過 ~80 中文字或像背景開場；`.vrisk` 超過 2 條；`.blk-kpi` 超過 1 組；節標題等於主題或過長；手寫 `<svg>`（無 `data-botling-diagram`）；`<img>` 缺 `alt`、缺淺／深色版、同一張圖重複、超過 8 張；圖寬 > 9.5 吋（figsize 寬請設 ≤ 9 吋，裁切後容許到 9.5）或估算圖內字級 < 12 px；主體放數字／文字表（純符號矩陣不警告）、超過 1 個 callout、清單超過 3 點；結論卡有未定義且不在白名單內的縮寫；輸出超過 2.5 MB。
- **靠你自己把關**：第一句是否真的回答問題；結論卡數字是否都能在收合區對到；風險句有無與頁內數字矛盾；因果鏈每個動作的角色是否從 log 確認過；副標口徑是否寫清楚；是否已完成 `shot.py` 淺／深色截圖自檢。
