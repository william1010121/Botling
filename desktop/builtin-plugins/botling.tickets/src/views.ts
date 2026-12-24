// The ticket list, question tree, open-work board and the progress and worker menus.
import type { TicketWorkerCapacity } from "../../../plugin-sdk/research-tickets";
import type { Ticket } from "../../../plugin-sdk/tickets/store";
import { STATES, shownTitle, type State } from "../../../plugin-sdk/tickets/model";
import type { PageInfo } from "../../../plugin-sdk/tickets/page";
import { STATE_GROUPS, ticketTree } from "../../../plugin-sdk/tickets/groups";
import { CHAT_STATE_NAMES, button, chatLabel, divider, el, heading, ident, stateLabel, svgIcon, updated } from "./dom";
import { reportIcon } from "./page";
import { askedQuestions, questionDelivery, questionsOf, stepsOf } from "./qa";
import { shortNote } from "./progress";

/** A ticket as the page holds it: its state is derived (model.ts `ticketState`), `queued` comes from the worker queue. */
export type TicketRow = Ticket & { state: State; queued?: boolean; page?: PageInfo; focus?: boolean };
export type Open = (id: string) => void;

export const titleOf = (ticket: TicketRow) => ticket.page?.title ?? shownTitle(ticket);
/** The chat pane's group; a ticket the list has not read yet (just made) by the same rule for one without chat. */
export const groupOf = (ticket: TicketRow) => ticket.page?.state
  ?? (questionsOf(ticket).some(question => !question.answer) ? "open" : ticket.solvedAt ? "done" : "waiting");

/** `list` groups by state itself, so its rows show the conclusion instead of the state. */
export function ticketRow(ticket: TicketRow, open: Open, kind: "list" | "tree" | "lane" = "tree") {
  const node = button("", () => open(ticket.id), "ticket ticket-row");
  const line = el("span", "subline");
  line.append(ident(ticket));
  if (kind === "tree" || (kind === "lane" && ticket.queued)) line.append(chatLabel(groupOf(ticket), ticket.queued));
  else if (ticket.queued) line.append(chatLabel(groupOf(ticket), true));
  const waiting = askedQuestions(ticket, ticket.page?.made).some(question => !question.answer);
  const note = kind === "list" && !waiting ? ticket.page?.conclusion ?? rowNote(ticket) : rowNote(ticket);
  if (note) line.append(el("span", "clip progress-note", note));
  else if (kind === "lane") line.append(el("span", "clip", ticket.topic));
  node.title = ticket.text + (note ? "\n" + note : "");
  const top = el("span", "title-line");
  top.append(el("span", "title clip", titleOf(ticket)));
  if (ticket.reportPath) top.append(reportIcon(!!ticket.page?.outdated));
  node.append(top, line);
  return node;
}

/** The chat pane's list: 進行中, 等你, 有結論, each child under its parent when both are in the group. */
export function stateList(rows: TicketRow[], selected: string | null, open: Open, folds: Set<string>, topic: string | null, redraw: () => void) {
  const group = document.createDocumentFragment();
  for (const state of STATE_GROUPS) {
    const here = rows.filter(row => groupOf(row) === state && (!topic || row.topic === topic));
    if (!here.length) continue;
    const key = "state:" + state, folded = folds.has(key);
    const title = button("", () => { if (!folds.delete(key)) folds.add(key); redraw(); }, "group");
    title.title = (folded ? "展開" : "收合") + CHAT_STATE_NAMES[state];
    title.setAttribute("aria-expanded", String(!folded));
    title.append(svgIcon(folded ? "chevronRight" : "chevronDown", 13), el("span", "clip", CHAT_STATE_NAMES[state]), el("span", "count", String(here.length)));
    group.append(title);
    if (folded) continue;
    for (const { item, depth } of ticketTree(here.map(row => ({ id: row.id, parent: row.parentId, row })))) {
      const node = el("div", "node");
      node.style.marginLeft = depth * 14 + "px";
      const line = ticketRow(item.row, open, "list");
      line.setAttribute("aria-current", String(selected === item.id));
      node.append(line);
      group.append(node);
    }
  }
  return group;
}

export function topicCounts(rows: Ticket[]) {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.topic, (counts.get(row.topic) ?? 0) + 1);
  return counts;
}

export function tree(
  rows: TicketRow[], all: TicketRow[], selected: string | null, open: Open,
  folds: Set<string>, topic: string | null, redraw: () => void,
) {
  const group = document.createDocumentFragment();
  const children = new Map<string, TicketRow[]>();
  const index = new Map(all.map(ticket => [ticket.id, ticket]));
  const visible = new Set(rows.map(ticket => ticket.id));
  for (const ticket of rows) {
    let parent = ticket.parentId;
    while (parent && !visible.has(parent)) parent = index.get(parent)?.parentId ?? null;
    // Keep topic and ticket keys distinct even for a topic called "T-01".
    const key = parent && index.get(parent)?.topic === ticket.topic ? parent : "topic:" + ticket.topic;
    if (!children.has(key)) children.set(key, []);
    children.get(key)!.push(ticket);
  }

  function toggle(key: string, name: string, cssClass: string) {
    const folded = folds.has(key);
    const node = button("", () => {
      if (!folds.delete(key)) folds.add(key);
      redraw();
    }, cssClass);
    node.append(svgIcon(folded ? "chevronRight" : "chevronDown", 13));
    node.title = (folded ? "展開" : "收合") + name;
    node.setAttribute("aria-label", node.title);
    node.setAttribute("aria-expanded", String(!folded));
    return node;
  }

  function branch(container: ParentNode, key: string, depth: number) {
    if (folds.has(key)) return;
    for (const ticket of children.get(key) ?? []) {
      const node = el("div", "node");
      const row = ticketRow(ticket, open);
      row.setAttribute("aria-current", String(selected === ticket.id));
      node.append(row);
      container.append(node);
      if (!children.has(ticket.id)) continue;
      node.prepend(toggle(ticket.id, ticket.id + " 的接續工單", "toggle"));
      const nested = el("div", depth < 4 ? "children" : "");
      branch(nested, ticket.id, depth + 1);
      container.append(nested);
    }
  }

  for (const [name, count] of topicCounts(rows)) {
    if (topic && name !== topic) continue;
    const key = "topic:" + name;
    const title = toggle(key, name, "group");
    title.append(el("span", "clip", name), el("span", "count", String(count)));
    group.append(title);
    branch(group, key, 0);
  }
  return group;
}

export function board(tickets: TicketRow[], open: Open, showSolved: boolean) {
  const group = document.createDocumentFragment();
  for (const state of [STATES[1], STATES[0], STATES[2], ...(showSolved ? [STATES[3]] : [])]) {
    const section = el("section", state === "已解" ? "lane solved" : "lane");
    const rows = tickets.filter(ticket => ticket.state === state);
    const title = heading("");
    title.append(stateLabel(state, false, true), el("span", "amount", String(rows.length)));
    section.append(title);
    for (const row of rows) section.append(ticketRow(row, open, "lane"));
    if (!rows.length) section.append(el("p", "", "目前沒有工單"));
    group.append(section);
  }
  return group;
}

/** The list row's one line: where the open question is, or how many were answered. */
export function rowNote(ticket: TicketRow) {
  const questions = askedQuestions(ticket, ticket.page?.made), open = questions.find(question => !question.answer);
  if (!open) return questions.length ? questions.length + " 題 · 都答了" : ticket.page?.conclusion ?? "";
  const problem = open.delivery === "uncertain" ? "傳送結果未確認" : open.delivery === "sent" || open.delivery === "sending" ? "" : "尚未送達";
  const last = stepsOf(ticket, open.n).at(-1);
  return "Q" + open.n + " " + (problem || (last ? "研究中 · " + last.step + " " + last.note
    : ticket.queued ? "排隊中" : open.delivery === "sending" ? "傳送中" : ticket.assigned ? "已指派" : "等待主 bot"));
}

/** What the open question (or the ticket) is waiting for, when no step says it. */
export function progressText(ticket: TicketRow, n?: number) {
  const questions = questionsOf(ticket);
  const open = n === undefined ? questions.find(question => !question.answer) : questions[n - 1];
  if (open && !open.answer) {
    const steps = stepsOf(ticket, open.n);
    return questionDelivery(open) || steps.at(-1)?.note || (ticket.queued ? "已分派，等待 worker 空出名額"
      : ticket.assigned ? "已指派，等待首次回報" : "等待主 bot 分派");
  }
  return ticket.state === "已解" ? "工單已解決" : open ? "Q" + open.n + " 已答" : "每一題都答了";
}

/** The steps menu: one question's steps (`n`), or every step of the ticket (the report's 工作紀錄). */
export function historyItems(ticket: TicketRow, n?: number) {
  const state = el("div", "step");
  state.append(stateLabel(ticket.state), updated(ticket, "更新於 "));
  const items: HTMLElement[] = [heading((n === undefined ? "工作紀錄 · " : "Q" + n + " 進度 · ") + ticket.id), state];
  if (ticket.assigned) items.push(el("div", "step", "主 bot 指派 " + ticket.assigned.worker + (ticket.queued ? " · 排隊中" : "")));
  items.push(divider());
  const steps = n === undefined ? ticket.steps : stepsOf(ticket, n);
  if (!steps.length) items.push(el("p", "caption", progressText(ticket, n)));
  const many = n === undefined && ticket.questions.length > 0;
  // One short line a step; the whole note is its tooltip.
  for (const step of steps) {
    const item = el("div", "step short");
    item.append(el("span", "id", (many ? "Q" + (step.q ?? 1) + " " : "") + step.step), el("span", "", shortNote(step.note)));
    item.title = step.note;
    items.push(item);
  }
  if (ticket.assigned) {
    const task = el("details");
    task.append(el("summary", "", "任務識別碼"), el("div", "task", ticket.assigned.taskId));
    items.push(divider(), task);
  }
  return items;
}

export function capacityItems(capacity: TicketWorkerCapacity, tickets: TicketRow[], open: Open) {
  const { running, limit, queuedTaskIds } = capacity;
  const active = heading("Worker 執行中 " + running + " / " + (limit ?? "∞"));
  active.prepend(svgIcon("workers"));
  const queue = heading("排隊中 " + queuedTaskIds.length);
  queue.prepend(svgIcon("queue"));
  return [
    active, el("p", "caption", "狀態為執行中的工單"),
    ...tickets.filter(row => row.state === "執行中" && !row.queued).map(row => ticketRow(row, open)),
    divider(), queue, ...tickets.filter(row => row.queued).map(row => ticketRow(row, open)),
    el("p", "caption", "僅列出能對應到的研究工單。"),
  ];
}
