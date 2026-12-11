export const VIEW = "botling.tickets.tab";
export const TYPES = ["不懂的問題", "想測的想法", "表現異常"] as const;
export const STATES = ["規劃中", "待審視", "執行中", "已解"] as const;
export const TEXT_LIMIT = 4000;

export const UNCLASSIFIED = "待歸類";
export type TopicRule = { name: string; keywords: readonly string[] };

export function topicFor(text: string, rules: readonly TopicRule[]) {
  const lower = text.toLowerCase();
  return rules.find(rule => rule.keywords.some(word => lower.includes(word.toLowerCase())))?.name ?? UNCLASSIFIED;
}
