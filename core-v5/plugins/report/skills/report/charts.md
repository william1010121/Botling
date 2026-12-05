# 圖表索引

先用 `guide.md` 的「選哪種圖」。本索引取材自使用者的圖表圖鑑。mkfig 是 matplotlib 腳本，recipe 是 `kit/recipes/` 範本，diagram 是原生流程圖 JSON，表是 HTML 表格。

## Plotly figure JSON

標準數據圖優先用 Plotly。從 `kit/plotly-examples/` 複製 `lines.json`、`bars.json`、`scatter.json`、`facets.json`、`sankey.json` 或 `treemap.json`，填入實際資料，並用 `<div class="fg" data-plotly="figs/name.json" aria-label="…"></div>` 嵌入。建置使用 Botling 內建 Chromium，離線輸出隨外殼變色的 SVG。

- JSON 包含非空的 `data` 陣列和 `layout` 物件，檔案上限 2 MiB。使用靜態 SVG traces，資料放在圖檔內。WebGL、地圖、影格動畫、圖片圖層與點陣熱力圖可選用其他畫法。
- 預設寬 640 px，圖面留白和文字用報告範本。可用 `layout` 調整；寬高可設 120–1600 px，欄寬圖建議維持 640 左右。標題用 `layout.title.text`、副標用 `layout.title.subtitle.text`。線尾、條末或注釋直接標系列和數值。
- 類別色依序為 `#2F6FE0`、`#B26A00`、`#1E8A55`、`#7A4FD6`、`#D0342C`、`#8A8A93`（mkfig 的 C0–C5）。文字、次要文字、提示線、格線、底色可用 `#1C1C1F`、`#5F5F68`、`#7A7A83`、`#E3E3E8`、`#FFFFFF`。搭配 `rgba(47,111,224,0.25)` 等透明色也能跟著主題切換。

下方索引列出選圖考量和 Python 備用畫法。

## 比大小、差距與變化

- 長條圖／Bar Chart — 哪一類最大、相差多少？ — 由零線量長度，長標籤用橫條。 — mkfig `bar`／`barh`
- 群組長條圖／Grouped Bar Chart — 各分類內的群組誰較高？ — 比相鄰柱，群組多時拆小倍數。 — mkfig `bar`
- 棒棒糖圖／Lollipop Chart — 排名和數值差多少？ — 沿零線到圓點讀值，負值朝另一側，直接標重點值。 — recipe `lollipop`
- 啞鈴圖／Dumbbell Chart — 同一類別的兩次測量差多少？ — 線長是差距，點形區分兩端。交代配對口徑。 — recipe `dumbbell`
- 發散長條圖／Diverging Bar Chart — 哪些偏離基準且偏向哪一側？ — 中線為零差，方向是正負、長度是距離。標明基準及差值的單位。 — mkfig `barh`
- 點圖／Cleveland Dot Plot — 類別數值可如何排名？ — 讀點在數軸上的位置，座標範圍要明示。 — mkfig `scatter`
- 斜率圖／Slope Chart — 從第一個狀態到第二個，誰升降或反轉？ — 兩端使用同一刻度，線交叉表示相對排名互換。 — mkfig `plot`
- 子彈圖／Bullet Chart — 單一指標距離目標還有多遠？ — 主條是實績、短線是目標，背景分帶需有可解釋的門檻和共用單位。 — mkfig `barh` + `vlines`
- 差距圖／Gap Chart — 實績與目標的差值落在哪？ — 以目標為零，標明差值是原單位、百分點或相對百分比。 — mkfig `scatter`／`barh`
- 瀑布圖／Waterfall Chart — 哪些貢獻解釋起點到終點的淨變化？ — 浮柱從前一個累計值起畫，起終總值從零起畫。確認分項可相加。 — recipe `waterfall`
- 柏拉圖／Pareto Chart — 優先處理哪些項目能涵蓋最多問題？ — 長條依頻數排序，另畫累計占比及分母，從前幾項看覆蓋率。 — mkfig 共享類別軸的上下兩圖
- 龍捲風圖／Tornado Chart — 哪項假設影響最大？ — 各列為一項輸入的低、高情境。保持共用基準與可比的擾動範圍。 — mkfig `barh`
- 折線圖／Line Chart — 指標何時轉折？ — 按實際時間排點，遇缺測就斷線。 — mkfig `plot`
- 面積圖／Area Chart — 隨時間起伏的量級有多大？ — 從共同零線讀高度，填色用來強調量級。多條相互覆蓋時改折線。 — mkfig `fill_between`
- 階梯圖／Step Chart — 費率或狀態從哪個時點開始維持新值？ — 水平段表示維持，垂直段是跳變。說明新值在哪個端點生效。 — mkfig `step`
- 移動平均圖／Moving Average Chart — 去除短波動後趨勢怎麼變？ — 標視窗長度及對齊方式，用淡線留原值，落後平均會延遲轉折。 — mkfig `plot`
- 預測區間圖／Prediction Interval Chart — 未來觀測值可能到哪裡？ — 中線是預測，帶寬是指定涵蓋率的區間。 — mkfig `plot` + `fill_between`
- 趨勢圖（連檢圖）／Run Chart — 是否有長連串或趨勢？ — 依時間對中位數參考線讀連續偏移。 — mkfig `plot` + `axhline`
- 季節性圖／Seasonal Plot — 哪些週期有重複的高低峰？ — X 軸對齊週期內的位置。比較各年份用相同定義。 — mkfig `plot`／recipe `small_multiples`
- 累積曲線／Cumulative Curve — 從起點累積多少，何時加快？ — 高度是累積值，斜率是累積速率。比較之前對齊起點和分母。 — mkfig `plot`
- 排名變化圖／Bump Chart — 不同時點誰超越誰？ — 名次 1 放最上方並直接標線尾。名次接近時仍可能有很大的原始分數差。 — mkfig `plot`
- 小倍數圖／Small Multiples — 同一走勢各組一致嗎？ — 各格共用軸範圍、排序和單位。 — recipe `small_multiples`

## 看組成、分布與不確定性

- 圓餅圖／Pie Chart — 少量互斥分類各占總量多少？ — 合計 100%，最多五片，直接標值。 — mkfig `pie`
- 矩形樹圖／Treemap — 各分類和子項在總量中占多少？ — 比的是矩形面積，同色框表示同一父群。小格的精確值放進 `details.more` 的表格。 — recipe `treemap`
- 100% 堆疊長條圖／100% Stacked Bar Chart — 各組比例如何？ — 每條總長固定，中段無共同起點，精確值表放進 `details.more`。 — mkfig `barh` 正規化堆疊
- 堆疊長條圖／Stacked Bar Chart — 各組總量及分項規模如何？ — 讀全長與各段長度。總量與占比是不同問題，交代計量單位。 — mkfig `bar` 的 `bottom`
- 堆疊面積圖／Stacked Area Chart — 總量及各部分如何隨時間改變？ — 讀色帶的垂直厚度和頂線，色帶順序全程固定。 — mkfig `stackplot`
- 馬賽克圖／Mosaic Plot — 兩個類別變數的聯合分布如何？ — 欄寬是邊際比例，切片高度是條件比例，面積是聯合比例。 — mkfig `Rectangle`
- 直方圖／Histogram — 值集中在哪些區間？ — 每箱代表連續區間，調整箱寬檢查形狀。箱寬不等時用密度使面積對應頻率。 — mkfig `hist`
- 箱型圖／Box Plot — 各組中位數、集中程度與尾端如何？ — 箱為 Q1–Q3，線為中位數，鬚和離群點依所採規則說明。 — mkfig `boxplot`
- 小提琴圖／Violin Plot — 不同組的分布形狀及峰數如何？ — 寬度代表估計密度，頻寬會改變峰形。加樣本量或分位數。 — mkfig `violinplot`
- 核密度圖／KDE Plot — 連續分布在哪些值附近較密？ — 曲線面積為 1，峰形依頻寬。注意平滑可能超過資料的自然邊界。 — mkfig `plot`，輸入已估密度
- 蜂群圖／Beeswarm Plot — 每筆觀測值在哪且有多擠？ — 值軸位置有意義，另一軸的錯開只是避重疊。 — mkfig `scatter`，輸入已排點位置
- 條帶圖／Strip Plot — 各組個體值有無聚集或離群？ — 數值方向可量讀，橫向微抖只為分開同值。多點時降低透明度。 — mkfig `scatter`
- 累積分布圖／ECDF — 有多少觀測值不超過門檻？ — X 軸找門檻再讀累計比例，可反查分位。用階梯保留實際跳點。 — mkfig `step`／`ecdf`
- 分位數比較圖／Q–Q Plot — 樣本尾端和參考分布相符嗎？ — 比同機率的分位點，沿參考線表示接近，尾端彎曲表示分布尾部差異。 — mkfig `scatter`
- 誤差棒圖／Error Bar Plot — 估計值有多不確定或資料有多分散？ — 標清 SD、SE 或 CI 及樣本量，CI 相疊程度本身不能代替檢定。 — mkfig `errorbar`
- 森林圖／Forest Plot — 各研究或子群效果方向和精度一致嗎？ — 點是估計、橫線是區間，零效果線對差值是 0、對比值是 1。 — mkfig `errorbar` + `axvline`
- 漏斗散佈圖／Funnel Plot — 研究效果是否隨估計精度不對稱？ — 小研究散布通常較大；不對稱也可能來自異質性或選樣，不能單獨定案。 — mkfig `scatter` + 參考界線
- 生存曲線／Survival Curve — 經過一段時間仍未發生事件的機率？ — 曲線在事件發生時下降，標截尾和在險人數，兩組後段樣本可能很少。 — mkfig `step`，輸入已估曲線

## 看關係、模型與驗證

- 散佈圖／Scatter Plot — 兩變數有關聯或離群值嗎？ — 一點一筆，過密就分箱。相關形狀本身無法建立因果。 — mkfig `scatter`
- 氣泡圖／Bubble Chart — 位置之外還要比較第三個量嗎？ — 以圓面積編碼並附對照。特別大的點會遮蔽小點。 — mkfig `scatter(s=…)`
- 熱力圖／Heatmap — 矩陣中哪些組合特別高或低？ — 連續色階附色條，跨圖固定範圍。正負差異以有意義的中心分色。 — mkfig `imshow`
- 等高線圖／Contour Plot — 哪些位置達到相同數值？ — 讀等值線及相鄰線的距離。交代格點、插值方法與線級距。 — mkfig `contour`／`contourf`
- 散佈矩陣／Scatterplot Matrix — 哪些變數對有關？ — 各格是一對，對角線放單變數分布。 — mkfig `subplots` + `scatter`
- 相關矩陣／Correlation Matrix — 哪些變數對關聯最強？ — 色階固定 −1 至 1，標相關種類。 — mkfig `imshow`
- 六角分箱圖／Hexbin Plot — 大量散點集中在哪裡？ — 每格顏色是箱內計數或統計值，註明線性或對數色條及格寬。 — mkfig `hexbin`
- 迴歸圖／Regression Plot — 擬合的方向和資料偏離程度如何？ — 同時看散點、模型線及點的範圍，區間註明預測或估計。 — mkfig `scatter` + `plot`
- 殘差圖／Residual Plot — 線性模型還漏了什麼結構？ — 看零線兩側是否有彎曲、漏斗或群聚，說明殘差有無標準化。 — mkfig `scatter` + `axhline`
- PCA 投影圖／PCA Scatter Plot — 前幾個主成分上哪些樣本相近？ — 軸標解釋變異比例並交代資料是否標準化。 — mkfig `scatter`，輸入已投影座標
- ROC 曲線／ROC Curve — 門檻如何影響真陽性率與假陽性率？ — 讀指定操作點及其門檻。少數正類時也查 PR 曲線。 — mkfig `plot`
- 精確率召回率曲線／Precision–Recall Curve — 抓到更多正例會犧牲多少精確率？ — 對照正類比例基線。跨資料集比較時交代母體盛行率。 — mkfig `plot`
- 混淆矩陣／Confusion Matrix — 預測最常把哪一類判成另一類？ — 明標真實／預測所在軸，說明用計數還是按列或欄正規化。 — mkfig `imshow` 或 HTML 表
- 校準圖／Calibration Plot — 預測機率是否符合觀測發生率？ — 讀分箱點到對角線的偏差，附各箱樣本數以免過度解讀稀疏格。 — mkfig `plot`
- 學習曲線／Learning Curve — 增加資料量是否改善模型？ — 對齊訓練樣本數，比訓練與驗證表現。用相同切分與評分口徑。 — mkfig `plot`
- 訓練損失曲線／Training Loss Curve — 模型有收斂嗎，驗證從哪時開始惡化？ — 以步或輪對齊訓練與驗證，標損失切換。 — mkfig `plot`
- 部分依賴圖／Partial Dependence Plot — 模型預測平均如何回應單一特徵？ — 在相關特徵下可能評估到資料稀少組合，註明資料範圍。 — mkfig `plot`，輸入已算結果
- 注意力熱力圖／Attention Heatmap — 哪些位置向哪些位置分配較高權重？ — 標 head、layer 與遮罩，清楚交代 query 和 key 的方向。 — mkfig `imshow`
- 布蘭德奧特曼圖／Bland–Altman Plot — 兩種量測方法彼此差多少？ — 橫軸成對平均，縱軸成對差值。 — mkfig `scatter` + `axhline`

## 看計畫、流程與結構

- 甘特圖／Gantt Chart — 任務在哪段時間執行，哪些需要先完成？ — 橫條起訖為期間、箭頭為相依、菱形為里程碑。 — recipe `gantt`
- 里程碑圖／Milestone Chart — 哪些檢核點落在哪些日期？ — 每點是一個事件，標計畫／實際日期及狀態。 — mkfig `scatter` 或 HTML 時間軸
- 關鍵路徑圖／Critical Path Diagram — 哪串相依活動決定最早完工時間？ — 依工期和依賴找零浮時路徑。 — diagram
- 燃盡圖／Burndown Chart — 剩餘工作量能否在期限前歸零？ — 讀剩餘量與時間，範圍加入時可上升。避免把跳升當作進度倒退。 — mkfig `step`／`plot`
- 燃起圖／Burnup Chart — 完成量追上總範圍了嗎？ — 同時畫累計完成與總範圍，兩線縱向差是剩餘工作。 — mkfig `step`／`plot`
- 累積流程圖／Cumulative Flow Diagram — 哪個工作狀態積壓？ — 帶寬是該狀態的件數，曲線須用同一資料截點與工作單位。 — mkfig `stackplot`
- 流程圖／Flowchart — 資料或操作如何走完各個分支？ — 沿箭頭讀，出口標條件並畫失敗路徑。 — diagram
- 泳道圖／Swimlane Diagram — 每一步由誰執行，交接發生在哪？ — 跨泳道看責任移轉，每節點一個責任區。 — diagram 的 `regions`
- 資料流程圖／Data Flow Diagram — 資料從哪裡進、經過什麼、存在哪？ — 邊標負載並區分控制訊號。 — diagram
- 狀態機圖／State Machine Diagram — 哪個事件會觸發狀態變更？ — 節點是狀態、邊是事件或條件。標出起始狀態與終止條件。 — diagram（精簡版）
- 服務藍圖／Service Blueprint — 前台行為依賴哪些後台流程？ — 對齊顧客、接觸點、前台和後台，清楚標出跨線交接。 — diagram 的 `regions` 或 HTML 表
- 樹狀圖／Tree Diagram — 物件如何從根節點逐層拆解？ — 沿父子邊讀隸屬，每個節點只有一個父節點。多重關聯用 DAG。 — diagram
- 組織圖／Organization Chart — 正式的報告線或層級是什麼？ — 沿隸屬邊追到各團隊。 — diagram
- 樹狀聚類圖／Dendrogram — 樣本在哪個距離被合併？ — 接合高度由 linkage 和距離決定。 — mkfig `plot`，輸入已算合併座標
- 桑基圖／Sankey Diagram — 各來源有多少流量去到各目的地？ — 線帶寬度代表同一單位的量，端點數字是流入／流出總和。 — Plotly `sankey`，雙欄可用同名 mkfig recipe
- 鄰接矩陣／Adjacency Matrix — 哪些節點兩兩相連？ — 行列用同一節點排序，有向圖註明來源到目的地。 — mkfig `imshow` 或 HTML 表
- 有向無環圖／Directed Acyclic Graph — 哪些步驟有依賴？ — 箭頭指出依賴方向，路徑無迴圈。外觀不代表時間長短。 — diagram
- 系統架構圖／System Architecture Diagram — 主要元件怎樣分工、接線或交換資料？ — 沿主步驟讀，在邊上標負載。 — diagram 的 `regions` 與 `figure-wide`
- 循序圖／Sequence Diagram — 多角色的呼叫與回覆依什麼順序發生？ — 向下讀時間順序，箭頭從發送者指向接收者。垂直距離未必是耗時。 — sequence JSON
- 類別圖／UML Class Diagram — 類別如何繼承、組合或依賴？ — UML 繼承用空心三角指向父類別。只交代關係時可用表格加關係欄。 — 不支援完整 UML
- CONSORT 流程圖／CONSORT Flow Diagram — 隨機試驗各階段留存幾人？ — 對帳分組、排除、追蹤和分析數，排除原因放對應支路。 — diagram
- PRISMA 流程圖／PRISMA Flow Diagram — 文獻經搜尋與篩選後留下幾篇？ — 各節點記口徑與數量，分清紀錄、報告及研究，核對排除原因。 — diagram

## 看門檻、品質與決策

- 統計製程管制圖／SPC Chart — 製程是否超出一般波動？ — 比中心線及上下管制限，管制限按資料型態及穩定基期估計，與規格限分開。 — mkfig `plot` + `axhline`
- 製程能力圖／Process Capability Plot — 穩定製程能否容納在規格內？ — 比分布與規格上／下限，能力指標搭配足夠樣本與假設。 — mkfig `hist` + `axvline`
- 主效應圖／Main Effects Plot — 改變單個因子時，平均反應怎麼變？ — 每點是同因子層級的平均；有交互作用時另看分組結果。 — mkfig `plot`／recipe `small_multiples`
- 交互作用圖／Interaction Plot — 一個因子的效果會隨另一個因子改變嗎？ — 線條越不平行，交互作用訊號越明顯。 — mkfig `plot` + `errorbar`
- 浴缸曲線／Bathtub Curve — 早期、穩定期和磨耗期的失效率怎樣？ — 縱軸是瞬時失效率，示意模型與實測估計要標清楚。 — mkfig `plot`
- 魚骨圖／Fishbone Diagram — 有哪些可能原因？ — 大枝是原因分類，小枝是待驗證的假設。 — diagram 樹狀替代或 HTML 表
- 風險矩陣／Risk Matrix — 哪些風險在可能性與衝擊上需先處理？ — 列出級距與分界，同格仍可能需不同處置。 — HTML 表
- 艾森豪矩陣／Eisenhower Matrix — 哪些事先做、排程或委派？ — 緊急放左、重要放上時，左上先處理。 — HTML 表
- 影響力努力矩陣／Impact–Effort Matrix — 哪些提案回報高、成本低？ — 把努力與影響各自標明尺度及分界，邊界附近保留判斷依據。 — mkfig `scatter` 或 HTML 表
- 決策樹／Decision Tree — 哪個選擇以及其後果最值得追查？ — 出口標行動或條件，葉節點標結果。若比較期望值，每個機會節點列完整機率。 — diagram
- 責任分配矩陣／RACI Matrix — 任務誰做、誰負責、諮詢或知會誰？ — 逐列看是否有可定位的負責人，標角色字母的含義。 — HTML 表
- 多準則決策矩陣／Weighted Decision Matrix — 以多項準則評估，哪個選項較合適？ — 交代評分方向及權重，先對齊尺度再加權並試改權重。 — HTML 表
- KPI 指標卡／KPI Card — 關鍵數值和參照是多少？ — 值旁附單位、期間與基準，避免在每張圖重複展示同一數字。 — HTML `.kpi-grid`
- 漏斗圖／Funnel Chart — 同一批對象在哪一步流失最多？ — 報各階段分母、轉換率與全程留存。 — mkfig `barh`（同一零線）
- 世代分析圖／Cohort Heatmap — 不同起始批次同齡時如何？ — 每橫列是一個加入批次，從左到右沿相對時間。未觀測期與零分開。 — mkfig `imshow`
- 留存曲線／Retention Curve — 第幾期留存多少？ — 分母固定在起始批次，標留存定義。 — mkfig `plot`
- 成本數量利潤圖／Cost–Volume–Profit Chart — 何時從虧損轉成獲利？ — 讀收入與成本的交點，兩線間的垂直差為累計邊際貢獻扣除固定成本。 — mkfig `plot` + `fill_between`
- 效率前緣圖／Efficiency Frontier — 哪些方案在兩個目標上未被同時支配？ — 標各軸偏好方向和取捨。 — mkfig `scatter`，以已算前緣疊 `plot`
- 波德圖／Bode Plot — 系統增益和相位隨頻率如何變化？ — 共用對數頻率軸，分上下兩圖，標 dB 與角度。 — mkfig `semilogx`
- 頻譜圖／Spectrum Plot — 哪些頻率成分最強？ — 對照頻率解析度，說明振幅或功率與窗函數。 — mkfig `plot`，輸入已算頻譜

## 備用畫法

- **mkfig**：自訂科學圖、點陣熱力圖，或用下方 recipe 快速出圖。執行 `python3 '<skill-dir>/kit/mkfig.py' figs/name script.py [args…]`，於 `.fg` 放入 `name-light.png` 與 `name-dark.png`，分別加 `.fg-l`、`.fg-d` 和替代文字。
- **Altair／Vega-Lite**：統計圖、疊層和分面可用 `python3 '<skill-dir>/kit/mkvl.py' figs/name spec.json` 或傳入將圖指定給 `chart` 的 Python 腳本。資料用內嵌值。缺少套件時用 mkfig。版本見 `kit/requirements-vl.txt`，用法見 `kit/vl-examples/`。無系統中文字型時，可在腳本中用 `vl_convert.register_font_directory(...)` 載入本機字型。
- **圖表 SVG**：mkvl 加 `--svg`（放在輸出名稱之前）。用 `<div class="fg" data-chart="figs/name-light.svg" aria-label="…"></div>` 內嵌，建置會一併載入同資料夾的深色圖。SVG 需有 `data-botling-chart` 標記。
- **獨立 Plotly 圖檔**：已有 Plotly、Kaleido 和 Chrome 的環境可用 `kit/mkplotly.py` 匯出 PNG 或 SVG。`data-chart="figs/name.svg"` 可嵌入它的主題 SVG。Botling 的常規圖表直接用 `data-plotly`。

## 容易搞混

- **長條圖與直方圖。** 長條按類別排列，直方按連續數軸相鄰分箱。
- **箱型圖、小提琴圖與誤差棒。** 箱與小提琴描述觀測分布；誤差棒可以是描述分散或估計精度，依 SD、SE 或 CI 的標示解讀。
- **連檢圖與 SPC。** 中位數連檢觀察連串或趨勢；SPC 需要依資料型態和基期算管制限。
- **數量堆疊與 100% 堆疊。** 前者保留每組總量，後者讓各組的比例可比較。桑基另外回答量怎樣在來源和目的地之間分配。
- **矩形樹圖與樹狀圖。** 矩形樹圖用面積比較份額，樹狀圖畫隸屬關係。
- **流程圖、循序圖與甘特圖。** 沒有時間維度的分支和轉換用流程圖。跨角色的呼叫順序用循序圖。計畫、排程或隨時間推進的進度優先用甘特圖，標出任務相依關係。時間估計標「預估」（ESTIMATED），日期未確認時使用相對天數或週數。

## 範本輸入

在 mkfig 的腳本中寫 `from recipes import <module>`，用報告資料呼叫 `plot`，回傳 Figure 並沿用 mkfig 主題。

| 模組 | 呼叫格式 | 使用時注意 |
|---|---|---|
| `sankey` | `plot([(來源, 去向, 正流量), …], unit="kg")` | 限來源與去向各一欄，流量用相同單位。中繼節點用 Plotly `sankey`。輸入端點順序決定圖中順序，可重排以減少交叉。 |
| `treemap` | `plot({父群: [(項目, 正數), …]})` | 一層群組加一層項目。小格的精確值放進 `details.more` 的表格。 |
| `gantt` | `plot([(名稱, 開始, 結束), …], xlabel="天", dependencies=[(前置, 後續)], milestones=[(名稱, 時點)])` | 共用數值軸，名稱唯一。後兩項選填。 |
| `dumbbell` | `plot([(分類, 值一, 值二), …], xlabel="分", series=("前", "後"))` | 兩次共用單位與分類。 |
| `small_multiples` | `plot([(面板名, x值, y值), …], xlabel="週", ylabel="件")` | 共用軸與單位，跨圖也固定範圍。 |
| `waterfall` | `plot(起始值, [(分項, 帶符號增量), …], ylabel="元", start_label="期初", end_label="期末")` | 終點由分項累加；分項以共同單位表示。 |
| `lollipop` | `plot([(分類, 數值), …], xlabel="件")` | 自動由大到小排序，以零為比較基準。 |

每個 `plot` 都接受選填的 `title=`、`subtitle=`（圖內左對齊的標題與副標）。`dumbbell`、`lollipop` 另有 `fmt="{:+.1f}%"` 設數值標籤格式；`gantt` 另有 `duration_label="{:g} 天"` 在長條上標工期。自訂圖可用 `recipes/_style.py` 的 `tint`、`soft`、`RoundedBar`、`halo`、`key`、`unit_note`、`finish`，與範本同一套外觀。
