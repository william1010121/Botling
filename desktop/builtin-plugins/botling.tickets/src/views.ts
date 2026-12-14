// The ticket list, question tree, open-work board and the progress, follow-up and worker menus.
import type { TicketWorkerCapacity } from "../../../plugin-sdk/research-tickets";
import type { Ticket } from "./store";
import { STATES } from "./model";
import { button, divider, el, heading, ident, stateLabel, svgIcon, updated } from "./dom";
import { waitingReply } from "./reply";

export type TicketRow = Ticket & { queued?: boolean };
export type Open = (id: string) => void;

export function ticketRow(ticket: TicketRow, open: Open, lane = false) {
  const node = button("", () => open(ticket.id), "ticket ticket-row");
  const line = el("span", "subline");
  line.append(ident(ticket));
  if (!lane || ticket.queued) line.append(stateLabel(ticket.state, ticket.queued));
  const progress = ticket.steps.at(-1);
  const note = progress ? progress.step + " " + progress.note
    : ticket.delivery === "failed" ? "尚未送達" : ticket.delivery === "uncertain" ? "傳送結果未確認" : "";
  if (note) line.append(el("span", "clip progress-note", note));
  else if (lane) line.append(el("span", "clip", ticket.topic));
  node.title = ticket.text + (note ? "\n" + note : "");
  node.append(el("span", "title clip", ticket.text), line);
  return node;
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
    for (const row of rows) section.append(ticketRow(row, open, true));
    if (!rows.length) section.append(el("p", "", "目前沒有工單"));
    group.append(section);
  }
  return group;
}

export function delivery(ticket: Ticket) {
  switch (ticket.delivery) {
    case "sending": return "等待主 bot 接收";
    case "uncertain": return "傳送結果未確認，請查閱主 bot 的會話";
    case "pending":
    case "failed": return "主 bot 尚未收到工單";
    case "sent": return "";
  }
}

export function progressText(ticket: TicketRow) {
  return delivery(ticket) || (waitingReply(ticket) ? "等待主 bot 處理你的回覆" : "") || ticket.steps.at(-1)?.note || (ticket.queued ? "已分派，等待 worker 空出名額"
    : ticket.judgement ? (ticket.state === "已解" ? "已套用審視回覆" : "等待主 bot 處理審視回覆")
    : ticket.state === "已解" ? "工單已解決" : ticket.assigned ? "已指派，等待首次回報" : "等待主 bot 分派");
}

export function historyItems(ticket: TicketRow) {
  const state = el("div", "step");
  state.append(stateLabel(ticket.state), updated(ticket, "更新於 "));
  const items: HTMLElement[] = [heading("進度 · " + ticket.id), state];
  if (ticket.assigned) items.push(el("div", "step", "主 bot 指派 " + ticket.assigned.worker + (ticket.queued ? " · 排隊中" : "")));
  items.push(divider());
  if (!ticket.steps.length || delivery(ticket)) items.push(el("p", "caption", progressText(ticket)));
  for (const step of ticket.steps) {
    const item = el("div", "step");
    item.append(el("span", "id", step.step), el("span", "", step.note));
    items.push(item);
  }
  if (ticket.assigned) {
    const task = el("details");
    task.append(el("summary", "", "任務識別碼"), el("div", "task", ticket.assigned.taskId));
    items.push(divider(), task);
  }
  return items;
}

export function followUps(parent: Ticket, children: TicketRow[], open: Open) {
  return [heading("接續 " + parent.id), ...children.map(child => {
    const line = el("span", "line");
    line.append(ident(child), child.judgement ? "你 · 審視回覆" : "你 · 子工單", stateLabel(child.state, child.queued), updated(child));
    const row = button("", () => open(child.id), "child");
    row.append(line, el("span", "words", child.text));
    return row;
  })];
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
