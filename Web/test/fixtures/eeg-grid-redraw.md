把第一張「幾何＋LDA＋神經」三階演進流程圖重畫為乾淨、無跨欄跳線的完整版：

```block
{"dir":"LR","layout":"grid","gridGap":[56,48],"nodes":[{"id":"raw","label":"原始腦波\n288×22×562","at":[0,1]},{"id":"nn","label":"神經骨幹\nZ2-DualBranch\n提案 2 轉 Deep-SPD","at":[1,0]},{"id":"spd","label":"7 窗黎曼幾何\nSchur-SPD\n取代 FB-TS 與 MKL7","at":[1,1]},{"id":"erp","label":"一階線性\nBlock-sLDA\nERP 與 xDAWN","at":[1,2]},{"id":"bw","label":"提案 3 選配\n1ms Bures-Wasserstein\n無監督流形對齊","at":[2,1]},{"id":"keep","label":"嚴格零偽標通道\n不參與對齊迭代","at":[2,2]},{"id":"head","label":"提案 1 單層相加\n提案 2 與 3 唯一聯合\nZ2 閉式多核 LDA","at":[3,1]},{"id":"sk","label":"唯一終端\nSK1.0 輸出","at":[4,1]}],"edges":[{"from":"raw","to":"nn","label":"寬頻"},{"from":"raw","to":"spd","label":"寬頻"},{"from":"raw","to":"erp","label":"低頻"},{"from":"nn","to":"bw","label":"Deep-SPD"},{"from":"spd","to":"bw","label":"多頻 SPD"},{"from":"erp","to":"keep","label":"0 偽標"},{"from":"bw","to":"head","label":"對齊後二階"},{"from":"keep","to":"head","label":"一階證據"},{"from":"head","to":"sk","label":"4 類 logits"}],"regions":[{"kind":"lane","label":"1. 輸入","nodes":["raw"]},{"kind":"lane","label":"2. 三正交模態","nodes":["nn","spd","erp"]},{"kind":"lane","label":"3. 無監督對齊層","nodes":["bw","keep"]},{"kind":"lane","label":"4. 統一判別與輸出","nodes":["head","sk"]}]}
```

（`UniGeoLDA-3M` / `cand62c` 仍在純 CPU 執行中，完成後馬上回報。）
