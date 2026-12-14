export const VIEW = "botling.tickets.tab";
export const TYPES = ["不懂的問題", "想測的想法", "表現異常"] as const;
export const STATES = ["規劃中", "待審視", "執行中", "已解"] as const;
export const TEXT_LIMIT = 4000;
/** A reply's stages on its ticket: the app sent it, the coordinator received it, is answering or applying it, done. */
export const REVIEW_STAGES = ["sent", "received", "working", "done"] as const;
/** The answer is written on the reply strip: two or three sentences. The long explanation belongs in the report. */
export const ANSWER_LIMIT = 600;
export const REPLY_LIMIT = 100;
export const SECTION_LIMIT = 20;

export const UNCLASSIFIED = "待歸類";
export type TopicRule = { name: string; keywords: readonly string[] };

export function topicFor(text: string, rules: readonly TopicRule[]) {
  const lower = text.toLowerCase();
  return rules.find(rule => rule.keywords.some(word => lower.includes(word.toLowerCase())))?.name ?? UNCLASSIFIED;
}
