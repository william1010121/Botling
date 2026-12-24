// The ticket page apart from its questions and report: conclusion first, what is still unresolved, how the ticket got
// there (its own work, the merged tickets, conclusions filed since) and choosing what goes into a full report.
import type { PageInfo, PagePart } from "../../../plugin-sdk/tickets/page";
import { shownTitle } from "../../../plugin-sdk/tickets/model";
import type { Ticket } from "../../../plugin-sdk/tickets/store";
import { button, el, gap, icon, stamp, svgIcon } from "./dom";
import { askedQuestions, stepsOf, questionsOf } from "./qa";
import { shortNote } from "./progress";

export type ReplyRef = { bot: string; reply: string };
/** A report other than the attached one: `from` as the host's `report` takes it ("" is the attached one). */
export type Viewing = { from: string; label: string };

/** A ticket merged into this one, or with conclusions filed since: it shows how it got here. */
export const hasPath = (page: PageInfo) => page.parts.length > 0 || page.filed.length > 0;

const ownName = (page: PageInfo) => page.own.title ?? "原本";

/** 「聊天裡的那一段」: the icon that goes to a reply in chat. */
export function chatJump(reply: ReplyRef, jump: (reply: ReplyRef) => void) {
  return icon("bubble", "跳到聊天那一段", () => jump(reply));
}

/** The conclusion first, then what is still unresolved. */
export function summary(ticket: Ticket, page: PageInfo, fill: (words: string) => void) {
  const nodes: HTMLElement[] = [el("p", page.conclusion ? "conclusion" : "conclusion none", page.conclusion ?? "還沒有結論")];
  const open = [...new Set([...page.open, ...askedQuestions(ticket, page.made).filter(question => !question.answer).map(question => question.text)])];
  if (open.length) {
    nodes.push(el("h2", "section-head", "還沒解決"));
    for (const words of open) {
      const row = button("", () => fill(words), "unsolved");
      row.append(el("span", "", words));
      row.title = "填進輸入框再問";
      nodes.push(row);
    }
  }
  return nodes;
}

export type RowParts = {
  key: string;
  name: string;
  text: string;
  /** null: no report of its own (the column stays empty). */
  report: (() => void) | null;
  expanded: boolean;
  toggle: () => void;
  fresh?: boolean;
};

/** One row of 怎麼走到這裡: its name, its conclusion, its report and the arrow to what was said and done then. */
export function pathRow(row: RowParts) {
  const node = el("div", row.fresh ? "path-row fresh" : "path-row");
  node.dataset.row = row.key;
  const name = el("b", "clip", row.name);
  name.title = row.name;
  const arrow = icon(row.expanded ? "chevronDown" : "chevronRight", (row.expanded ? "收合" : "展開") + "當時的問題、回答和步驟", row.toggle);
  arrow.setAttribute("aria-expanded", String(row.expanded));
  const report = row.report ? icon("doc", "開「" + row.name + "」原本的報告", row.report) : el("span", "icon-space");
  node.append(name, el("span", "path-text", row.text), report, arrow);
  return node;
}

export function ownRow(ticket: Ticket, page: PageInfo, expanded: boolean, toggle: () => void, report: (() => void) | null) {
  const first = askedQuestions(ticket, page.made)[0];
  return pathRow({ key: "own", name: ownName(page), text: page.own.conclusion ?? first?.text ?? shownTitle(ticket), report, expanded, toggle });
}

/** What a merged ticket asked, was answered and did, from its own ticket file. */
export function partDetail(part: PagePart, ticket: Ticket | null | undefined, jump: (reply: ReplyRef) => void) {
  const box = el("div", "path-detail");
  if (ticket === undefined) box.append(el("p", "muted", "正在載入…"));
  else {
    const made = !ticket || (ticket.questions.length === 0 && ticket.delivery === "sent" && !ticket.steps.length && !ticket.assigned);
    for (const question of ticket ? questionsOf(ticket) : []) {
      // A ticket made from chat was never asked its own text; its answer there is a copy of the conclusion above.
      if (made && question.n === 1 && !question.answer?.cites.length) continue;
      const row = el("div", "past");
      const asked = el("div", "past-q");
      asked.append(el("span", "id", "Q" + question.n), el("span", "", question.text), stamp(question.at));
      row.append(asked);
      if (question.answer?.text) row.append(el("div", "past-a", question.answer.text));
      for (const step of stepsOf(ticket!, question.n)) {
        const line = el("div", "past-step");
        line.append(el("span", "id", step.step), el("span", "", shortNote(step.note)), stamp(step.at));
        line.title = step.note;
        row.append(line);
      }
      box.append(row);
    }
    if (!box.childElementCount) box.append(el("p", "muted", "在聊天裡做的，沒有另外提問。"));
  }
  if (part.reply) {
    const line = el("div", "past-chat");
    line.append(chatJump(part.reply, jump), el("span", "muted", part.replies + " 則訊息"));
    box.append(line);
  }
  return box;
}

/** What the row of a conclusion filed since says: the conclusion, or when it is the one shown above, only the time. */
export function filedText(filed: PageInfo["filed"][number], shown: string | null) {
  if (filed.conclusion.trim() !== shown?.trim()) return filed.conclusion;
  return new Date(filed.at).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

/** `said`: what the report writer is told in place of `text`. */
export type Item = { key: string; name: string; text: string; said?: string };

/** What a full report can take in: each row of the path (and the tickets added), all ticked until unticked. */
export function reportItems(ticket: Ticket, page: PageInfo, others: readonly { id: string; title: string; conclusion: string | null }[]): Item[] {
  return [
    // The writer finds a row by its heading in data/chat.md, the reply's time there (core/bot/tickets.ts `export`).
    ...page.filed.map(filed => {
      const text = filedText(filed, page.conclusion);
      return { key: "filed:" + filed.reply, name: "之後收進來", text, said: filed.at.slice(0, 16) + (text === filed.conclusion ? " " + text : "") };
    }),
    { key: "own", name: ticket.id + " " + (page.own.title ?? "原本的工作"), text: page.own.conclusion ?? shownTitle(ticket) },
    ...page.parts.map((part, index) => ({ key: "part:" + index, name: part.id + " " + part.title, text: part.conclusion ?? "" })),
    ...others.map(other => ({ key: "ticket:" + other.id, name: other.id + " " + other.title, text: other.conclusion ?? "" })),
  ];
}

export function pickView(items: readonly Item[], unticked: ReadonlySet<string>, flip: (key: string) => void, add: HTMLElement,
  start: () => void, cancel: () => void) {
  const head = el("div", "section-line");
  head.append(el("h2", "section-head", "要寫進報告的"), gap(), icon("xmark", "取消", cancel));
  const rows = items.map(item => {
    const row = el("label", "pick-row"), box = el("input");
    box.type = "checkbox";
    box.checked = !unticked.has(item.key);
    box.onchange = () => flip(item.key);
    row.append(box, el("b", "", item.name), el("span", "clip", item.text));
    row.title = item.name + (item.text ? "\n" + item.text : "");
    return row;
  });
  const foot = el("div", "make-line");
  const go = button("開始寫", start, "go");
  go.disabled = items.every(item => unticked.has(item.key));
  foot.append(el("span", "muted", "舊報告會留著，數字以現在的結論為準。"), go);
  return [head, ...rows, add, foot];
}

/** Whether a full report asked for may still come: one whose request did not go can be asked for again. */
export const underWay = (writing: PageInfo["writing"]) => !!writing && writing.delivery !== "failed";

/** The line shown while a full report is being written: its steps since it was asked for. */
export function writingLine(ticket: Ticket, writing: NonNullable<PageInfo["writing"]>, dismiss: () => void) {
  const box = el("div", "writing");
  const head = el("div", "section-line");
  const failed = writing.delivery === "failed" || writing.delivery === "uncertain";
  if (!failed) head.append(el("span", "pg-ic now"));
  head.append(el("b", "", failed ? (writing.delivery === "failed" ? "要求沒有送到主 bot，可以再按一次「做完整報告」" : "不確定主 bot 有沒有收到，請看聊天") : "完整報告撰寫中"),
    stamp(writing.at), gap(), icon("xmark", "不再顯示進度（不會停掉正在寫的 worker）", dismiss));
  box.append(head);
  for (const step of ticket.steps.filter(step => step.at >= writing.at).slice(-4)) {
    const line = el("div", "past-step");
    line.append(el("span", "id", step.step), el("span", "", shortNote(step.note)), stamp(step.at));
    line.title = step.note;
    box.append(line);
  }
  return box;
}

export const reportIcon = (outdated: boolean) => {
  const node = el("span", outdated ? "doc-mark old" : "doc-mark");
  node.title = outdated ? "報告比結論舊" : "有報告";
  node.setAttribute("role", "img");
  node.setAttribute("aria-label", node.title);
  node.append(svgIcon("doc", 14));
  return node;
};
