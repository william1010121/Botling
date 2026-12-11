export const VIEW = "botling.tickets.tab";
export const TYPES = ["不懂的問題", "想測的想法", "表現異常"] as const;
export const STATES = ["規劃中", "待審視", "執行中", "已解"] as const;
export const TEXT_LIMIT = 4000;

export const topics: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:ern|epfl|loge|spd|gram|mbs)\b|一階|[sb]‖/i, "SPD 一階融合"],
  [/\b(?:l1b|ts-center|ob-erp|hinss|stress)\b|旋轉|對齊/i, "L1b 與旋轉對齊"],
  [/\b(?:ea|db6|temporal|dw36|k3)\b/i, "EA 預處理機制"],
  [/\b(?:d=19|d=22|xsub|eegnet|sccnet)\b|骨幹|維度/i, "骨幹與維度"],
];

export const topicFor = (text: string) => topics.find(([pattern]) => pattern.test(text))?.[1] ?? "待歸類";
