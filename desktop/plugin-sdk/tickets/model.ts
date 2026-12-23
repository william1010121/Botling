export const VIEW = "botling.tickets.tab";
export const TYPES = ["不懂的問題", "想測的想法", "表現異常"] as const;
export const STATES = ["規劃中", "待審視", "執行中", "已解"] as const;
export type State = (typeof STATES)[number];
export const TEXT_LIMIT = 4000;
/** A ticket's short title in the question tree (a model writes one; the user may set their own). */
export const TITLE_LIMIT = 40;
/** What the tree and lists name a ticket by: its short title, or the question's own words until it has one. */
export const shownTitle = (ticket: { text: string; title?: { text: string } }) => ticket.title?.text ?? ticket.text;
/** The one-line answer under a question (about two lines). The long explanation belongs in the report. */
export const ANSWER_LIMIT = 120;
/** Answers written before one ticket was one report could be this long; they are kept as written. */
export const LEGACY_ANSWER_LIMIT = 600;
/** Questions the user may ask on one ticket, the first (the ticket's own text) included. */
export const QUESTION_LIMIT = 100;
/** Questions one stored ticket may hold: one converted from 100 replies of the format before (its own text and them). */
export const QUESTION_KEEP = 101;
/** Replies a ticket of the format before could hold. */
export const LEGACY_REPLY_LIMIT = 100;
/** Report sections one answer may cite. */
export const CITE_LIMIT = 10;
/** Sections with an id and a heading one report may have; the ticket keeps at most SECTION_KEEP, removed ones included. */
export const SECTION_LIMIT = 60;
export const SECTION_KEEP = 100;
/** Revisions kept per section for 「已更新」 (the questions that changed it after a citation). */
export const SECTION_LOG = 20;

export const UNCLASSIFIED = "待歸類";
export type TopicRule = { name: string; keywords: readonly string[] };

export function topicFor(text: string, rules: readonly TopicRule[]) {
  const lower = text.toLowerCase();
  return rules.find(rule => rule.keywords.some(word => lower.includes(word.toLowerCase())))?.name ?? UNCLASSIFIED;
}

/** A section the worker gave a stable id: `s2`, or a letter, then letters, digits, `_` or `-`. */
export const SECTION_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** How a section is named on chips and in menus: `§2` for `s2`, `§intro` for another id. */
export const sectionLabel = (id: string) => "§" + (/^s\d+$/.test(id) ? id.slice(1) : id);

/** The shapes the state is derived from (the store's ticket satisfies them; kept here so the web part needs no zod). */
type Answered = { answer: object | null };
export type StateInput = Answered & {
  questions: readonly Answered[];
  assigned: object | null;
  steps: readonly unknown[];
  solvedAt: string | null;
};

/**
 * The state is derived, never stored. A question without an answer keeps the ticket 執行中, except a new ticket's
 * first question while no worker is assigned and no step is written (規劃中). With every question answered it is
 * 已解 when the user marked it so (`solvedAt`), else 待審視.
 */
export function ticketState(ticket: StateInput): State {
  const open = ticket.answer === null || ticket.questions.some(question => question.answer === null);
  if (open) {
    const fresh = !ticket.questions.length && ticket.assigned === null && !ticket.steps.length;
    return fresh ? "規劃中" : "執行中";
  }
  return ticket.solvedAt ? "已解" : "待審視";
}
