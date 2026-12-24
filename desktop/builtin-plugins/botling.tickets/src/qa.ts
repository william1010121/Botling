// 「你的問題」: one ticket is one report. Its questions sit above the report (Q1 is the ticket's own text), each with a
// one-line answer and chips citing report sections (a chip jumps the report to its section; one whose section changed
// after the answer says 「已更新」). The open question walks 已送出 → 主 bot 收到 → 研究中 → 已答 with its steps.
// Sub-tickets follow the question they were opened from. Design: .bot/artifacts/ticket-topic/mock/index.html.
import type { Answer, Origin, Question, Section, Ticket } from "../../../plugin-sdk/tickets/store";
import { type State, sectionLabel, shownTitle } from "../../../plugin-sdk/tickets/model";
import { type LiveSlot, drawProgress } from "./progress";
import { type ReportMarks, sectionHeading } from "./report-frame";
import type { PageInfo } from "../../../plugin-sdk/tickets/page";
import { button, chatLabel, divider, el, heading, icon, stamp, stateLabel, svgIcon } from "./dom";

export const STAGE_NAMES = ["已送出", "主 bot 收到", "研究中", "已答"] as const;
/** Rows shown before the oldest folded answered questions go behind 「更早的 N 題」. */
const VISIBLE_ROWS = 4;
/** An answer longer than this offers 「全文」 (the row shows two lines). */
const LONG_ANSWER = 60;

type Row = Ticket & { state: State; queued?: boolean; page?: PageInfo };
/** One question of a ticket as the page shows it: Q1 is the ticket itself. */
export type Asked = { n: number; text: string; at: string; delivery: Ticket["delivery"]; requestId: string; answer: Answer | null };

export function questionsOf(ticket: Ticket): Asked[] {
  return [
    { n: 1, text: ticket.text, at: ticket.createdAt, delivery: ticket.delivery, requestId: ticket.requestId, answer: ticket.answer },
    ...ticket.questions.map((question: Question, i) => ({ ...question, n: i + 2 })),
  ];
}

/** The questions asked: a ticket made from chat (`made`) was never asked its own text. */
export function askedQuestions(ticket: Ticket, made = false): Asked[] {
  return questionsOf(ticket).filter(question => !(made && question.n === 1 && !question.answer?.cites.length));
}

/** The steps written for question `n` (a step without a number, from before questions were numbered, counts for Q1). */
export const stepsOf = (ticket: Ticket, n: number) => ticket.steps.filter(step => (step.q ?? 1) === n);

/** Where an open question is: 0 已送出 (not yet received), 1 主 bot 收到, 2 研究中 (a step was written for it). */
export function stageOf(ticket: Ticket, question: Asked) {
  if (question.delivery !== "sent" && question.delivery !== "uncertain") return 0;
  return stepsOf(ticket, question.n).length ? 2 : 1;
}

export function questionDelivery(question: Pick<Asked, "delivery" | "n">) {
  switch (question.delivery) {
    case "sending": return "等待主 bot 接收";
    case "uncertain": return "傳送結果未確認，請查閱主 bot 的會話";
    case "pending":
    case "failed": return question.n === 1 ? "主 bot 尚未收到工單" : "主 bot 尚未收到這一題";
    case "sent": return "";
  }
}

/** The tags the report frame draws after each section's heading: the question that last changed it. */
export function reportMarks(ticket: Ticket): ReportMarks {
  const latest = Math.max(0, ...ticket.sections.flatMap(section => section.log.map(entry => entry.q ?? 0)));
  const many = ticket.questions.length > 0;
  return ticket.sections.flatMap(section => {
    const last = section.log.at(-1)!;
    if (section.hash === null || last.q === null) return [];
    return [{ id: section.id, text: `Q${last.q} ${last.rev === 1 ? "新增" : "更新"}`, latest: many && last.q === latest }];
  });
}

/** Each section id's title in a report: the same first direct-child heading the frame tags (report-frame.ts). */
export function sectionTitles(html: string | null | undefined) {
  const titles = new Map<string, string>();
  if (!html) return titles;
  const doc = new DOMParser().parseFromString(html, "text/html");
  // A typeset formula's text is its glyphs and its MathML twice over; a title says its TeX.
  for (const math of doc.querySelectorAll(".katex")) math.replaceWith(math.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? "");
  for (const section of doc.querySelectorAll("[id]")) {
    const title = sectionHeading(section)?.textContent?.replace(/\s+/g, " ").trim();
    if (title && !titles.has(section.id)) titles.set(section.id, title);
  }
  return titles;
}

// One parse per report text; the key is the text itself, so a report of another ticket never lends its titles.
let titled: { source: string | null | undefined; map: Map<string, string> } = { source: null, map: new Map() };
function titlesOf(source: string | null | undefined) {
  if (titled.source !== source) titled = { source, map: sectionTitles(source) };
  return titled.map;
}

/**
 * Whether a cited section changed (or left the report) after the answer cited it, and which questions changed it. A
 * section the ticket does not know is gone from the report once the ticket tracks sections (`tracked`); before that
 * (an answer converted from the format before) nothing is known about it.
 */
export function citeState(section: Section | undefined, rev: number, tracked = false) {
  if (!section) return { stale: tracked, removed: tracked, by: [] as number[] };
  const by = [...new Set(section.log.filter(entry => entry.rev > rev && entry.q !== null).map(entry => entry.q!))];
  return { stale: section.rev > rev || section.hash === null, removed: section.hash === null, by };
}

/** What the block needs from the panel, read at draw time. */
export type QaHost = Readonly<{
  /** Where the rows go. The ask box is the panel's and sits after it, never redrawn here (it may hold the focus). */
  box: HTMLElement;
  /** This ticket's loaded report text, or null / undefined: chip titles fall back to it for untracked sections. */
  report: string | null | undefined;
  /** Rows the user folded or unfolded against the default, and answers shown in full, by `T-xx:n` (this mount only). */
  toggled: Set<string>;
  full: Set<string>;
  /** Whether 「更早的 N 題」 is open, by ticket id. */
  older: Set<string>;
  /** Whether a question's progress is open (running or answered), and the user's click (memory.ts `progressMemory`). */
  progress: Readonly<{ open(id: string, n: number, done: boolean): boolean; toggle(id: string, n: number, done: boolean): void }>;
  /** Steps seen per `T-xx:n` at the last draw (this mount): a new one makes the progress dot pulse once. */
  seen: Map<string, number>;
  /** The live sources of question `n` of ticket `id` (a slot each, in order), with the points kept from each; none: hidden. */
  live(id: string, n: number): readonly LiveSlot[];
  /** The worker's own live card for question `n` (live-card.ts `LiveCards.slot`), drawn in place of the live area, or null. */
  card(id: string, n: number): HTMLElement | null;
  redraw(): void;
  open(id: string): void;
  jump(section: string): void;
  fork(origin: Origin): void;
  retry(id: string, requestId?: string): void;
  /** Made from chat; what to show when nothing was ever asked here. */
  made: boolean;
  none: HTMLElement | null;
}>;

/** An answer's line. One without a line (converted from before) is in the report, or, with no report, has no words. */
const answerWords = (ticket: Ticket, answer: Answer) => answer.text ?? (ticket.reportPath ? "答案在報告裡" : "沒有一行答案");

function chip(host: QaHost, ticket: Ticket, question: Asked, cite: { section: string; rev: number }, folded: boolean) {
  const section = ticket.sections.find(row => row.id === cite.section);
  const title = section?.title || titlesOf(host.report).get(cite.section) || cite.section;
  const { stale, removed, by } = citeState(section, cite.rev, ticket.sections.length > 0);
  const node = button("", () => host.jump(cite.section), "chip");
  node.dataset.section = cite.section;
  const first = section?.log[0];
  const added = !!first && first.q === question.n && first.rev === 1;
  const changed = !added && !!section?.log.some(entry => entry.q === question.n && entry.rev > 1);
  if (!folded && (added || changed)) node.append(svgIcon(added ? "plus" : "pencil", 11));
  node.append(el("span", "sec", sectionLabel(cite.section)));
  if (!folded) node.append(el("span", "clip", title));
  if (stale) node.append(el("span", "stale", removed ? "已移除" : "已更新"));
  node.title = sectionLabel(cite.section) + " " + title + (removed ? " · 這段已從報告移除"
    : stale ? " · 已更新：Q" + question.n + " 答完之後" + (by.length ? "，Q" + by.join("、Q") + " 又改過這段" : "這段又改過") + "；報告不留舊版"
    : " · 跳到報告的這一段");
  node.setAttribute("aria-label", node.title);
  return node;
}

function flow(host: QaHost, ticket: Row, question: Asked) {
  const at = stageOf(ticket, question), line = el("div", "flowline");
  line.setAttribute("aria-label", "這一題的進度：" + STAGE_NAMES[at]);
  STAGE_NAMES.forEach((name, index) => {
    if (index) line.append(el("i", "ln"));
    line.append(el("span", index < at ? "dot done" : index === at ? "dot now" : "dot"), el("span", index === at ? "on" : "", name));
  });
  const problem = questionDelivery(question);
  if (problem) {
    line.append(el("span", "reply-note", " · " + problem));
    if (question.delivery === "failed" || question.delivery === "pending") {
      line.append(icon("refresh", "重新傳送", () => host.retry(ticket.id, question.n === 1 ? undefined : question.requestId)));
    }
  }
  const progress = el("div", "prog");
  progress.append(line);
  const steps = stepsOf(ticket, question.n);
  if (at > 0 && (steps.length || ticket.assigned || ticket.queued)) progress.append(stepsBlock(host, ticket, question));
  return progress;
}

/** A question's steps, folded to one line or open (progress.ts); an answered question's lose the worker and live slot. */
function stepsBlock(host: QaHost, ticket: Row, question: Asked) {
  const steps = stepsOf(ticket, question.n), key = ticket.id + ":" + question.n;
  const done = !!question.answer, seen = host.seen.get(key);
  host.seen.set(key, steps.length);
  return drawProgress({
    key, n: question.n, steps, answeredAt: question.answer?.at ?? null,
    open: host.progress.open(ticket.id, question.n, done),
    toggle: () => { host.progress.toggle(ticket.id, question.n, done); host.redraw(); },
    pulse: seen !== undefined && steps.length > seen,
    waiting: ticket.queued ? "已分派，等待 worker 空出名額" : ticket.assigned ? "已指派，等待首次回報" : "等待主 bot 分派",
    worker: done ? null : ticket.assigned?.worker ?? null, taskId: done ? null : ticket.assigned?.taskId ?? null,
    queued: !done && !!ticket.queued, live: null, sources: done ? [] : host.live(ticket.id, question.n),
    custom: done ? null : host.card(ticket.id, question.n),
  });
}

function forkButton(host: QaHost, n: number) {
  const node = icon("fork", "從 Q" + n + " 開子工單", () => host.fork({ q: n }));
  node.classList.add("fork");
  return node;
}

function subRow(host: QaHost, child: Row, parent: Ticket) {
  const node = button("", () => host.open(child.id), "subq");
  node.title = "打開子工單 " + child.id + "\n" + child.text;
  const mark = el("span", "qn");
  mark.append(svgIcon("fork", 13));
  const line = el("span", "qline");
  line.append(el("span", "id", child.id), el("span", "qt clip", shownTitle(child)));
  const answered = questionsOf(child).filter(question => question.answer).at(-1)?.answer;
  const last = child.steps.at(-1);
  if (answered) line.append(el("span", "qa-ans clip", answerWords(child, answered)));
  else line.append(el("span", "clip muted grow", last ? "研究中 · 步驟 " + last.step + " " + last.note
    : child.page?.made ? child.page.conclusion ?? "" : questionDelivery({ ...child, n: 1 }) || "等待主 bot"));
  const origin = child.origin;
  if (origin && "section" in origin) {
    const from = el("span", "from", "從 " + sectionLabel(origin.section));
    from.title = "從 " + parent.id + " 報告 " + sectionLabel(origin.section) + " 分出來";
    line.append(from);
  }
  line.append(child.page ? chatLabel(child.page.state, child.queued) : stateLabel(child.state, child.queued), svgIcon("chevronRight", 13));
  node.append(mark, line);
  return node;
}

/**
 * Draws the questions of `ticket` and its sub-tickets (`children`). Open questions and the latest answered
 * one are unfolded; a click folds or unfolds any answered one. Past VISIBLE_ROWS rows, the oldest folded ones go behind
 * 「更早的 N 題」.
 */
export function drawQa(host: QaHost, ticket: Row, children: Row[], parent: Ticket | undefined) {
  const { box, toggled, full } = host;
  const questions = askedQuestions(ticket, host.made);
  const latest = questions.filter(question => question.answer).at(-1);
  const key = (question: Asked) => ticket.id + ":" + question.n;
  const unfolded = (question: Asked) => !question.answer || (question === latest) !== toggled.has(key(question));
  const flip = (question: Asked) => { if (!toggled.delete(key(question))) toggled.add(key(question)); host.redraw(); };

  const rows = questions.map(question => {
    const number = el("span", "qn", "Q" + question.n);
    const line = el("div", "qline");
    if (!question.answer) {
      const row = el("div", "q open-q");
      const text = el("span", "qt clip", question.text);
      text.title = question.text;
      line.append(text, el("span", "gap"), stamp(question.at), forkButton(host, question.n));
      row.append(number, line, flow(host, ticket, question));
      return row;
    }
    const answer = question.answer;
    const cites = el("span", "cites");
    if (!unfolded(question)) {
      const row = el("div", "q fold");
      row.title = "展開 Q" + question.n;
      row.onclick = event => { if (!(event.target as Element).closest("button")) flip(question); };
      cites.append(...answer.cites.map(cite => chip(host, ticket, question, cite, true)));
      line.append(el("span", "qt clip", question.text), el("span", "qa-ans clip", answerWords(ticket, answer)), cites,
        forkButton(host, question.n), icon("chevronRight", "展開 Q" + question.n, () => flip(question)));
      row.append(number, line);
      return row;
    }
    const row = el("div", question === latest ? "q latest" : "q");
    const answeredAt = stamp(question.at);
    answeredAt.title = "問於 " + answeredAt.title + " · 答於 " + new Date(answer.at).toLocaleString();
    line.append(el("span", "qt", question.text), el("span", "gap"), answeredAt, forkButton(host, question.n),
      icon("chevronDown", "收合 Q" + question.n, () => flip(question)));
    const words = el("div", "ans"), ok = el("span", "ok");
    ok.title = "已答";
    ok.append(svgIcon("check", 13));
    const shown = full.has(key(question));
    const text = el("span", shown ? "words full" : "words", answerWords(ticket, answer));
    if (answer.text === null) text.classList.add("muted");
    words.append(ok, text);
    if ((answer.text?.length ?? 0) > LONG_ANSWER && !shown) {
      words.append(button("全文", () => { full.add(key(question)); host.redraw(); }, "more-ans"));
    }
    row.append(number, line, words);
    if (answer.cites.length) {
      cites.className = "cites wide";
      cites.append(...answer.cites.map(cite => chip(host, ticket, question, cite, false)));
      row.append(cites);
    }
    if (stepsOf(ticket, question.n).length) {
      const progress = el("div", "prog");
      progress.append(stepsBlock(host, ticket, question));
      row.append(progress);
    }
    return row;
  });

  // Sub-tickets follow the question they were opened from; the rest (from a report section, or older ones) come last.
  const after = new Map<number, HTMLElement[]>();
  const tail: HTMLElement[] = [];
  for (const child of children) {
    const origin = child.origin;
    const row = subRow(host, child, ticket);
    if (origin && "q" in origin && questions.some(question => question.n === origin.q)) after.set(origin.q, [...after.get(origin.q) ?? [], row]);
    else tail.push(row);
  }

  let hidden = 0;
  const showOlder = host.older.has(ticket.id);
  if (!showOlder && rows.length > VISIBLE_ROWS) {
    for (const question of questions) {
      if (rows.length - hidden <= VISIBLE_ROWS || unfolded(question)) break;
      hidden++;
    }
  }
  const head = el("div", "qa-head"), title = el("b");
  title.append(svgIcon("bubble", 13), "你的問題");
  if (!questions.length) title.replaceChildren(svgIcon("bubble", 13), "聊天裡做的");
  head.append(title, el("span", "", (questions.length ? questions.length + " 題" : "沒有另外提問") + (children.length ? " · " + children.length + " 張子工單" : "")), el("span", "gap"));
  if (parent && ticket.parentId) {
    const origin = ticket.origin;
    const where = origin && "q" in origin ? "Q" + origin.q : origin && "section" in origin ? sectionLabel(origin.section) : "";
    const words = origin && "q" in origin ? questionsOf(parent)[origin.q - 1]?.text
      : origin && "section" in origin ? parent.sections.find(section => section.id === origin.section)?.title : "";
    const back = button("", () => host.open(parent.id), "origin");
    back.append(svgIcon("fork", 13), "從 ", el("b", "", parent.id + (where ? " " + where : "")));
    if (words) back.append(el("span", "clip", "「" + words + "」"));
    back.append(where ? "分出來" : "的子工單");
    back.title = "回到母工單 " + parent.id;
    head.append(back);
  }
  if (rows.length > VISIBLE_ROWS && (hidden || showOlder)) {
    const toggle = button("", () => { if (!host.older.delete(ticket.id)) host.older.add(ticket.id); host.redraw(); }, "older");
    toggle.append(svgIcon(showOlder ? "chevronDown" : "chevronRight", 12), showOlder ? "收起舊題" : "更早的 " + hidden + " 題");
    if (!showOlder) toggle.append(el("span", "muted", "Q1–Q" + hidden));
    if (showOlder) head.append(toggle);
    else box.replaceChildren(head, toggle);
  }
  if (!box.contains(head)) box.replaceChildren(head);
  if (!questions.length && host.none) box.append(host.none);
  questions.forEach((question, index) => {
    if (index >= hidden) box.append(rows[index]!);
    // A hidden question's sub-tickets stay in view.
    box.append(...after.get(question.n) ?? []);
  });
  box.append(...tail);
}

/** The status menu: the state is derived; the user marks 已解 or opens the ticket again. */
export function stateItems(ticket: Row, solve: () => void, reopen: () => void, made = false) {
  const rules: [State, string][] = [
    ["規劃中", "新工單的第一題已送出，主 bot 還沒派 worker"], ["執行中", "還有題目在研究"],
    ["待審視", "每一題都答了"], ["已解", "你標記的；再問一題會自動重開"],
  ];
  const items: HTMLElement[] = [heading("狀態 · 自動判斷")];
  for (const [state, text] of rules) {
    const rule = el("div", state === ticket.state ? "rule now" : "rule");
    rule.append(stateLabel(state), el("span", "", text));
    items.push(rule);
  }
  items.push(divider());
  const open = askedQuestions(ticket, made).find(question => !question.answer);
  if (ticket.state === "已解") {
    const action = button("重新開啟（回到待審視）", reopen, "primary");
    action.prepend(svgIcon("uturn"));
    items.push(action);
  } else {
    const action = button("標為已解", solve, "primary");
    action.prepend(svgIcon("checkCircle"));
    // Made from chat and still going there: no question to name, and the store refuses it until chat answers.
    const going = !open && made && !ticket.answer;
    action.disabled = !!open || going;
    items.push(action);
    if (open) items.push(el("p", "caption", "Q" + open.n + " 還在研究，答完才能標為已解。"));
    else if (going) items.push(el("p", "caption", "聊天裡這張還在進行中，有結論後才能標為已解。"));
  }
  return items;
}

/** The report's sections, each a jump and a ⑂ that opens a sub-ticket from it. */
export function sectionItems(ticket: Ticket, jump: (id: string) => void, fork: (origin: Origin) => void) {
  const live = ticket.sections.filter(section => section.hash !== null);
  return [heading("報告段落 · " + ticket.id), ...live.map(section => {
    const row = el("div", "secrow"), last = section.log.at(-1)!;
    const go = button("", () => jump(section.id));
    go.append(el("span", "sec", sectionLabel(section.id)), el("span", "clip", section.title), el("span", "gap"));
    if (last.q !== null) go.append(el("span", "kind", "Q" + last.q + " " + (last.rev === 1 ? "新增" : "更新")));
    go.title = "跳到 " + sectionLabel(section.id);
    const branch = icon("fork", "從 " + sectionLabel(section.id) + " 開子工單", () => fork({ section: section.id }));
    row.append(go, branch);
    return row;
  })];
}
