用最白話的方式＋兩張流程圖，把這 4 個統一架構的差別一次看懂：

### 圖 1：由簡入深的「幾何＋LDA＋神經」三階演進
- **`UniGeoLDA-3M`（提案 1，目前正在跑 `cand62c`）**：三軌**各自算完分數**，最後單層相加＋1 次 `SK1.0`（最簡單、零偽標）。
- **`Riemannian-DeepLDA`（提案 2）**：拔掉 CNN 的分類頭，把 CNN 特徵圖也算成協方差（`Deep-SPD`），跟多頻 SPD、ERP/xDAWN **全部丟進唯一一個聯合閉式 LDA**，自動消掉重疊訊號。
- **`OneShot-Bures-LDA`（提案 3）**：在提案 2 進聯合 LDA 前，加 **1 毫秒閉式 Bures-Wasserstein 矩陣對齊**，直接把目標場分佈扭回來源場（一次取代 `AG3 + CF6 + FGW`）。

```block
{"dir":"LR","layout":"grid","gridGap":[44,44],"nodes":[{"id":"raw","label":"原始腦波\n288×22×562","at":[0,1]},{"id":"nn","label":"神經骨幹\nZ2-DualBranch\n(轉 Deep-SPD)","at":[1,0]},{"id":"spd","label":"7 窗黎曼幾何\nSchur-SPD\n(取代 FB-TS+MKL7)","at":[1,1]},{"id":"erp","label":"一階線性\nBlock-sLDA\n(ERP+xDAWN)","at":[1,2]},{"id":"bw","label":"[提案 3 選配]\n1ms Bures\n無監督對齊","at":[2,1]},{"id":"head","label":"提案 1: 單層相加\n提案 2/3: 唯一聯合\nZ2 閉式多核 LDA","at":[3,1]},{"id":"sk","label":"唯一終端\nSK1.0 輸出","at":[4,1]}],"edges":[{"from":"raw","to":"nn"},{"from":"raw","to":"spd"},{"from":"raw","to":"erp"},{"from":"nn","to":"bw","label":"Deep-SPD"},{"from":"spd","to":"bw","label":"多頻 SPD"},{"from":"bw","to":"head"},{"from":"erp","to":"head","label":"0 偽標"},{"from":"head","to":"sk"}],"regions":[{"kind":"lane","label":"輸入","nodes":["raw"]},{"kind":"lane","label":"三正交模態","nodes":["nn","spd","erp"]},{"kind":"lane","label":"統一對齊與單一判別","nodes":["bw","head","sk"]}]}
```

---

### 圖 2：`Neuro-ICL`（W3，EEG 版 TabPFN — 真正 1 顆神經網路吞掉全部）
以前的神經網路「一次只看 1 題」，所以打不過能看整場 288 題的幾何外掛；`Neuro-ICL` 把**有答案的訓練場（288 題）＋沒答案的目標場（288 題）整包一起餵進同一顆 Set Transformer**，靠 Attention 一次做完「找最像的訓練題（取代 FGW/CF6）＋ 288 題互相競爭平衡（取代 Sinkhorn）」。

```block
{"dir":"LR","layout":"grid","gridGap":[48,44],"nodes":[{"id":"sup","label":"標註支援場\n(X_sup, Y_sup)\n288 題有答案","at":[0,0]},{"id":"qry","label":"無標註目標場\nX_qry\n288 題待猜","at":[0,1]},{"id":"enc","label":"共享 Z2 等變\n多物理編碼器\n(節律+ERP+相位)","at":[1,0]},{"id":"ca","label":"Support→Query\n跨場注意力\n(取代 FGW/CF6)","at":[2,0]},{"id":"sa","label":"Query↔Query\n場內自注意力\n(取代 Sinkhorn)","at":[3,0]},{"id":"out","label":"288 題\n一次輸出機率","at":[4,0]}],"edges":[{"from":"sup","to":"enc","label":"288 tokens"},{"from":"qry","to":"enc","label":"288 tokens"},{"from":"enc","to":"ca"},{"from":"ca","to":"sa"},{"from":"sa","to":"out"}],"regions":[{"kind":"lane","label":"整包上下文輸入","nodes":["sup","qry"]},{"kind":"lane","label":"單一 Neuro-ICL 網路","nodes":["enc","ca","sa","out"]}]}
```

（進度回報：W1 複數行波已完成重播確認未過門檻、跳過 Board；**提案 1 `UniGeoLDA-3M`（`cand62c`）** 仍在純 CPU 執行中，完成後馬上回報。）
