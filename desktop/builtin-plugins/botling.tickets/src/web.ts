import type { TicketWorkerCapacity } from "../../../plugin-sdk/research-tickets";
import type { Review, Submission, Ticket } from "./store";
import { chromeIconPaths } from "../../../plugin-sdk/icons";
import { REVIEW_STAGES, STATES, TEXT_LIMIT, TYPES, VIEW } from "./model";
import { menus } from "./menu";
import { type Place, foldMemory, placeMemory } from "./memory";
import { reportFrame, type ReportMarks } from "./report-frame";
import css from "./style.css";
import tokens from "tickets-theme";

type Ccb = {
  context?: { botId?: string };
  panels: { register(id: string, mount: (root: HTMLElement) => () => void): void };
  host: { call(method: string, input: object): Promise<unknown> };
  /** The frame's per-device shell storage (panel-page.ts `ccb.storage`, shell/storage.ts), this plugin's namespace only. */
  storage?: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<unknown> };
};

/** How long the first draw waits for the stored fold and place, so an open tree or another ticket does not flash first. */
const RAIL_WAIT_MS = 100;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cssClass = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cssClass;
  node.textContent = text;
  return node;
}

function button(text: string, action: (() => void) | null, cssClass = "") {
  const node = el("button", cssClass, text);
  node.type = "button";
  node.onclick = action;
  return node;
}

const paths = {
  ...chromeIconPaths,
  grid: "M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM9.5 9.5h4v4h-4z",
  workflow: "M5 8a1.4 1.4 0 1 1-2.8 0A1.4 1.4 0 1 1 5 8zM13.8 3.7a1.4 1.4 0 1 1-2.8 0 1.4 1.4 0 1 1 2.8 0z" +
    "M13.8 12.3a1.4 1.4 0 1 1-2.8 0 1.4 1.4 0 1 1 2.8 0zM5 8h2c1.8 0 1.7-4.3 4-4.3M7 8c1.8 0 1.7 4.3 4 4.3",
  plus: "M8 3v10M3 8h10",
  uturn: "M6 4L3 7l3 3M3 7h6.5a3.5 3.5 0 0 1 0 7H8",
  sliders: "M3 5h4M10 5h3M3 11h2M8 11h5M7 3.5v3M5 9.5v3",
  check: "M4 8.4l2.6 2.6L12 5.4",
  xmark: "M4.5 4.5l7 7M11.5 4.5l-7 7",
  sidebarLeft: "M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zM6 3.5v9M3 6h1.4M3 8h1.4",
  doc: "M4.5 2h4.5l2.5 2.5V14h-7zM9 2v2.5h2.5",
  flask: "M6.5 2.5h3M7 2.5v4L3.4 12.4a1 1 0 0 0 .9 1.6h7.4a1 1 0 0 0 .9-1.6L9 6.5v-4M4.8 10h6.4",
  expand: "M3 6V3h3M10 3h3v3M13 10v3h-3M6 13H3v-3",
  collapse: "M6 3v3H3M13 6h-3V3M10 13v-3h3M3 10h3v3",
  bubble: "M3 3h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2v-2H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z",
  history: "M2.8 8a5.2 5.2 0 1 0 1.5-3.7M2.6 2.8v2.6h2.6M8 5.3V8l1.9 1.2",
  arrowRight: "M3 8h9.5M9 4.5L12.5 8 9 11.5",
};

function svgIcon(name: keyof typeof paths, size = 15) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}

function icon(name: keyof typeof paths, label: string, action: (() => void) | null = null) {
  const node = button("", action, "icon");
  node.append(svgIcon(name, 16));
  node.title = label;
  node.setAttribute("aria-label", label);
  return node;
}

type TicketRow = Ticket & { queued?: boolean };
type Open = (id: string) => void;
type Draft = { text: string; type: Ticket["type"]; judgement: boolean; request?: Submission };

const gap = () => el("span", "gap");
const separator = () => el("i", "sep");
const divider = () => el("div", "hr");
const heading = (text: string) => el("h2", "", text);
const ident = (ticket: Ticket) => el("span", "id", ticket.id);

function stamp(iso: string, prefix = "") {
  const time = el("time");
  const date = new Date(iso);
  if (Number.isFinite(date.getTime())) {
    time.dateTime = iso;
    time.title = date.toLocaleString();
    time.textContent = prefix + date.toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  }
  return time;
}

const updated = (ticket: Ticket, prefix = "") => stamp(ticket.updatedAt, prefix);

function stateLabel(state: Ticket["state"], queued = false, lane = false) {
  const node = el("span", queued ? "state queued" : "state");
  node.dataset.s = state;
  node.title = "工單狀態：" + state + (queued ? "，worker 排隊中" : "");
  if (queued) node.append(svgIcon("queue", 13), "排隊中");
  else node.textContent = lane && state === "待審視" ? "待我審視" : state;
  return node;
}

function ticketRow(ticket: TicketRow, open: Open, lane = false) {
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

function topicCounts(rows: Ticket[]) {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.topic, (counts.get(row.topic) ?? 0) + 1);
  return counts;
}

function tree(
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

function board(tickets: TicketRow[], open: Open, showSolved: boolean) {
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

function delivery(ticket: Ticket) {
  switch (ticket.delivery) {
    case "sending": return "等待主 bot 接收";
    case "uncertain": return "傳送結果未確認，請查閱主 bot 的會話";
    case "pending":
    case "failed": return "主 bot 尚未收到工單";
    case "sent": return "";
  }
}

const STAGE_NAMES = ["已送出", "主 bot 收到", "回答／套用中", "完成"] as const;

/** The user's latest reply while the coordinator has not started on it (no progress step written after it). */
function waitingReply(ticket: Ticket) {
  const review = ticket.reviews?.at(-1), last = ticket.steps.at(-1);
  return review && (review.stage === "sent" || review.stage === "received") && !(last && last.at > review.at) ? review : undefined;
}

function replyDelivery(review: Review) {
  if (review.stage !== "sent") return "";
  switch (review.delivery) {
    case "sending": return "等待主 bot 接收";
    case "uncertain": return "傳送結果未確認，請查閱主 bot 的會話";
    case "pending":
    case "failed": return "主 bot 尚未收到回覆";
    case "sent": return "";
  }
}

/** The report sections the latest answered reply added or changed; earlier answers keep theirs in 審視紀錄. */
function reportMarks(ticket: Ticket): ReportMarks | undefined {
  const review = ticket.reviews?.at(-1);
  return review?.stage === "done" && (review.added.length || review.changed.length)
    ? { added: review.added, changed: review.changed } : undefined;
}

function sectionTitles(html: string | null | undefined) {
  const titles = new Map<string, string>();
  if (!html) return titles;
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const section of doc.querySelectorAll("[id]")) {
    const title = section.querySelector("h1, h2, h3, h4, summary")?.textContent?.replace(/\s+/g, " ").trim();
    if (title && !titles.has(section.id)) titles.set(section.id, title);
  }
  return titles;
}

function reviewItems(ticket: Ticket) {
  const reviews = ticket.reviews ?? [];
  return [heading("審視紀錄 · " + ticket.id), ...reviews.map((review, index) => {
    const item = el("div", "review-entry");
    const line = el("span", "line");
    line.append(el("span", "id", "#" + (index + 1)), el("span", "", STAGE_NAMES[REVIEW_STAGES.indexOf(review.stage)]), stamp(review.at));
    item.append(line, el("span", "words", review.text));
    if (review.answer) {
      const answer = el("span", "words answer");
      const label = el("b", "", "答 ");
      answer.append(label, review.answer);
      item.append(answer);
    }
    return item;
  }).reverse()];
}

function progressText(ticket: TicketRow) {
  return delivery(ticket) || (waitingReply(ticket) ? "等待主 bot 處理你的回覆" : "") || ticket.steps.at(-1)?.note || (ticket.queued ? "已分派，等待 worker 空出名額"
    : ticket.judgement ? (ticket.state === "已解" ? "已套用審視回覆" : "等待主 bot 處理審視回覆")
    : ticket.state === "已解" ? "工單已解決" : ticket.assigned ? "已指派，等待首次回報" : "等待主 bot 分派");
}

function historyItems(ticket: TicketRow) {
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

function followUps(parent: Ticket, children: TicketRow[], open: Open) {
  return [heading("接續 " + parent.id), ...children.map(child => {
    const line = el("span", "line");
    line.append(ident(child), child.judgement ? "你 · 審視回覆" : "你 · 子工單", stateLabel(child.state, child.queued), updated(child));
    const row = button("", () => open(child.id), "child");
    row.append(line, el("span", "words", child.text));
    return row;
  })];
}

function capacityItems(capacity: TicketWorkerCapacity, tickets: TicketRow[], open: Open) {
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

export function activate(ccb: Ccb) {
  ccb.panels.register(VIEW, root => {
    const botId = ccb.context?.botId ?? "";
    const call = (method: string, params: object = {}) => ccb.host.call(method, { botId, ...params });
    let capacity: TicketWorkerCapacity | null = null;
    let tickets: TicketRow[] = [], selected: string | null = null, topic: string | null = null;
    let narrow = innerWidth <= 840, focus = false, listing = true, collapsed = false, reading = false, showSolved = false;
    let loaded = false, busy = false, disposed = false, refreshing = false, refreshAgain = false;
    let reportTicket: string | null = null, reportSource: string | null | undefined, reportMarked = "";
    let titles = { source: null as string | null | undefined, map: new Map<string, string>() };
    // Answered replies the user folded to their first line, for this mount only.
    const foldedReplies = new Set<string>();
    const drafts = new Map<string | null, Draft>();
    const folds = new Set<string>();
    const current = () => tickets.find(ticket => ticket.id === selected);
    const visible = () => showSolved ? tickets : tickets.filter(ticket => ticket.state !== "已解");
    const draft = (): Draft => drafts.get(selected) ?? { text: "", type: TYPES[0], judgement: current()?.state === "待審視" };
    // The fold and, per project, the last ticket, view, reading mode and scroll (memory.ts); a click, or any press, key, wheel or draft, before an answer wins.
    const rails = foldMemory(ccb.storage, () => { if (!disposed) { collapsed = true; if (loaded) draw(); } });
    const fold = (next: boolean) => { rails.fold(next, collapsed !== next); collapsed = next; };
    const scroll = { top: 0, quote: 0 };
    let navigated = false, saved: Place | null = null;
    const place = placeMemory(ccb.storage, botId, () => ({ id: selected, focus, reading, top: Math.round(scroll.top), quote: Math.round(scroll.quote) }));
    const placeRead = place.read.then(stored => {
      saved = stored;
      if (disposed || !loaded) return;
      if (!navigated && !busy && !drafts.size && resume()) { draw(); restoreScroll(); void refresh(); }
      else place.remember();
    });
    // The first draw of the list waits for both answers, at most RAIL_WAIT_MS; a later answer still folds the tree or opens the ticket.
    const railReady = Promise.race([Promise.all([rails.read, placeRead]), new Promise<void>(done => setTimeout(done, RAIL_WAIT_MS))]);

    const shell = el("div", "tickets");
    const rail = el("nav"), controls = el("header", "bar"), list = el("div", "list"), filter = el("div", "filter");
    rail.append(controls, filter, list);
    const main = el("main"), header = el("header", "bar pinned"), lanes = el("section", "lanes"), empty = el("section", "empty");
    const loading = el("p", "", "正在載入研究工單…");
    loading.setAttribute("role", "status");
    empty.append(loading);
    const messages = el("div"), user = el("div", "row user"), question = el("div", "bubble user-bubble");
    const boardBox = el("section", "board"), note = el("div", "bot-column"), progress = el("div", "note-by");
    const report = el("div"), related = el("div", "rel"), reply = el("div", "reply");
    messages.id = "messages";
    user.append(question);
    note.append(progress, reply, report);
    boardBox.append(note);
    messages.append(user, boardBox, related);

    // The panel sandbox blocks native form submission. Buttons and Enter share handlers.
    const composer = el("div"), form = el("div", "composer"), status = el("div"), tools = el("div", "tools");
    composer.id = "composer-slot";
    status.id = "notice";
    status.setAttribute("role", "status");
    const input = el("textarea");
    input.rows = 1;
    input.maxLength = TEXT_LIMIT;
    input.setAttribute("aria-label", "工單原文");
    const send = button("", () => void submit(), "send");
    send.append(svgIcon("arrowUp", 17));
    send.setAttribute("aria-label", "送出工單");
    form.append(input, tools);
    composer.append(form);
    main.append(header, lanes, empty, messages, composer);
    shell.append(rail, main);
    const menu = menus(shell);
    root.replaceChildren(el("style", "", tokens + css), shell);

    function choose(id: string | null, asList = false) {
      if (loaded) navigated = true;
      menu.close();
      selected = id;
      listing = asList;
      reading = false;
      input.value = draft().text;
      status.textContent = "";
      messages.scrollTop = question.scrollTop = scroll.top = scroll.quote = 0;
    }

    /** Opens the stored place once: its ticket if it still exists, else that view's default. Returns whether one was stored. */
    function resume() {
      const at = saved; saved = null;
      if (!at) return false;
      focus = at.focus;
      if (at.id === null || !tickets.some(ticket => ticket.id === at.id)) choose(narrow || focus ? null : visible()[0]?.id ?? null, true);
      else { choose(at.id); reveal(); reading = at.reading; Object.assign(scroll, { top: at.top, quote: at.quote }); }
      return true;
    }

    function restoreScroll() {
      messages.scrollTop = scroll.top;
      question.scrollTop = scroll.quote;
      list.querySelector("[aria-current=true]")?.scrollIntoView?.({ block: "nearest" });
    }

    function reveal() {
      const ticket = current();
      if (!ticket) return;
      if (ticket.state === "已解") showSolved = true;
      if (topic !== ticket.topic) topic = null;
      folds.delete("topic:" + ticket.topic);
      let parent = ticket.parentId;
      while (parent) {
        folds.delete(parent);
        parent = tickets.find(row => row.id === parent)?.parentId ?? null;
      }
    }

    function open(id: string) {
      if (!tickets.some(ticket => ticket.id === id)) return;
      choose(id);
      reveal();
      draw();
      list.querySelector("[aria-current=true]")?.scrollIntoView?.({ block: "nearest" });
      void refresh();
    }

    function create() {
      choose(null, focus && listing);
      draw();
      input.focus();
    }

    function option(label: string, checked: boolean, select: () => void) {
      const item = button(label, () => { menu.close(); select(); }, "topic-choice");
      item.setAttribute("aria-pressed", String(checked));
      item.append(gap());
      if (checked) item.append(svgIcon("check"));
      return item;
    }

    function picker(key: string, label: string, value: string, items: () => HTMLElement[]) {
      const node = button(value, null, "picker");
      node.append(svgIcon("chevronDown", 12));
      return menu.attach(node, key, label + " · " + value, items);
    }

    function resizeInput() {
      input.style.height = "auto";
      if (input.scrollHeight) input.style.height = input.scrollHeight + "px";
      input.readOnly = busy;
      send.disabled = busy || !input.value.trim();
    }

    function drawComposer() {
      const data = draft();
      const mode = data.judgement ? "回覆" : "子工單";
      input.placeholder = !selected ? "寫下研究問題…" : data.judgement ? "寫下你對 " + selected + " 的問題或判斷…" : "針對 " + selected + " 另開子工單追問…";
      function change(values: Partial<Draft>) {
        if (busy) return;
        drafts.set(selected, { ...draft(), ...values });
        drawComposer();
        input.focus();
      }
      tools.replaceChildren();
      if (selected) {
        const parent = el("span", "target", selected);
        parent.title = data.judgement ? "回覆的工單" : "接續的母工單";
        parent.prepend(svgIcon("turnDownRight"));
        const choice = picker("mode", "接續方式", mode, () => [
          heading("接續 " + selected),
          option("子工單 · 另開追問", !data.judgement, () => change({ judgement: false })),
          option("回覆 · 問題或判斷，答在 " + selected, data.judgement, () => change({ judgement: true })),
        ]);
        tools.append(parent, choice);
      }
      send.title = (selected ? "送出" + mode : "開新工單") + " · Enter 送出，Shift + Enter 換行";
      tools.append(picker("type", "工單類型", data.type, () => [
        heading("工單類型"), ...TYPES.map(type => option(type, type === data.type, () => change({ type }))),
      ]), gap(), send);
      resizeInput();
    }

    function toggleSolved() {
      showSolved = !showSolved;
      if (!showSolved && current()?.state === "已解") choose(visible()[0]?.id ?? null, listing);
      draw();
      void refresh();
    }

    function setFilter(name: string | null) {
      topic = name;
      if (topic) {
        folds.delete("topic:" + topic);
        if (!narrow && current()?.topic !== topic) return open(visible().find(row => row.topic === name)!.id);
      }
      draw();
    }

    function drawControls(target: HTMLElement, rows: TicketRow[]) {
      function view(board: boolean) {
        focus = board;
        topic = null;
        choose(board || narrow ? null : rows[0]?.id ?? null, true);
        draw();
        void refresh();
      }
      const switcher = picker("view", "切換檢視", focus ? "未解聚焦" : "問題樹", () => [
        option("問題樹", !focus, () => view(false)), option("未解聚焦", focus, () => view(true)),
      ]);
      switcher.prepend(svgIcon(focus ? "grid" : "workflow", 16));
      const count = tickets.filter(row => row.state !== "已解").length;
      target.replaceChildren(switcher, el("span", "amount", count + " 未解"), gap());
      if (!focus) {
        const control = icon("sliders", "依主題篩選");
        control.classList.toggle("on", !!topic);
        target.append(menu.attach(control, "filter", control.title, () => [
          heading("主題篩選"), option("全部主題", !topic, () => setFilter(null)), divider(),
          ...Array.from(topicCounts(rows), ([name, n]) => option(name + "　" + n, name === topic, () => setFilter(name))),
        ]));
      }
      const solved = icon(showSolved ? "eyeSlash" : "checkCircle", showSolved ? "隱藏已解工單" : "顯示已解工單", toggleSolved);
      solved.setAttribute("aria-pressed", String(showSolved));
      solved.classList.toggle("on", showSolved);
      target.append(solved, icon("plus", "開新工單", create));
    }

    function drawCapacity(target: HTMLElement, workers: TicketWorkerCapacity) {
      const { limit, running, queuedTaskIds } = workers;
      const queued = queuedTaskIds.length, slots = limit ?? "∞";
      const badge = button("", null, "capacity worker-capacity");
      const label = `Worker 執行中 ${running}，上限 ${slots}，排隊中 ${queued}`;
      const queue = el("span", queued ? "line waiting" : "line", String(queued));
      queue.prepend(svgIcon("queue"));
      badge.append(svgIcon("workers", 16), running + "/" + slots, queue);
      target.append(menu.attach(badge, "capacity", label, () => capacityItems(workers, tickets, open)));
    }

    function topicEditor(ticket: Ticket) {
      const editor = el("div", "line topic-editor");
      const field = el("input");
      field.setAttribute("aria-label", "工單主題");
      field.value = ticket.topic;
      field.maxLength = 100;
      function save() {
        if (field.value.trim()) void changeTopic(ticket.id, field.value.trim());
        else field.focus();
      }
      field.onkeydown = event => {
        if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          save();
        }
      };
      editor.append(field, icon("check", "儲存主題", save), icon("xmark", "取消", menu.close));
      return [heading("變更 " + ticket.id + " 的主題"), editor, divider(),
        ...Array.from(topicCounts(tickets).keys(), name => option(name, name === ticket.topic, () => void changeTopic(ticket.id, name)))];
    }

    function drawHeader(ticket?: TicketRow) {
      header.replaceChildren();
      if (tickets.length) {
        if (narrow || focus) header.append(icon("chevronLeft", "返回工單列表", () => { choose(null, true); draw(); }));
        else header.append(icon("sidebarLeft", collapsed || reading ? "展開問題樹" : "收合問題樹", () => {
          fold(!collapsed && !reading);
          reading = false;
          draw();
        }));
      }
      if (!ticket) header.append(el("strong", "", "研究工單"));
      else {
        const meta = el("div", "meta");
        meta.append(el("span", "label hide-small", "工單"), ident(ticket));
        const parent = ticket.parentId;
        if (parent) {
          const link = button(parent, () => open(parent), "parent");
          link.prepend(svgIcon("uturn", 13));
          link.title = "回到母工單 " + parent;
          meta.append(link);
        }
        const type = el("span", "line type"), pair = el("span", "line topic-pair");
        type.append(el("span", "label", "類型"), ticket.type);
        const edit = button("", null, "topic");
        edit.append(el("span", "clip", ticket.topic), svgIcon("pencil"));
        pair.append(el("span", "label", "主題"), menu.attach(edit, "edit", "變更主題", () => topicEditor(ticket)));
        edit.title = "變更主題 · " + ticket.topic;
        meta.append(separator(), type, separator(), pair);
        header.append(meta);
      }
      header.append(gap());
    }

    function drawDetail(ticket: TicketRow) {
      const unhidden = user.hidden && !reading; // leaving reading mode: the bubble was display:none, which drops its scroll
      user.hidden = reading;
      if (question.textContent !== ticket.text) question.textContent = ticket.text;
      if (unhidden) question.scrollTop = scroll.quote;
      progress.replaceChildren(stateLabel(ticket.state, ticket.queued));
      if (ticket.queued) progress.append(el("span", "queued-state muted", " · " + ticket.state));
      const steps = button("", null, "steps");
      const worker = ticket.assigned?.worker;
      // An assignment carries a display name and task ID, not the engine that ran the task.
      if (worker) steps.append(el("span", "worker clip", worker));
      const last = ticket.steps.at(-1);
      if (last) steps.append(el("span", "num", "步驟 " + last.step));
      steps.append(el("span", "clip", progressText(ticket)), svgIcon("chevronDown", 12));
      progress.append(separator(), menu.attach(steps, "steps", "查看進度與分派資訊", () => historyItems(ticket)));
      steps.title += " · " + progressText(ticket);
      if (ticket.delivery !== "sent" && ticket.delivery !== "uncertain") {
        progress.append(icon("refresh", "重新確認傳送", () => void retry(ticket.id)));
      }
      progress.append(gap(), updated(ticket, "更新於 "));
      boardBox.classList.toggle("has-report", !!ticket.reportPath);
      if (ticket.reportPath) {
        progress.append(icon(reading ? "collapse" : "expand", reading ? "回到工單" : "展開閱讀報告", () => {
          reading = !reading;
          draw();
        }));
        if (reportTicket !== ticket.id) {
          reportTicket = ticket.id;
          reportSource = undefined;
          reportMarked = "";
          report.className = "frame";
          report.replaceChildren(el("p", "no-report", "正在載入報告…"));
        }
      } else {
        const message = delivery(ticket) || (ticket.judgement ? "這是你對 " + ticket.parentId + " 的審視回覆。"
          : ticket.queued ? "已排入佇列。開始執行後，這裡會顯示進度。"
          : ticket.state === "已解" ? "這張工單沒有附上報告。" : "等待 worker 附上報告。");
        report.className = "no-report";
        report.replaceChildren(svgIcon("doc"), message);
      }
      drawReply(ticket);
      const children = tickets.filter(row => row.parentId === ticket.id);
      const lastChild = children.at(-1);
      related.hidden = reading || !lastChild;
      related.replaceChildren();
      if (lastChild) {
        const more = button("接續 " + children.length, null, "related");
        more.prepend(svgIcon("turnDownRight"));
        more.append(svgIcon("chevronDown", 12));
        const link = button("", () => open(lastChild.id), "last-reply");
        link.title = "你 · " + (lastChild.judgement ? "審視回覆" : "子工單") + " · " + lastChild.text;
        link.append(ident(lastChild), el("span", "clip", lastChild.text));
        related.append(menu.attach(more, "replies", "查看所有審視回覆與子工單", () => followUps(ticket, children, open)), gap(), link);
      }
    }

    /** 「你的回覆」: the latest reply on this ticket walks its stages above the report, then shows the answer. */
    function drawReply(ticket: TicketRow) {
      const reviews = ticket.reviews ?? [], review = reviews.at(-1);
      const working = review?.stage === "working";
      report.classList.toggle("dim", working && !!ticket.reportPath);
      reply.hidden = reading || !review;
      reply.replaceChildren();
      if (!review || reading) return;
      const done = review.stage === "done", folded = done && foldedReplies.has(review.requestId);
      const strip = el("div", done ? "strip done" : "strip live"), top = el("div", "top"), you = el("span", "you"), who = el("b");
      who.append(svgIcon("bubble", 13), "你");
      const words = el("span", "clip", review.text);
      words.title = review.text;
      you.append(who, words);
      top.append(you);
      if (!done) top.append(stamp(review.at));
      const count = button("", null, "hist");
      count.append(svgIcon("history", 14), String(reviews.length), svgIcon("chevronDown", 11));
      top.append(menu.attach(count, "reviews", "審視紀錄 · " + reviews.length + " 則回覆", () => reviewItems(ticket)));
      if (done) {
        top.append(icon(folded ? "chevronRight" : "chevronDown", folded ? "展開回答" : "收合回答", () => {
          if (!foldedReplies.delete(review.requestId)) foldedReplies.add(review.requestId);
          draw();
        }));
      }
      strip.append(top);
      if (!done) {
        const at = REVIEW_STAGES.indexOf(review.stage), line = el("div", "flowline");
        line.setAttribute("aria-label", "回覆進度：" + STAGE_NAMES[at]);
        STAGE_NAMES.forEach((name, index) => {
          if (index) line.append(el("i", "ln"));
          line.append(el("span", index < at ? "dot done" : index === at ? "dot now" : "dot"), el("span", index === at ? "on" : "", name));
        });
        const problem = replyDelivery(review);
        if (problem) {
          line.append(el("span", "reply-note", " · " + problem));
          if (review.delivery === "failed" || review.delivery === "pending") {
            line.append(icon("refresh", "重新傳送回覆", () => void retry(ticket.id, review.requestId)));
          }
        }
        strip.append(line);
      } else if (!folded) {
        const answer = el("div", "ans"), label = el("span", "lbl"), links = el("div", "links");
        label.append(svgIcon("check", 12), "答");
        answer.append(label, review.answer ?? "");
        if (titles.source !== reportSource) titles = { source: reportSource, map: sectionTitles(reportSource) };
        const chip = (iconName: keyof typeof paths, text: string, title: string, id: string) => {
          const node = el("span", "chip", text);
          node.prepend(svgIcon(iconName, 11));
          node.title = title;
          node.dataset.section = id;
          return node;
        };
        for (const id of review.added) links.append(chip("plus", "新段落 · " + (titles.map.get(id) ?? id), "報告中已標出這個新段落", id));
        for (const id of review.changed) links.append(chip("pencil", "已更新 · " + (titles.map.get(id) ?? id), "報告中已標出這個改過的段落", id));
        if (review.to && review.to !== review.from) {
          const change = el("span", "chip state-change");
          change.title = ticket.id + " 狀態變化";
          change.append(stateLabel(review.from), svgIcon("arrowRight", 11), stateLabel(review.to));
          links.append(change);
        }
        if (links.childElementCount) answer.append(links);
        strip.append(answer);
      }
      reply.append(strip);
      if (working && ticket.reportPath) {
        const update = el("div", "upd");
        update.append(svgIcon("refresh", 12), "報告更新中", el("span", "bar2"));
        update.lastElementChild!.append(el("i"));
        reply.append(update);
      }
    }

    function draw() {
      if (disposed) return;
      if (!loaded) {
        rail.hidden = lanes.hidden = messages.hidden = composer.hidden = true;
        drawHeader();
        return;
      }
      const rows = visible(), ticket = current();
      if (!rows.some(row => row.topic === topic)) topic = null;
      if (!ticket?.reportPath) {
        reading = false;
        reportTicket = null;
        report.replaceChildren();
      }
      const listOnly = listing && tickets.length > 0 && narrow && !focus;
      const boardView = focus && listing;
      rail.hidden = !listOnly && (narrow || focus || !tickets.length || collapsed || reading);
      main.hidden = listOnly;
      controls.replaceChildren();
      header.replaceChildren();
      if (!rail.hidden) {
        drawControls(controls, rows);
        filter.hidden = !topic;
        if (topic) filter.replaceChildren(el("span", "clip", topic), gap(), icon("xmark", "清除主題篩選", () => setFilter(null)));
        if (rows.length) list.replaceChildren(tree(rows, tickets, selected, open, folds, topic, draw));
        else if (listOnly) {
          const done = el("section", "empty");
          done.append(svgIcon("checkCircle", 30), heading("目前沒有未解工單"), button("查看已解工單", toggleSolved, "link"),
            button("開新工單", create, "link"));
          list.replaceChildren(done);
        } else list.replaceChildren(el("p", "muted nav-done", "工單已全部解決"));
      }
      if (boardView) drawControls(header, rows);
      else if (!listOnly) drawHeader(ticket);
      if (capacity) drawCapacity(listOnly ? controls : header, capacity);
      lanes.hidden = !boardView || !rows.length;
      if (!lanes.hidden) lanes.replaceChildren(board(rows, open, showSolved));
      else lanes.replaceChildren();
      empty.hidden = listOnly || !!ticket || !lanes.hidden;
      if (!empty.hidden) {
        const done = tickets.length > 0 && !rows.length;
        empty.replaceChildren(svgIcon(done ? "checkCircle" : "flask", 30),
          heading(done ? "目前沒有未解工單" : tickets.length ? "開新工單" : "還沒有研究工單"),
          done ? button("查看已解工單", toggleSolved, "link") : el("p", "", "寫下研究問題，主 bot 會選擇合適的 worker 和引擎。"));
      }
      messages.hidden = !ticket;
      if (ticket) drawDetail(ticket);
      composer.hidden = reading;
      if (listOnly) rail.append(status);
      else if (reading) main.append(status);
      else composer.prepend(status);
      drawComposer();
      menu.render();
      place.remember();
    }

    async function refresh() {
      if (disposed) return;
      if (refreshing) { refreshAgain = true; return; }
      refreshing = true;
      try {
        const [rows, workers] = await Promise.all([
          call("list") as Promise<Ticket[]>,
          (call("workerCapacity") as Promise<TicketWorkerCapacity>).catch(() => null),
          loaded || railReady,
        ]);
        // A submission or navigation may have overtaken this snapshot. Read again after it settles.
        if (disposed || refreshAgain) return;
        const queued = new Set(workers?.queuedTaskIds);
        const next = rows.map(row => ({ ...row, queued: !!row.assigned && queued.has(row.assigned.taskId) }));
        if (!loaded || JSON.stringify([next, workers]) !== JSON.stringify([tickets, capacity])) {
          tickets = next;
          capacity = workers;
          if (selected && !current()) choose(null, true);
          const resumed = !loaded && !drafts.has(null) && !busy && !selected && resume();
          if (!loaded && !resumed && !narrow && !focus && !drafts.has(null) && !busy && !selected) choose(visible()[0]?.id ?? null, true);
          if (!loaded) loading.remove();
          loaded = true;
          draw();
          if (resumed) restoreScroll();
        }
        const ticket = current();
        if (!ticket?.reportPath) return;
        try {
          const html = await call("report", { id: ticket.id }) as string | null;
          if (disposed || reportTicket !== ticket.id) return;
          // Read the marks after the await: a poll may have brought a newer answer for this ticket meanwhile.
          const marks = reportMarks(current() ?? ticket), marked = JSON.stringify(marks ?? null);
          if (html !== reportSource || marked !== reportMarked) {
            report.replaceChildren(html ? reportFrame(html, marks) : el("p", "no-report", "找不到已附上的報告。"));
            const titled = !!marks && html !== reportSource;
            reportSource = html;
            reportMarked = marked;
            // The answer's chips name the marked sections by their titles in this report.
            if (titled) draw();
          }
        } catch {
          if (!disposed && reportTicket === ticket.id && !report.querySelector("iframe")) {
            reportSource = undefined;
            report.replaceChildren(el("p", "no-report", "無法讀取報告，稍後重試。"));
          }
        }
      } catch (error) {
        if (disposed || busy) return;
        const message = error instanceof Error && error.message || "無法讀取工單。";
        if (loaded) status.textContent = message;
        else {
          loading.setAttribute("role", "alert");
          loading.textContent = message + " 稍後會自動重試。";
        }
      } finally {
        refreshing = false;
        if (refreshAgain) { refreshAgain = false; void refresh(); }
      }
    }

    async function mutate(action: () => Promise<void>, error?: string) {
      if (busy || disposed) return;
      busy = true;
      status.textContent = "";
      resizeInput();
      try { await action(); }
      catch (reason) { status.textContent = error || (reason instanceof Error ? reason.message : "無法送出工單。"); }
      finally {
        busy = false;
        resizeInput();
        void refresh();
      }
    }

    function changeTopic(id: string, topic: string) {
      if (selected !== id) return;
      return mutate(async () => {
        const updated = await call("setTopic", { id, topic }) as Ticket;
        if (disposed) return;
        tickets = tickets.map(row => row.id === id ? { ...updated, queued: row.queued } : row);
        if (selected === id) { menu.close(); reveal(); }
        draw();
      }, "無法儲存主題。");
    }

    function retry(id: string, requestId?: string) {
      const row = current();
      const target = requestId === undefined ? row : row?.reviews?.find(review => review.requestId === requestId);
      if (!row || row.id !== id || !target || target.delivery === "uncertain" || target.delivery === "sent") return;
      return mutate(async () => {
        const ticket = await call("retry", requestId === undefined ? { id } : { id, requestId }) as Ticket;
        if (disposed) return;
        tickets = tickets.map(row => row.id !== id ? row
          : requestId === undefined ? { ...row, delivery: ticket.delivery } : { ...row, reviews: ticket.reviews });
        draw();
        if (requestId === undefined) status.textContent = id + " " + (delivery(ticket) || "已送出");
        else {
          const sent = ticket.reviews?.find(review => review.requestId === requestId), problem = sent && replyDelivery(sent);
          status.textContent = sent ? id + " 的回覆" + (problem ? "：" + problem : "已送出") : "";
        }
      }, "無法重新傳送。");
    }

    function submit() {
      if (!input.value.trim() || (selected && !current())) return;
      return mutate(async () => {
        const parentId = selected, data = draft(), text = input.value.trim();
        const prior = data.request;
        if (!prior || prior.text !== text || prior.type !== data.type || prior.judgement !== data.judgement) {
          data.request = { text, type: data.type, parentId, judgement: data.judgement, requestId: crypto.randomUUID() };
        }
        drafts.set(parentId, data);
        const request = data.request!;
        // A reply is answered on its own ticket: no child ticket, and the page stays where the user wrote it.
        const answering = parentId !== null && request.judgement;
        const ticket = await (answering
          ? call("reply", { reply: { requestId: request.requestId, text: request.text, parentId } })
          : call("submit", { submission: request })) as Ticket;
        if (disposed) return;
        drafts.delete(parentId);
        if (answering) tickets = tickets.map(row => row.id === ticket.id ? { ...ticket, queued: row.queued } : row);
        else if (!tickets.some(row => row.id === ticket.id)) tickets.push(ticket);
        if (selected === parentId) {
          input.value = "";
          if (!parentId) choose(ticket.id);
          else if (!answering) folds.delete(parentId);
          reveal();
          status.textContent = answering ? "" : ticket.id + (ticket.delivery === "sent" ? " 已送出" : " 已儲存，" + delivery(ticket));
        }
        draw();
      });
    }

    for (const type of ["pointerdown", "keydown", "wheel"]) shell.addEventListener(type, () => { if (loaded) navigated = true; }, true);
    // Only a scroll the user makes moves the kept offsets: a hidden or redrawn panel reads 0 and must not store that.
    messages.onscroll = () => { scroll.top = messages.scrollTop; place.remember(); };
    question.onscroll = () => { scroll.quote = question.scrollTop; place.remember(); };
    input.oninput = () => { drafts.set(selected, { ...draft(), text: input.value }); resizeInput(); };
    input.onkeydown = event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        void submit();
      }
    };
    shell.onkeydown = event => {
      if (event.key === "Escape" && !event.isComposing && !menu.dismiss() && reading) { reading = false; draw(); }
    };
    function resize() {
      if (narrow !== (innerWidth <= 840)) {
        narrow = !narrow;
        if (!focus) listing = narrow && !current();
        draw();
      }
      menu.place();
      resizeInput();
    }
    window.addEventListener("resize", resize);
    draw();
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden && !refreshing) void refresh(); }, 2500);
    return () => {
      place.close();
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("resize", resize);
      menu.dispose();
      root.replaceChildren();
    };
  });
}
