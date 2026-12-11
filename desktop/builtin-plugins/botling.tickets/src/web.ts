import type { TicketWorkerCapacity } from "../../../plugin-sdk/research-tickets";
import type { Submission, Ticket } from "./store";
import { chromeIconPaths } from "../../../plugin-sdk/icons";
import { STATES, TEXT_LIMIT, TYPES, VIEW } from "./model";
import { reportFrame } from "./report-frame";
import css from "./style.css";
import tokens from "tickets-theme";

type Ccb = {
  context?: { botId?: string };
  panels: { register(id: string, mount: (root: HTMLElement) => () => void): void };
  host: { call(method: string, input: object): Promise<unknown> };
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cssClass = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cssClass;
  node.textContent = text;
  return node;
}

function button(text: string, action: () => void, cssClass = "") {
  const node = el("button", cssClass, text);
  node.type = "button";
  node.onclick = action;
  return node;
}

function svgIcon(name: keyof typeof chromeIconPaths) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", chromeIconPaths[name]);
  svg.append(path);
  return svg;
}

function icon(name: keyof typeof chromeIconPaths, label: string, action: () => void) {
  const node = button("", action, "icon");
  node.append(svgIcon(name));
  node.title = label;
  node.setAttribute("aria-label", label);
  return node;
}

function select<T extends string>(label: string, options: readonly T[]) {
  const node = el("select", "chip");
  node.setAttribute("aria-label", label);
  for (const value of options) node.add(new Option(value, value));
  return node;
}

type TicketRow = Ticket & { queued?: boolean };

function stateLabel(ticket: TicketRow) {
  const node = el("span", "state", ticket.queued ? `${ticket.state} · 排隊中` : ticket.state);
  node.dataset.state = ticket.state;
  return node;
}

function ticketRow(ticket: TicketRow, open: (id: string) => void) {
  const node = button("", () => open(ticket.id), "ticket-row");
  node.append(el("span", "id", ticket.id), el("span", "row-text", ticket.text), stateLabel(ticket));
  const progress = ticket.steps.at(-1);
  if (progress) node.append(el("span", "row-progress muted", `${progress.step} ${progress.note}`));
  return node;
}

function tree(
  tickets: TicketRow[], all: TicketRow[], open: (id: string) => void, folds: Set<string>, topic: string | null, filter: (topic: string | null) => void,
) {
  const group = el("div", "tree");
  const topics = new Map<string, TicketRow[]>();
  const children = new Map<string, TicketRow[]>();
  const index = new Map(all.map(ticket => [ticket.id, ticket]));
  const visible = new Set(tickets.map(ticket => ticket.id));
  for (const ticket of tickets) {
    let parent = ticket.parentId;
    while (parent && !visible.has(parent)) parent = index.get(parent)?.parentId ?? null;
    if (parent && index.get(parent)?.topic === ticket.topic) children.set(parent, [...(children.get(parent) ?? []), ticket]);
    else topics.set(ticket.topic, [...(topics.get(ticket.topic) ?? []), ticket]);
  }
  const cards = el("div", "topics");
  for (const name of topics.keys()) {
    const count = tickets.filter(ticket => ticket.topic === name).length;
    const card = button("", () => filter(topic === name ? null : name), "topic");
    card.setAttribute("aria-pressed", String(topic === name));
    card.append(el("strong", "", name), el("span", "muted", `${count} 張`));
    cards.append(card);
  }
  group.append(cards);
  function branch(ticket: TicketRow): HTMLElement {
    const row = ticketRow(ticket, open);
    const descendants = children.get(ticket.id);
    if (!descendants?.length) return row;
    const container = el("div", "branch");
    const head = el("div", "branch-head");
    const nested = el("div", "children");
    const toggle = icon("chevronRight", "展開接續工單", () => {
      if (folds.delete(ticket.id)) update();
      else { folds.add(ticket.id); update(); }
    });
    function update() {
      const folded = folds.has(ticket.id);
      nested.hidden = folded;
      toggle.replaceChildren(svgIcon(folded ? "chevronRight" : "chevronDown"));
      toggle.title = folded ? "展開接續工單" : "收合接續工單";
      toggle.setAttribute("aria-label", toggle.title);
      toggle.setAttribute("aria-expanded", String(!folded));
    }
    for (const child of descendants) nested.append(branch(child));
    update();
    head.append(toggle, row);
    container.append(head, nested);
    return container;
  }
  for (const [name, rows] of topics) {
    if (topic && name !== topic) continue;
    const section = el("details", "topic-group");
    section.open = !folds.has(name);
    section.ontoggle = () => { if (section.open) folds.delete(name); else folds.add(name); };
    section.append(el("summary", "", name));
    for (const row of rows) section.append(branch(row));
    group.append(section);
  }
  return group;
}

function board(tickets: TicketRow[], open: (id: string) => void, showSolved: boolean) {
  const group = el("div", "board");
  for (const state of [STATES[1], STATES[0], STATES[2], ...(showSolved ? [STATES[3]] : [])]) {
    const section = el("section", state === "已解" ? "column solved" : "column");
    const rows = tickets.filter(ticket => ticket.state === state);
    const title = el("h2", "", state === "待審視" ? "待我審視" : state);
    title.append(el("span", "muted", String(rows.length)));
    section.append(title);
    for (const row of rows) section.append(ticketRow(row, open));
    group.append(section);
  }
  return group;
}

function detail(ticket: TicketRow, all: TicketRow[], open: (id: string) => void, retry: () => void, changeTopic: (topic: string) => void) {
  const pinned = el("header", "pinned");
  const meta = el("div", "meta");
  meta.append(el("strong", "id", ticket.id), el("span", "chip", ticket.type), el("span", "muted", ticket.topic), stateLabel(ticket));
  if (ticket.parentId) {
    const parent = ticket.parentId;
    const link = button(parent, () => open(parent), "parent");
    link.prepend(svgIcon("turnDownRight"));
    meta.append(link);
  }
  pinned.append(meta, el("p", "question", ticket.text));
  const editor = el("form", "topic-editor");
  editor.hidden = true;
  const topic = el("input");
  topic.setAttribute("aria-label", "工單主題");
  topic.value = ticket.topic;
  topic.required = true;
  topic.maxLength = 100;
  const save = el("button", "", "儲存");
  editor.append(topic, save);
  editor.onsubmit = event => {
    event.preventDefault();
    if (topic.value.trim()) changeTopic(topic.value.trim());
  };
  meta.append(icon("pencil", "變更主題", () => { editor.hidden = !editor.hidden; if (!editor.hidden) topic.select(); }));
  pinned.append(editor);

  const progress = el("section", "progress");
  progress.append(el("h2", "", "進度"));
  if (ticket.assigned) progress.append(el("p", "muted", `${ticket.assigned.worker} · ${ticket.assigned.taskId}`));
  if (ticket.delivery !== "sent") {
    const canRetry = ticket.delivery !== "uncertain";
    const label = ticket.delivery === "sending" ? "等待主 bot 接收"
      : ticket.delivery === "uncertain" ? "傳送結果未確認，請查閱主 bot 的會話" : "主 bot 尚未收到工單";
    const delivery = el("div", "meta");
    delivery.append(el("span", "muted", label));
    if (canRetry) delivery.append(icon("refresh", "重新確認傳送", retry));
    progress.append(delivery);
  }
  if (!ticket.steps.length && !ticket.assigned && ticket.delivery === "sent") progress.append(el("p", "muted", "等待 worker 回報"));
  if (ticket.steps.length) {
    const steps = el("ol");
    for (const step of ticket.steps) {
      const item = el("li");
      item.append(el("span", "id", step.step), document.createTextNode(step.note));
      steps.append(item);
    }
    progress.append(steps);
  }
  const children = all.filter(row => row.parentId === ticket.id);
  const block = el("section", "follow-ups");
  block.hidden = !children.length;
  if (children.length) {
    block.append(el("h2", "", "接續工單"));
    for (const child of children) block.append(ticketRow(child, open));
  }
  return { pinned, progress, children: block };
}

function capacityBadge(capacity: TicketWorkerCapacity) {
  const { limit, running, queuedTaskIds } = capacity;
  const queued = queuedTaskIds.length;
  const badge = el("span", "worker-capacity muted");
  const slots = limit ?? "∞";
  badge.title = `Worker 執行中 ${running}，上限 ${slots}，排隊中 ${queued}`;
  badge.setAttribute("role", "img");
  badge.setAttribute("aria-label", badge.title);
  badge.append(svgIcon("workers"), document.createTextNode(`${running}/${slots}`),
    svgIcon("queue"), document.createTextNode(String(queued)));
  return badge;
}

export function activate(ccb: Ccb) {
  ccb.panels.register(VIEW, root => {
    const botId = ccb.context?.botId ?? "";
    const style = el("style", "", tokens + css);
    root.replaceChildren(style);
    const shell = el("div", "tickets");
    const header = el("header", "toolbar");
    const body = el("main", "ticket-body");
    const status = el("div", "feedback");
    status.setAttribute("role", "status");
    const form = el("form", "composer");
    const parentLabel = el("span", "id composer-parent parent");
    const mode = select("接續方式", ["子工單", "審視回覆"] as const);
    const type = select("工單類型", TYPES);
    const input = el("textarea");
    input.rows = 1;
    input.maxLength = TEXT_LIMIT;
    input.setAttribute("aria-label", "工單原文");
    const send = el("button", "icon submit");
    send.append(svgIcon("arrowUp"));
    send.title = "送出工單";
    send.setAttribute("aria-label", send.title);
    form.append(parentLabel, mode, type, input, send);
    shell.append(header, body, status, form);
    root.append(shell);

    let capacity: TicketWorkerCapacity | null = null;
    let tickets: TicketRow[] = [], selected: string | null = null, topic: string | null = null;
    let showSolved = false, focus = false, busy = false, disposed = false, refreshing = false;
    let request: Submission | null = null;
    const detailPage = el("article", "detail");
    const pinnedSlot = el("div", "detail-slot");
    const progressSlot = el("div", "detail-slot");
    const reportBox = el("section", "report");
    const childrenSlot = el("div", "detail-slot");
    detailPage.append(pinnedSlot, progressSlot, reportBox, childrenSlot);
    let reportSource: string | null = null, renderedReport = "";
    const folds = new Set<string>();
    let reportTicket: string | null = null;
    const call = (method: string, params: object = {}) => ccb.host.call(method, { botId, ...params });
    const current = () => tickets.find(ticket => ticket.id === selected);
    const visible = () => showSolved ? tickets : tickets.filter(ticket => ticket.state !== "已解");

    function open(id: string | null) {
      selected = id;
      parentLabel.hidden = mode.hidden = !id;
      parentLabel.replaceChildren(...(id ? [svgIcon("turnDownRight"), document.createTextNode(`接續 ${id}`)] : []));
      mode.value = current()?.state === "待審視" ? "審視回覆" : "子工單";
      input.placeholder = id ? "寫下追問或判斷，按 Enter 送出" : "寫下研究問題，按 Enter 開工單";
      if (!input.value.trim()) status.textContent = "";
      reportSource = null;
      draw();
      body.scrollTop = 0;
      void refresh();
    }

    function draw() {
      if (disposed) return;
      const toolbar = [];
      if (selected) toolbar.push(icon("chevronLeft", "返回工單列表", () => open(null)));
      else {
        const treeTab = button("問題樹", () => { focus = false; draw(); });
        const boardTab = button("未解聚焦", () => { focus = true; draw(); });
        treeTab.setAttribute("aria-pressed", String(!focus));
        boardTab.setAttribute("aria-pressed", String(focus));
        const solved = icon(showSolved ? "eyeSlash" : "checkCircle", showSolved ? "隱藏已解工單" : "顯示已解工單", () => { showSolved = !showSolved; draw(); });
        solved.setAttribute("aria-pressed", String(showSolved));
        toolbar.push(treeTab, boardTab, el("span", "spacer"), el("span", "muted", `${tickets.filter(t => t.state !== "已解").length} 未解`), solved);
      }
      if (capacity) {
        if (selected) toolbar.push(el("span", "spacer"));
        toolbar.push(capacityBadge(capacity));
      }
      header.replaceChildren(...toolbar);
      const ticket = current();
      if (ticket) {
        const page = detail(ticket, tickets, open, () => { void retry(ticket.id); }, name => { void changeTopic(ticket.id, name); });
        pinnedSlot.replaceChildren(page.pinned);
        progressSlot.replaceChildren(page.progress);
        childrenSlot.replaceChildren(page.children);
        if (reportTicket !== ticket.id || !ticket.reportPath) {
          reportBox.replaceChildren(el("h2", "", "研究報告"), el("p", "muted", ticket.reportPath ? "正在載入報告…" : "等待 worker 附上報告"));
          renderedReport = "";
          reportTicket = ticket.id;
        }
        if (body.firstChild !== detailPage) body.replaceChildren(detailPage);
        return;
      }
      reportTicket = null;
      const rows = visible();
      if (!rows.length) body.replaceChildren(el("p", "empty muted", tickets.length ? "目前沒有未解工單。" : "在下方輸入第一張研究工單。"));
      else if (focus) body.replaceChildren(board(rows, open, showSolved));
      else body.replaceChildren(tree(rows, tickets, open, folds, rows.some(row => row.topic === topic) ? topic : null, next => { topic = next; draw(); }));
    }

    async function refresh() {
      if (disposed || refreshing) return;
      refreshing = true;
      try {
        const [rows, workers] = await Promise.all([
          call("list") as Promise<Ticket[]>,
          (call("workerCapacity") as Promise<TicketWorkerCapacity>).catch(() => null),
        ]);
        if (disposed) return;
        const queued = new Set(workers?.queuedTaskIds);
        const next = rows.map(row => ({ ...row, queued: !!row.assigned && queued.has(row.assigned.taskId) }));
        if (JSON.stringify([next, workers]) !== JSON.stringify([tickets, capacity])) {
          tickets = next;
          capacity = workers;
          draw();
        }
        const ticket = current();
        if (!ticket?.reportPath) return;
        try {
          const html = await call("report", { id: ticket.id }) as string | null;
          if (disposed || selected !== ticket.id) return;
          if (html !== reportSource || renderedReport !== ticket.id) {
            const content = html ? reportFrame(html) : el("p", "muted", "找不到已附上的報告。");
            reportBox.replaceChildren(el("h2", "", "研究報告"), content);
            reportSource = html;
            renderedReport = ticket.id;
          }
        } catch {
          if (!disposed && selected === ticket.id) {
            if (!reportBox.querySelector("iframe")) reportBox.replaceChildren(el("h2", "", "研究報告"), el("p", "muted", "無法讀取報告，稍後重試。"));
          }
        }
      } catch (error) {
        if (!disposed && !busy) status.textContent = error instanceof Error ? error.message : "無法讀取工單。";
      } finally { refreshing = false; }
    }

    async function changeTopic(id: string, name: string) {
      try {
        const updated = await call("setTopic", { id, topic: name }) as Ticket;
        tickets = tickets.map(ticket => ticket.id === id ? updated : ticket);
        draw();
      } catch { status.textContent = "無法儲存主題。"; }
    }

    async function retry(id: string) {
      if (busy || disposed) return;
      busy = send.disabled = true;
      try {
        const ticket = await call("retry", { id }) as Ticket;
        status.textContent = ticket.delivery === "sent" ? `${id} 已送出` : `${id} 尚未送達主 bot`;
      } catch { status.textContent = "無法重新傳送。"; }
      finally { busy = send.disabled = false; void refresh(); }
    }

    async function submit() {
      if (disposed || busy || !input.value.trim()) return;
      const draft = {
        text: input.value.trim(),
        type: TYPES.find(value => value === type.value) ?? TYPES[0],
        parentId: selected,
        judgement: !!selected && mode.value === "審視回覆",
      };
      if (!request || JSON.stringify({ ...request, requestId: null }) !== JSON.stringify({ ...draft, requestId: null })) {
        request = { ...draft, requestId: crypto.randomUUID() };
      }
      busy = send.disabled = input.readOnly = true;
      status.textContent = "";
      try {
        const ticket = await call("submit", { submission: request }) as Ticket;
        if (disposed) return;
        request = null;
        input.value = "";
        if (!tickets.some(row => row.id === ticket.id)) tickets = [...tickets, ticket];
        if (ticket.delivery !== "sent") open(ticket.id);
        else draw();
        status.textContent = ticket.delivery === "sent" ? `${ticket.id} 已送出` : `${ticket.id} 已儲存，尚未送達主 bot`;
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : "無法送出工單。";
      } finally {
        busy = send.disabled = input.readOnly = false;
        void refresh();
      }
    }

    form.onsubmit = event => { event.preventDefault(); void submit(); };
    input.onkeydown = event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        void submit();
      }
    };
    open(null);
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 2500);
    return () => { disposed = true; window.clearInterval(timer); root.replaceChildren(); };
  });
}
