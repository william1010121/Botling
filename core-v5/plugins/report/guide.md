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

在 core-v5 目錄執行。建置器從本機檔案讀取正文，將結果寫到指定路徑，並列出警告和交付連結。

```sh
node plugins/report/cli.mjs --build-report body.html report.html
```

建置器支援 `--check`、`--strict`、`--json`、`--shell` 及 `--diagram`。正文大小以 16 MiB 為上限。
圖表、公式、流程圖及試算範例見 [完整指南](skills/report/guide.md)。Plotly 會使用本機 Chromium 離線輸出 SVG。可用 `BOTLING_REPORT_CHROMIUM` 指定執行檔。

小型內嵌報告可使用 MCP 的 `report.build`（`{ title, bodyHtml }`），或用既有的 `node plugins/report/cli.mjs "標題" body.html > report.html`。內嵌報告維持 64 KiB HTTP JSON 上限。

開啟輸出檔並切換淺深色，確認文字、表格和圖都可讀。
