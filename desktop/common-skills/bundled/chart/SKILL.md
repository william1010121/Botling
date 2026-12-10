---
name: chart
description: Select and produce Botling charts for chat or reports, including statistical graphics, schedules, diagrams and matrices. Use when /chart is invoked or a Botling chart needs an appropriate encoding and verified figure input.
---

# 選圖

以問題選圖，或直接按使用者指定的圖名或 ID 定位。只開啟選定的配方及其中指明的樣本。資料不足時釐清欄位和單位。沿用使用者資料，標明估算及缺值。趨勢或比較需要一眼看清、而表格不易呈現時才畫圖。同一組數字只選表或圖。

- 聊天依配方用原生 HTML、CSS 或 inline SVG 畫圖。將資料、樣式和必要的互動程式放在同一份 HTML，圖片可用 data URL。JSON 樣本提供資料欄位、幾何與版面對照。先用 `html_preview` 檢查截圖及診斷，再用 `html_render` 附上同一份 `html`、簡短的 `title`、唯一的 `requestId` 及預覽量得的 `height`（80–2000px）。在回覆中獨立一行寫 `<render id="ID"/>`，以工具回傳的 id 定位。省略標記時會顯示於回覆上方。重試同一份附件時沿用原 `requestId`。
- 報告將同路徑的 JSON 存為當次報告資產，依配方用 `data-plotly` 或 `data-diagram` 交給報告建置器。
- 先驗證量值、標籤及其幾何，再檢查 728／約 360 CSS px。聊天圖使用響應式寬度與內建的淺深色 token，並檢查窄欄文字是否仍可讀。報告原圖等比縮小，細字可開啟放大，用滾輪微調並拖曳。原版與放大要分別驗。
- 需要保留多組線時，先依配方合併同樣式的線，或拆成多張。矩陣使用向量格和明文值。Waffle 選 a102 的方形散點。

## 聊天圖樣式

- 除非使用者指定顏色，系列依序用 `var(--c1)` 到 `var(--c8)`。文字用 `--fg`、`--fg-2`、`--fg-3`，語義色用 `--pos`、`--neg`、`--warn`。內建色會隨聊天主題切換。樣本 JSON 的舊配色只供資料與幾何對照，畫成 HTML 時套用這套色盤。
- 讓 `html`、`body` 的背景透明，直接畫圖，省去外層卡片、邊框、橫幅標題與兩側留白。圖區設定固定像素高度，整份附件由標題、圖區與圖例自然撐高，別用 `vh` 或 `height:100%`。SVG 寬度跟著容器，用 ResizeObserver 按 CSS 像素重算座標。避免用 `viewBox` 把整張圖縮小。
- 標題 15px／650，可用 `.bt-title`。副標 12.5px，可用 `.bt-sub`。線寬 2px，端點用 round。格線只畫水平線，1px `var(--grid)`，基準線用 `var(--axis)`。刻度 11.5px，使用 `var(--fg-3)`。圖例用 HTML 圓點和文字。
- Tooltip 用 `var(--popover)`、1px `var(--border)`、10px 圓角和柔和陰影。將提示框限制在圖區內，靠近邊緣時換側，避免被 iframe 截斷。

## 比大小、差距與變化

- [a001 長條圖／Bar Chart](references/a001.md) · 哪一類最大、相差多少？
- [a002 群組長條圖／Grouped Bar Chart](references/a002.md) · 各分類內的群組誰較高？
- [a003 棒棒糖圖／Lollipop Chart](references/a003.md) · 排名和數值差多少？
- [a004 啞鈴圖／Dumbbell Chart](references/a004.md) · 同一類別的兩次測量差多少？
- [a005 發散長條圖／Diverging Bar Chart](references/a005.md) · 哪些偏離基準且偏向哪一側？
- [a006 點圖／Cleveland Dot Plot](references/a006.md) · 類別數值可如何排名？
- [a007 斜率圖／Slope Chart](references/a007.md) · 從第一個狀態到第二個，誰升降或反轉？
- [a008 子彈圖／Bullet Chart](references/a008.md) · 單一指標距離目標還有多遠？
- [a009 差距圖／Gap Chart](references/a009.md) · 實績與目標的差值落在哪？
- [a010 瀑布圖／Waterfall Chart](references/a010.md) · 哪些貢獻解釋起點到終點的淨變化？
- [a011 柏拉圖／Pareto Chart](references/a011.md) · 優先處理哪些項目能涵蓋最多問題？
- [a012 龍捲風圖／Tornado Chart](references/a012.md) · 哪項假設影響最大？
- [a013 折線圖／Line Chart](references/a013.md) · 指標何時轉折？
- [a014 面積圖／Area Chart](references/a014.md) · 隨時間起伏的量級有多大？
- [a015 階梯圖／Step Chart](references/a015.md) · 費率或狀態從哪個時點開始維持新值？
- [a016 移動平均圖／Moving Average Chart](references/a016.md) · 去除短波動後趨勢怎麼變？
- [a017 預測區間圖／Prediction Interval Chart](references/a017.md) · 未來觀測值可能到哪裡？
- [a018 趨勢圖（連檢圖）／Run Chart](references/a018.md) · 是否有長連串或趨勢？
- [a019 季節性圖／Seasonal Plot](references/a019.md) · 哪些週期有重複的高低峰？
- [a020 累積曲線／Cumulative Curve](references/a020.md) · 從起點累積多少，何時加快？
- [a021 排名變化圖／Bump Chart](references/a021.md) · 不同時點誰超越誰？
- [a022 小倍數圖／Small Multiples](references/a022.md) · 同一走勢各組一致嗎？

## 看組成、分布與不確定性

- [a023 圓餅圖／Pie Chart](references/a023.md) · 少量互斥分類各占總量多少？
- [a024 矩形樹圖／Treemap](references/a024.md) · 各分類和子項在總量中占多少？
- [a025 100% 堆疊長條圖／100% Stacked Bar Chart](references/a025.md) · 各組比例如何？
- [a026 堆疊長條圖／Stacked Bar Chart](references/a026.md) · 各組總量及分項規模如何？
- [a027 堆疊面積圖／Stacked Area Chart](references/a027.md) · 總量及各部分如何隨時間改變？
- [a028 馬賽克圖／Mosaic Plot](references/a028.md) · 兩個類別變數的聯合分布如何？
- [a029 直方圖／Histogram](references/a029.md) · 值集中在哪些區間？
- [a030 箱型圖／Box Plot](references/a030.md) · 各組中位數、集中程度與尾端如何？
- [a031 小提琴圖／Violin Plot](references/a031.md) · 不同組的分布形狀及峰數如何？
- [a032 核密度圖／KDE Plot](references/a032.md) · 連續分布在哪些值附近較密？
- [a033 蜂群圖／Beeswarm Plot](references/a033.md) · 每筆觀測值在哪且有多擠？
- [a034 條帶圖／Strip Plot](references/a034.md) · 各組個體值有無聚集或離群？
- [a035 累積分布圖／ECDF](references/a035.md) · 有多少觀測值不超過門檻？
- [a036 分位數比較圖／Q–Q Plot](references/a036.md) · 樣本尾端和參考分布相符嗎？
- [a037 誤差棒圖／Error Bar Plot](references/a037.md) · 估計值有多不確定或資料有多分散？
- [a038 森林圖／Forest Plot](references/a038.md) · 各研究或子群效果方向和精度一致嗎？
- [a039 漏斗散佈圖／Funnel Plot](references/a039.md) · 研究效果是否隨估計精度不對稱？
- [a040 生存曲線／Survival Curve](references/a040.md) · 經過一段時間仍未發生事件的機率？
- [a102 華夫格圖／Waffle Chart](references/a102.md) · 各類分量佔總額多少？

## 看關係、模型與驗證

- [a041 散佈圖／Scatter Plot](references/a041.md) · 兩變數有關聯或離群值嗎？
- [a042 氣泡圖／Bubble Chart](references/a042.md) · 位置之外還要比較第三個量嗎？
- [a043 熱力圖／Heatmap](references/a043.md) · 矩陣中哪些組合特別高或低？
- [a044 等高線圖／Contour Plot](references/a044.md) · 哪些位置達到相同數值？
- [a045 散佈矩陣／Scatterplot Matrix](references/a045.md) · 哪些變數對有關？
- [a046 相關矩陣／Correlation Matrix](references/a046.md) · 哪些變數對關聯最強？
- [a047 六角分箱圖／Hexbin Plot](references/a047.md) · 大量散點集中在哪裡？
- [a048 迴歸圖／Regression Plot](references/a048.md) · 擬合的方向和資料偏離程度如何？
- [a049 殘差圖／Residual Plot](references/a049.md) · 線性模型還漏了什麼結構？
- [a050 PCA 投影圖／PCA Scatter Plot](references/a050.md) · 前幾個主成分上哪些樣本相近？
- [a051 ROC 曲線／ROC Curve](references/a051.md) · 門檻如何影響真陽性率與假陽性率？
- [a052 精確率召回率曲線／Precision–Recall Curve](references/a052.md) · 抓到更多正例會犧牲多少精確率？
- [a053 混淆矩陣／Confusion Matrix](references/a053.md) · 預測最常把哪一類判成另一類？
- [a054 校準圖／Calibration Plot](references/a054.md) · 預測機率是否符合觀測發生率？
- [a055 學習曲線／Learning Curve](references/a055.md) · 增加資料量是否改善模型？
- [a056 訓練損失曲線／Training Loss Curve](references/a056.md) · 模型有收斂嗎，驗證從哪時開始惡化？
- [a057 部分依賴圖／Partial Dependence Plot](references/a057.md) · 模型預測平均如何回應單一特徵？
- [a058 注意力熱力圖／Attention Heatmap](references/a058.md) · 哪些位置向哪些位置分配較高權重？
- [a059 布蘭德奧特曼圖／Bland–Altman Plot](references/a059.md) · 兩種量測方法彼此差多少？

## 看計畫、流程與結構

- [a060 甘特圖／Gantt Chart](references/a060.md) · 任務在哪段時間執行，哪些需要先完成？
- [a061 里程碑圖／Milestone Chart](references/a061.md) · 哪些檢核點落在哪些日期？
- [a062 關鍵路徑圖／Critical Path Diagram](references/a062.md) · 哪串相依活動決定最早完工時間？
- [a063 燃盡圖／Burndown Chart](references/a063.md) · 剩餘工作量能否在期限前歸零？
- [a064 燃起圖／Burnup Chart](references/a064.md) · 完成量追上總範圍了嗎？
- [a065 累積流程圖／Cumulative Flow Diagram](references/a065.md) · 哪個工作狀態積壓？
- [a066 流程圖／Flowchart](references/a066.md) · 資料或操作如何走完各個分支？
- [a067 泳道圖／Swimlane Diagram](references/a067.md) · 每一步由誰執行，交接發生在哪？
- [a068 資料流程圖／Data Flow Diagram](references/a068.md) · 資料從哪裡進、經過什麼、存在哪？
- [a069 狀態機圖／State Machine Diagram](references/a069.md) · 哪個事件會觸發狀態變更？
- [a070 服務藍圖／Service Blueprint](references/a070.md) · 前台行為依賴哪些後台流程？
- [a071 樹狀圖／Tree Diagram](references/a071.md) · 物件如何從根節點逐層拆解？
- [a072 組織圖／Organization Chart](references/a072.md) · 正式的報告線或層級是什麼？
- [a073 樹狀聚類圖／Dendrogram](references/a073.md) · 樣本在哪個距離被合併？
- [a074 桑基圖／Sankey Diagram](references/a074.md) · 各來源有多少流量去到各目的地？
- [a075 鄰接矩陣／Adjacency Matrix](references/a075.md) · 哪些節點兩兩相連？
- [a076 有向無環圖／Directed Acyclic Graph](references/a076.md) · 哪些步驟有依賴？
- [a077 系統架構圖／System Architecture Diagram](references/a077.md) · 主要元件怎樣分工、接線或交換資料？
- [a078 循序圖／Sequence Diagram](references/a078.md) · 多角色的呼叫與回覆依什麼順序發生？
- [a079 類別圖／UML Class Diagram](references/a079.md) · 類別如何繼承、組合或依賴？
- [a080 CONSORT 流程圖／CONSORT Flow Diagram](references/a080.md) · 隨機試驗各階段留存幾人？
- [a081 PRISMA 流程圖／PRISMA Flow Diagram](references/a081.md) · 文獻經搜尋與篩選後留下幾篇？

## 看門檻、品質與決策

- [a082 統計製程管制圖／SPC Chart](references/a082.md) · 製程是否超出一般波動？
- [a083 製程能力圖／Process Capability Plot](references/a083.md) · 穩定製程能否容納在規格內？
- [a084 主效應圖／Main Effects Plot](references/a084.md) · 改變單個因子時，平均反應怎麼變？
- [a085 交互作用圖／Interaction Plot](references/a085.md) · 一個因子的效果會隨另一個因子改變嗎？
- [a086 浴缸曲線／Bathtub Curve](references/a086.md) · 早期、穩定期和磨耗期的失效率怎樣？
- [a087 魚骨圖／Fishbone Diagram](references/a087.md) · 有哪些可能原因？
- [a088 風險矩陣／Risk Matrix](references/a088.md) · 哪些風險在可能性與衝擊上需先處理？
- [a089 艾森豪矩陣／Eisenhower Matrix](references/a089.md) · 哪些事先做、排程或委派？
- [a090 影響力努力矩陣／Impact–Effort Matrix](references/a090.md) · 哪些提案回報高、成本低？
- [a091 決策樹／Decision Tree](references/a091.md) · 哪個選擇以及其後果最值得追查？
- [a092 責任分配矩陣／RACI Matrix](references/a092.md) · 任務誰做、誰負責、諮詢或知會誰？
- [a093 多準則決策矩陣／Weighted Decision Matrix](references/a093.md) · 以多項準則評估，哪個選項較合適？
- [a094 KPI 指標卡／KPI Card](references/a094.md) · 關鍵數值和參照是多少？
- [a095 漏斗圖／Funnel Chart](references/a095.md) · 同一批對象在哪一步流失最多？
- [a096 世代分析圖／Cohort Heatmap](references/a096.md) · 不同起始批次同齡時如何？
- [a097 留存曲線／Retention Curve](references/a097.md) · 第幾期留存多少？
- [a098 成本數量利潤圖／Cost–Volume–Profit Chart](references/a098.md) · 何時從虧損轉成獲利？
- [a099 效率前緣圖／Efficiency Frontier](references/a099.md) · 哪些方案在兩個目標上未被同時支配？
- [a100 波德圖／Bode Plot](references/a100.md) · 系統增益和相位隨頻率如何變化？
- [a101 頻譜圖／Spectrum Plot](references/a101.md) · 哪些頻率成分最強？
