# 讓讀者看圖讀完報告

- 先放一排重點數字卡。沿用 `.blk-kpi > .kpis > .kpi`，一排最多四張。大字標數字，旁邊標單位或對照值。
- 每節先放能回答該節問題的圖或表，再用最多兩句話交代看哪裡、看出了什麼。維度、數值與模型名稱直接標在圖上。
- 精確數值、方法、來源與重現步驟放在預設收合的 `<details class="more">`。
- 以日誌、資料或原始碼確認原因。圖片提供替代文字，並檢查淺色與深色下的可讀性。

## 正文格式

```html
<main class="rp" lang="zh-Hant">
  <header class="rp-head"><h1>哪個配置降低延遲</h1></header>
  <section class="sec">
    <h2>比較</h2>
    <table class="tbl"><caption>延遲（毫秒）</caption><tr><th scope="col">配置</th><th scope="col">中位數</th></tr>
    <tr><td>基準</td><td>18</td></tr><tr><td>實驗</td><td>12</td></tr></table>
    <details class="more"><summary>細節</summary><p>測量方法。</p></details>
  </section>
</main>
```

外殼提供淺深色、字體和收合控制。圖可用內嵌點陣圖（`data:image/...;base64,...`）或預先繪製的內嵌 SVG。用 `data-zoom="" tabindex="0"` 標記可放大的圖。頁內連結使用 `#id`。正文省略樣式、腳本和外部資源。請先渲染 Plotly、圖表 JSON 和公式後再組裝。

## 建置並儲存

從 core-v5 目錄執行。請沿用啟動 daemon 時的 `BOTLING_STATE_DIR`。

```sh
node plugins/report/cli.mjs "報告標題" body.html > report.html
```

MCP 工具 `report.build` 接收 `{ title, bodyHtml }`。檢視 `ok`、`warnings` 和可能的 `errors`。成功時將 `html` 存成 UTF-8 HTML 檔。請使用自行撰寫或可信任的正文，建置檢查適用於離線排版，並非 HTML 消毒。

開啟輸出檔並切換淺深色，確認文字、表格和圖都可讀。
