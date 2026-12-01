```mermaid
flowchart TD
    A["原始 Part 3 MAT 資料<br/>訓練 13 檔: S01-S09_T + S01-S04_E (3,744 trials)<br/>測試 5 檔: S05, S06, S0A, S0B, S0C_E (1,440 trials)"]

    subgraph NN["神經支線: 15 -> 5 -> 1 階層蒸餾 (窗 0:562, ra_s01 白化)"]
        direction TB
        B1["第 1 層: 15 顆教師 base_00..14<br/>dual_ms_net, seeds 42..56, 各 150 ep + EMA"]
        B2["生成 24,000 筆合成 trial (pool seed 99000)<br/>5 組各 3 教師算幾何平均 soft targets"]
        B3["第 2 層: 5 顆中層學生 D1..D5<br/>實樣 CE + 合成 KL (T=2), 各 50 ep"]
        B4["第 3 層: 最終學生 D_final<br/>由 D1..D5 蒸餾, 50 ep"]
        B1 --> B2 --> B3 --> B4
    end

    subgraph GEOM["CPU 幾何支線 (窗 62:562, AIRM / OAS)"]
        direction TB
        G1["FB-TS Ridge<br/>12 頻帶 x 3 重疊窗 (36 SPD blocks)"]
        G2["FBCSP Ridge<br/>9 頻帶 x 2 窗 CSP log-var"]
    end

    A --> NN
    A --> GEOM

    subgraph KNOWN["Known-ID 分流: S05_E, S06_E (576 筆)"]
        direction TB
        K1["D_final AdaBN (0.5)"]
        K2["D_final 用同人 T 檔微調 25 ep (FT)"]
        K3["混合機率: 0.3 AdaBN + 0.7 FT"]
        K4["SK1.0 (Sinkhorn 類別平衡)"]
        K5["AG3 (3 輪, 融合個人 FB-TS / FBCSP 幾何)"]
        K1 --> K3
        K2 --> K3
        K3 --> K4 --> K5
    end

    subgraph ANON["Anonymous 分流: S0A, S0B, S0C_E (864 筆)"]
        direction TB
        U1["D_final AdaBN (0.5)"]
        U2["SK1.0 (Sinkhorn 類別平衡)"]
        U3["CF6 (2 輪 6 折交叉擬合, 融合全域 FB-TS + FBCSP)"]
        U1 --> U2 --> U3
    end

    B4 --> K1
    B4 --> K2
    B4 --> U1
    G1 --> K5
    G2 --> K5
    G1 --> U3
    G2 --> U3

    OUT["逐列 argmax 依 sample_submission.csv 順序輸出<br/>submission_r7_retrain_t4.csv (1,440 筆, Kaggle 0.84763)"]
    K5 --> OUT
    U3 --> OUT
```
