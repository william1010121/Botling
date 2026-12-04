```block
{"dir":"TB","layout":"grid","gridGap":[40,45],"nodes":[
{"id":"in","label":"輸入 22 通道 × 500 點","at":[1,0]},
{"id":"ea","label":"對稱版 EA 白化（整場）","at":[2,0]},
{"id":"pe","label":"偶座標 14 維：中線 + (左+右)/√2","at":[1,1]},
{"id":"po","label":"奇座標 8 維：(左−右)/√2","at":[2,1]},
{"id":"te","label":"時間濾波 8 個 × 65 點（共用權重）","at":[1,2]},
{"id":"to","label":"時間濾波 8 個 × 65 點（共用權重）","at":[2,2]},
{"id":"se","label":"空間層 偶→偶，每濾波 8 個，共 64 路","at":[1,3]},
{"id":"so","label":"空間層 奇→奇，每濾波 8 個，共 64 路","at":[2,3]},
{"id":"f1e","label":"一階偶：tanh→卷積→4 段時間平均，256 維","at":[0,4]},
{"id":"s2e","label":"二階偶：log 對角 + asinh 非對角（偶×偶、奇×奇），576 維","at":[1,4]},
{"id":"s2o","label":"二階奇：asinh（偶×奇），512 維","at":[2,4]},
{"id":"f1o","label":"一階奇：tanh→卷積→4 段時間平均，256 維（無偏置）","at":[3,4]},
{"id":"fce","label":"全連接 偶 36 維 + tanh","at":[1,5]},
{"id":"fco","label":"全連接 奇 36 維 + tanh（無偏置）","at":[2,5]},
{"id":"he","label":"偶讀出 3 維：(左+右)/2、腳、舌","at":[1,6]},
{"id":"ho","label":"奇讀出 1 維：(左−右)/2","at":[2,6]},
{"id":"out","label":"4 類輸出：左 = 均值+差，右 = 均值−差，腳，舌","at":[1,7]}
],"edges":[
{"from":"in","to":"ea"},
{"from":"ea","to":"pe"},{"from":"ea","to":"po"},
{"from":"pe","to":"te"},{"from":"po","to":"to"},
{"from":"te","to":"se"},{"from":"to","to":"so"},
{"from":"se","to":"f1e"},{"from":"se","to":"s2e"},{"from":"se","to":"s2o"},
{"from":"so","to":"s2e"},{"from":"so","to":"s2o"},{"from":"so","to":"f1o"},
{"from":"f1e","to":"fce"},{"from":"s2e","to":"fce"},
{"from":"s2o","to":"fco"},{"from":"f1o","to":"fco"},
{"from":"fce","to":"he"},{"from":"fco","to":"ho"},
{"from":"he","to":"out"},{"from":"ho","to":"out"}
]}
```
