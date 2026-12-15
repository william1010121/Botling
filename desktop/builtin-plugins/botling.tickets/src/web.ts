import type { TicketWorkerCapacity } from "../../../plugin-sdk/research-tickets";
import type { Origin, Ticket } from "./store";
import { TEXT_LIMIT, TYPES, VIEW, sectionLabel, ticketState } from "./model";
import { menus } from "./menu";
import { type Place, foldMemory, placeMemory, progressMemory } from "./memory";
import { type LiveTail, patchLive, tickProgress } from "./progress";
import { type History, feed } from "./metrics";
import { allowHost, liveTickets } from "./live";
import { LiveCards, themeOf } from "./live-card";
import type { LiveReading } from "../../../plugin-sdk/live-source";
import { jumpTo, reportFrame } from "./report-frame";
import { type CardCache, loadReport } from "./report-md-frame";
import { button, divider, el, gap, heading, icon, ident, separator, stateLabel, stamp, svgIcon } from "./dom";
import { drawQa, questionDelivery, questionsOf, reportMarks, sectionItems, stageOf, stateItems } from "./qa";
import { type TicketRow, board, capacityItems, historyItems, topicCounts, tree } from "./views";
import css from "./style.css";
import tokens from "tickets-theme";

type Ccb = {
  context?: { botId?: string };
  panels: { register(id: string, mount: (root: HTMLElement) => () => void): void };
  host: { call(method: string, input: object): Promise<unknown> };
  /** The frame's per-device shell storage (panel-page.ts `ccb.storage`, shell/storage.ts), this plugin's namespace only. */
  storage?: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<unknown> };
  /** What the plugin's program part pushes (`ui.emit`; panel-page.ts `ccb.on`). */
  on?(name: string, handler: (data: unknown) => void): () => void;
  /** Asks the user on the app's approval sheet (panel-page.ts `ccb.requestApproval`). */
  requestApproval?(ask: { botId: string; command: string; folder: string; card?: string; detail?: string }): Promise<{ allowed?: boolean } | undefined>;
};

/** A live push as the program part sends it (`ui.emit("live", …)`): question `key` (`T-xx:n`) and its tail, or null to clear. */
export function readLive(data: unknown): { key: string; tail: LiveTail | null } | null {
  if (!data || typeof data !== "object") return null;
  const { key, tail } = data as Record<string, unknown>;
  if (typeof key !== "string" || !/^T-\d{1,9}:\d{1,3}$/.test(key)) return null;
  if (tail === null) return { key, tail: null };
  if (!tail || typeof tail !== "object") return null;
  const { lines, at, reading, best } = tail as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" ? value : null;
  if (!Array.isArray(lines) || !lines.every(line => typeof line === "string")) return null;
  return { key, tail: { lines: lines.slice(-50), at: text(at), reading: text(reading), best: text(best) } };
}

/** How long the first draw waits for the stored fold and place, so an open tree or another ticket does not flash first. */
const RAIL_WAIT_MS = 100;

/** What was last sent from a draft: sending the same text the same way again reuses its request id (no second ticket). */
type Request = { requestId: string; text: string; type: Ticket["type"]; parentId: string | null; origin: Origin | null; ask: boolean };
/** A text box's draft per ticket (null: a new ticket). `fork`: the question or section a sub-ticket would come from. */
type Draft = { text: string; type: Ticket["type"]; fork: Origin | null; request?: Request };

const asRow = (ticket: Ticket, queued = false): TicketRow => ({ ...ticket, state: ticketState(ticket), queued });

export function activate(ccb: Ccb) {
  ccb.panels.register(VIEW, root => {
    const botId = ccb.context?.botId ?? "";
    const call = (method: string, params: object = {}) => ccb.host.call(method, { botId, ...params });
    let capacity: TicketWorkerCapacity | null = null;
    let tickets: TicketRow[] = [], selected: string | null = null, topic: string | null = null;
    let narrow = innerWidth <= 840, focus = false, listing = true, collapsed = false, reading = false, showSolved = false;
    let loaded = false, busy = false, disposed = false, refreshing = false, refreshAgain = false;
    let reportTicket: string | null = null, reportSource: string | null | undefined, reportMarked = "";
    // What the drawn report was read from (report.html's text, or report.md with its card hashes); the cards read so far.
    let reportKey: string | null | undefined;
    const reportCards: CardCache = new Map();
    // Questions folded or unfolded against the default, answers shown in full, and open 「更早的 N 題」 (this mount only).
    const toggled = new Set<string>(), full = new Set<string>(), older = new Set<string>();
    const drafts = new Map<string | null, Draft>();
    const folds = new Set<string>();
    // Steps seen per question at the last draw (a new one pulses the progress dot), and each ticket's progress fold.
    const seen = new Map<string, number>();
    const progressFolds = progressMemory(ccb.storage, botId, () => { if (!disposed && loaded) draw(); }, () => tickets.map(row => row.id));
    // The live slot under an open question's steps, by `T-xx:n` (progress.ts `LiveTail`); a missing entry hides it. The
    // program part pushes it (`ui.emit("live", { key, tail })`), and the open card is patched in place, with no redraw.
    const live = new Map<string, LiveTail>();
    // The points read from every reading of a question's log (metrics.ts): each carries only the newest lines.
    const histories = new Map<string, History>();
    // The worker's own card for a ticket (`step … --card`, live-card.ts), fed every reading of its `--watch` source.
    const cards = new LiveCards(id => call("card", { id }) as Promise<{ path: string; at: string; html: string } | null>,
      () => themeOf(), () => { if (!disposed && loaded) draw(); });
    const same = (a: LiveTail | undefined, b: LiveTail) => !!a && a.at === b.at && a.reading === b.reading
      && a.best === b.best && a.approve === b.approve && a.error === b.error && a.lines.join("\n") === b.lines.join("\n");
    function setLive(key: string, tail: LiveTail | null) {
      if (tail && same(live.get(key), tail)) return;
      if (tail) {
        live.set(key, tail);
        histories.set(key, feed(histories.get(key) ?? null, tail.lines));
      } else {
        live.delete(key);
        histories.delete(key);
      }
      patchLive(qa, key, tail, histories.get(key) ?? null);
    }
    const stopLive = ccb.on?.("live", data => {
      const push = readLive(data);
      if (push && !disposed) setLive(push.key, push.tail);
    });
    const current = () => tickets.find(ticket => ticket.id === selected);
    // The shown ticket's `--watch` source (live.ts): read every 5 s while its questions are on screen, then drawn as a push
    // is. A host the user has not allowed yet shows an allow button in the slot (progress.ts `pg-allow`), never a sheet.
    const approvals = new Map<string, LiveReading>();
    const watchReadings = (readings: Record<string, LiveReading> | null) => {
      if (disposed || !readings || typeof readings !== "object") return;
      // A source two shown tickets watch carries its tail on one of them only (host.ts): the others take it from there.
      const tails = new Map(Object.values(readings).flatMap(one => one?.tail?.length ? [[one.source, one.tail] as const] : []));
      for (const [id, read] of Object.entries(readings)) {
        const reading = read.tail?.length || !tails.has(read.source) ? read : { ...read, tail: tails.get(read.source) };
        const watch = tickets.find(row => row.id === id)?.watch;
        if (!watch) continue;
        cards.push(id, reading);
        const key = id + ":" + watch.q;
        approvals.delete(key);
        if (reading.status === "approve" && reading.approval && ccb.requestApproval) {
          approvals.set(key, reading);
          setLive(key, { lines: [], at: null, approve: reading.approval.host });
        } else if (reading.progress || (reading.status === "error" && reading.error)) {
          // A failed read keeps what the last good read showed and says why the newest one failed.
          const last = live.get(key), error = reading.status === "error" ? reading.error : null;
          const at = reading.readAt === null ? last?.at ?? null : new Date(reading.readAt).toISOString();
          setLive(key, reading.progress ? { lines: reading.tail?.length ? reading.tail : reading.progress.lines, at, reading: reading.progress.detail, error }
            : { lines: last?.lines ?? [], at, reading: last?.reading ?? null, best: last?.best, error });
        }
      }
    };
    const visible = () => showSolved ? tickets : tickets.filter(ticket => ticket.state !== "已解");
    const draft = (): Draft => drafts.get(selected) ?? { text: "", type: current()?.type ?? TYPES[0], fork: null };
    // The fold and, per project, the last ticket, view, reading mode and scroll (memory.ts); a click, or any press, key, wheel or draft, before an answer wins.
    const rails = foldMemory(ccb.storage, () => { if (!disposed) { collapsed = true; if (loaded) draw(); } });
    const fold = (next: boolean) => { rails.fold(next, collapsed !== next); collapsed = next; };
    // `quote` was the first question's bubble; the questions now sit in the page and scroll with it.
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
    // One ticket is one report: the questions (Q1 is the ticket's text) with their one-line answers, then the report.
    const messages = el("div"), boardBox = el("section", "board"), qa = el("div", "qa"), rows = el("div", "qa-rows");
    const note = el("div", "bot-column"), progress = el("div", "note-by report-head"), report = el("div");
    messages.id = "messages";
    note.append(progress, report);
    boardBox.append(qa, note);
    messages.append(boardBox);

    // The panel sandbox blocks native form submission. Buttons and Enter share handlers.
    const composer = el("div"), form = el("div", "composer"), status = el("div"), tools = el("div", "tools");
    composer.id = "composer-slot";
    status.id = "notice";
    status.setAttribute("role", "status");
    // One text box: at the bottom for a new ticket, in the ask box under the questions while a ticket is open.
    const input = el("textarea");
    input.rows = 1;
    input.maxLength = TEXT_LIMIT;
    const send = button("", () => void submit(false), "send");
    send.append(svgIcon("arrowUp", 17));
    send.setAttribute("aria-label", "送出工單");
    const ask = el("div", "ask"), acts = el("span", "acts"), forkTag = el("div", "forktag");
    const again = button("再問", () => void submit(false), "abtn");
    again.prepend(svgIcon("arrowUp", 14));
    const branch = button("開子工單", () => void submit(true), "abtn");
    branch.prepend(svgIcon("fork", 14));
    acts.append(again, branch);
    ask.append(acts, forkTag);
    const dock = el("div");
    dock.hidden = true;
    qa.append(rows, ask, dock);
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
      messages.scrollTop = scroll.top = scroll.quote = 0;
    }

    /** Opens the stored place once: its ticket if it still exists, else that view's default. Returns whether one was stored. */
    function resume() {
      const at = saved; saved = null;
      if (!at) return false;
      focus = at.focus;
      if (at.id === null || !tickets.some(ticket => ticket.id === at.id)) choose(narrow || focus ? null : visible()[0]?.id ?? null, true);
      else { choose(at.id); reveal(); reading = at.reading; scroll.top = at.top; }
      return true;
    }

    function restoreScroll() {
      messages.scrollTop = scroll.top;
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
      // A menu shows it as a menuitemradio (`menu.ts`); the topic editor's dialog keeps the pressed state.
      item.setAttribute("aria-pressed", String(checked));
      item.dataset.checked = String(checked);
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
      send.disabled = again.disabled = branch.disabled = busy || !input.value.trim();
    }

    function forkWords(ticket: Ticket, origin: Origin) {
      if ("q" in origin) return { label: "Q" + origin.q, text: questionsOf(ticket)[origin.q - 1]?.text ?? "" };
      return { label: sectionLabel(origin.section), text: ticket.sections.find(row => row.id === origin.section)?.title ?? "" };
    }

    /** A ⑂ beside a question or in the section menu: the next 開子工單 records where it came from. */
    function fork(origin: Origin | null) {
      if (busy || !selected) return;
      menu.close();
      drafts.set(selected, { ...draft(), fork: origin });
      drawComposer();
      input.focus();
    }

    function drawComposer() {
      const data = draft(), ticket = current();
      // Moving the box drops its focus, so it moves only when the page changes between a ticket and a new one.
      const home = ticket ? ask : form;
      if (input.parentElement !== home) home.prepend(input);
      tools.replaceChildren();
      if (ticket) {
        const origin = data.fork, words = origin && forkWords(ticket, origin);
        input.placeholder = words ? "子工單的問題（從 " + words.label + " 分出，會有自己的報告）…"
          : ticket.state === "已解" ? "再問一題會重新開啟這張工單…" : "在這張工單再問一題…";
        input.setAttribute("aria-label", words ? "子工單的問題" : "在 " + ticket.id + " 再問一題");
        again.className = words ? "abtn" : "abtn pri";
        branch.className = words ? "abtn pri" : "abtn";
        again.title = "在這張工單再問一題，答案寫進這份報告" + (words ? "" : "（Enter）");
        branch.title = "另開子工單：新方向，有自己的一份報告" + (words ? "（Enter）" : "");
        forkTag.hidden = !words;
        forkTag.replaceChildren();
        if (words) {
          forkTag.append(svgIcon("fork", 13), "從 " + words.label + " 分出");
          if (words.text) forkTag.append(el("span", "clip", "「" + words.text + "」"));
          forkTag.append(icon("xmark", "不從這裡分出", () => fork(null)));
        }
      } else {
        input.placeholder = "寫下研究問題…";
        input.setAttribute("aria-label", "工單原文");
        send.title = "開新工單 · Enter 送出，Shift + Enter 換行";
        tools.append(picker("type", "工單類型", data.type, () => [
          heading("工單類型"), ...TYPES.map(type => option(type, type === data.type, () => {
            if (busy) return;
            drafts.set(selected, { ...draft(), type });
            drawComposer();
            input.focus();
          })),
        ]), gap(), send);
      }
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
        const parent = ticket.parentId, origin = ticket.origin;
        if (parent) {
          const where = !origin ? "" : "q" in origin ? "Q" + origin.q : sectionLabel(origin.section);
          const link = button("", () => open(parent), "parent");
          link.append(svgIcon("uturn", 13), el("b", "", parent));
          if (where) link.append("· " + where);
          link.title = (where ? "從 " + parent + " 的 " + where + " 分出來" : parent + " 的子工單") + " · 回到母工單";
          meta.append(link);
        }
        const type = el("span", "line type"), pair = el("span", "line topic-pair");
        type.append(el("span", "label", "類型"), ticket.type);
        const edit = button("", null, "topic");
        edit.append(el("span", "clip", ticket.topic), svgIcon("pencil"));
        pair.append(el("span", "label", "主題"), menu.attach(edit, "edit", "變更主題", () => topicEditor(ticket)));
        edit.title = "變更主題 · " + ticket.topic;
        meta.append(separator(), type, separator(), pair);
        header.append(meta, gap());
        // The state is derived; its menu explains the rules and marks the ticket 已解 or opens it again.
        const pick = button("", null, "statepick");
        pick.append(stateLabel(ticket.state, ticket.queued), svgIcon("chevronDown", 11));
        header.append(menu.attach(pick, "state", "狀態會自動判斷；點開可標為已解或重新開啟",
          () => stateItems(ticket, () => void solve(ticket.id), () => void reopen(ticket.id))));
        if (ticket.state === "待審視") {
          const quick = icon("checkCircle", "標為已解", () => void solve(ticket.id));
          quick.classList.add("solve");
          header.append(quick);
        } else if (ticket.state === "已解") header.append(icon("uturn", "重新開啟", () => void reopen(ticket.id)));
        header.append(separator());
        return;
      }
      header.append(gap());
    }

    function jump(section: string) {
      jumpTo(report.querySelector("iframe"), section);
    }

    function drawReportHead(ticket: TicketRow) {
      const title = el("span", "line report-title");
      title.append(svgIcon("doc", 14), "報告");
      progress.replaceChildren(title);
      const live = ticket.sections.filter(section => section.hash !== null);
      if (live.length) {
        const pick = button("", null, "secpick");
        pick.append(el("span", "sec", "§"), live.length + " 段", svgIcon("chevronDown", 11));
        progress.append(menu.attach(pick, "sections", "報告段落：點一下跳到該段，⑂ 從該段開子工單",
          () => sectionItems(ticket, id => { menu.close(); jump(id); }, fork)));
      }
      if (ticket.reportPath) {
        const latest = Math.max(0, ...ticket.sections.flatMap(section => section.log.map(entry => entry.q ?? 0)));
        progress.append(separator(), stamp(ticket.updatedAt, "更新於 "));
        if (latest) progress.append(el("span", "muted", " · Q" + latest));
      } else progress.append(el("span", "muted", "尚未產生"));
      // 報告更新中: a worker wrote a step for a question that is not answered yet.
      const working = questionsOf(ticket).find(question => !question.answer && stageOf(ticket, question) === 2);
      if (working && ticket.reportPath) {
        const update = el("span", "upd", "報告更新中 · Q" + working.n);
        update.prepend(svgIcon("refresh", 12));
        progress.append(separator(), update);
      }
      progress.append(gap());
      if (ticket.steps.length || ticket.assigned) {
        progress.append(menu.attach(icon("history", "工作紀錄"), "history", "工作紀錄", () => historyItems(ticket)));
      }
      if (ticket.reportPath) {
        progress.append(icon(reading ? "collapse" : "expand", reading ? "回到工單" : "展開閱讀報告", () => {
          reading = !reading;
          draw();
        }));
      }
    }

    function drawDetail(ticket: TicketRow) {
      qa.hidden = reading;
      const children = tickets.filter(row => row.parentId === ticket.id);
      const parent = ticket.parentId ? tickets.find(row => row.id === ticket.parentId) : undefined;
      // A card is shown while the question it was named for is open; its frame is moved across the draw, not reloaded.
      const card = ticket.card && questionsOf(ticket)[ticket.card.q - 1]?.answer === null ? ticket.card : null;
      cards.keep(new Set(card ? [ticket.id] : []));
      cards.park(dock);
      drawQa({
        box: rows, report: reportTicket === ticket.id ? reportSource : undefined, toggled, full, older,
        progress: progressFolds, seen, live: (id, n) => live.get(id + ":" + n) ?? null,
        history: (id, n) => histories.get(id + ":" + n) ?? null,
        card: (id, n) => card && id === ticket.id && n === card.q ? cards.slot(id, card) : null,
        redraw: draw, open, jump, fork,
        retry: (id, requestId) => void retry(id, requestId),
      }, ticket, children, parent);
      cards.place(rows);
      drawReportHead(ticket);
      boardBox.classList.toggle("has-report", !!ticket.reportPath);
      if (ticket.reportPath) {
        if (reportTicket !== ticket.id) {
          reportTicket = ticket.id;
          reportSource = reportKey = undefined;
          reportMarked = "";
          report.className = "frame";
          report.replaceChildren(el("p", "no-report", "正在載入報告…"));
        }
      } else {
        const first = questionsOf(ticket)[0]!;
        const message = questionDelivery(first) || (ticket.queued ? "已排入佇列。開始執行後，這裡會顯示進度。"
          : ticket.state === "已解" ? "這張工單沒有附上報告。" : "第一題答完後，報告會出現在這裡。");
        report.className = "no-report";
        report.replaceChildren(svgIcon("doc"), message);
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
        // Not kept for the next ticket: the answer's chips take their titles from this ticket's report only.
        reportSource = reportKey = undefined;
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
      composer.hidden = reading || !!ticket;
      if (listOnly) rail.append(status);
      else if (reading) main.append(status);
      else if (ticket) qa.append(status);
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
        const next = rows.map(row => asRow(row, !!row.assigned && queued.has(row.assigned.taskId)));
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
          const loaded = await loadReport(call, ticket.id, reportCards);
          if (disposed || reportTicket !== ticket.id) return;
          // Read the marks after the await: a poll may have brought a newer answer for this ticket meanwhile.
          const marks = reportMarks(current() ?? ticket), marked = JSON.stringify(marks), key = loaded?.key ?? null;
          if (key !== reportKey || marked !== reportMarked) {
            report.replaceChildren(loaded ? reportFrame(loaded.source, marks, loaded.srcdoc(marks)) : el("p", "no-report", "找不到已附上的報告。"));
            const titled = key !== reportKey;
            reportSource = loaded?.source ?? null;
            reportKey = key;
            reportMarked = marked;
            // Chips of sections the ticket does not track yet take their titles from this report.
            if (titled) draw();
          }
        } catch {
          if (!disposed && reportTicket === ticket.id && !report.querySelector("iframe")) {
            reportSource = reportKey = undefined;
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

    /** Puts a ticket the host returned in place of its row, keeping the queue mark. */
    function replace(ticket: Ticket) {
      tickets = tickets.map(row => row.id === ticket.id ? asRow(ticket, row.queued) : row);
    }

    function changeTopic(id: string, topic: string) {
      if (selected !== id) return;
      return mutate(async () => {
        const updated = await call("setTopic", { id, topic }) as Ticket;
        if (disposed) return;
        replace(updated);
        if (selected === id) { menu.close(); reveal(); }
        draw();
      }, "無法儲存主題。");
    }

    function solve(id: string) {
      return mutate(async () => {
        const ticket = await call("solve", { id }) as Ticket;
        if (disposed) return;
        menu.close();
        replace(ticket);
        status.textContent = id + " 已標為已解";
        draw();
      });
    }

    function reopen(id: string) {
      return mutate(async () => {
        const ticket = await call("reopen", { id }) as Ticket;
        if (disposed) return;
        menu.close();
        replace(ticket);
        status.textContent = id + " 重新開啟：回到待審視";
        draw();
      });
    }

    function retry(id: string, requestId?: string) {
      const row = current();
      const target = !row ? undefined : requestId === undefined ? row : row.questions.find(question => question.requestId === requestId);
      if (!row || row.id !== id || !target || target.delivery === "uncertain" || target.delivery === "sent") return;
      return mutate(async () => {
        const ticket = await call("retry", requestId === undefined ? { id } : { id, requestId }) as Ticket;
        if (disposed) return;
        replace(ticket);
        draw();
        const asked = questionsOf(ticket).find(question => requestId === undefined ? question.n === 1 : question.requestId === requestId);
        if (asked) {
          const problem = questionDelivery(asked);
          status.textContent = id + " Q" + asked.n + (problem ? "：" + problem : " 已送出");
        }
      }, "無法重新傳送。");
    }

    /**
     * Sends the text box: a new ticket (no ticket open), another question on the open ticket, or (`sub`) a sub-ticket of
     * it from the pending ⑂ origin. A sub-ticket keeps its parent's type and the page stays on the parent.
     */
    function submit(sub: boolean) {
      const ticket = current();
      if (!input.value.trim() || (selected && !ticket)) return;
      return mutate(async () => {
        const at = selected, data = draft(), text = input.value.trim();
        const asking = !!ticket && !sub;
        const wanted = {
          text, type: ticket ? ticket.type : data.type, parentId: ticket && sub ? ticket.id : null,
          origin: ticket && sub ? data.fork : null, ask: asking,
        };
        const prior = data.request, same = (row: Omit<Request, "requestId">) => JSON.stringify([row.text, row.type, row.parentId, row.origin, row.ask]);
        if (!prior || same(prior) !== same(wanted)) {
          data.request = { requestId: crypto.randomUUID(), ...wanted };
        }
        drafts.set(at, data);
        const request = data.request!;
        const result = await (asking
          ? call("ask", { question: { requestId: request.requestId, text: request.text, id: at } })
          : call("submit", { submission: {
            requestId: request.requestId, text: request.text, type: request.type, parentId: request.parentId, origin: request.origin,
          } })) as Ticket;
        if (disposed) return;
        drafts.delete(at);
        if (asking) replace(result);
        else if (!tickets.some(row => row.id === result.id)) tickets.push(asRow(result));
        if (selected === at) {
          input.value = "";
          if (!at) choose(result.id);
          else if (!asking) folds.delete(at);
          reveal();
          const first = questionsOf(result).at(asking ? -1 : 0)!, problem = questionDelivery(first);
          status.textContent = asking ? (problem ? result.id + " Q" + first.n + "：" + problem : "")
            : result.id + (problem ? " 已儲存，" + problem : " 已送出");
        }
        draw();
      });
    }

    for (const type of ["pointerdown", "keydown", "wheel"]) shell.addEventListener(type, () => { if (loaded) navigated = true; }, true);
    // Only a scroll the user makes moves the kept offsets: a hidden or redrawn panel reads 0 and must not store that.
    messages.onscroll = () => { scroll.top = messages.scrollTop; place.remember(); };
    input.oninput = () => { drafts.set(selected, { ...draft(), text: input.value }); resizeInput(); };
    input.onkeydown = event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        void submit(!!current() && !!draft().fork);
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
    const stopWatch = typeof IntersectionObserver === "function"
      ? liveTickets(call, qa, () => { const ticket = current(); return ticket?.watch ? [ticket.id] : []; }, watchReadings)
      : () => {};
    qa.addEventListener("pg-allow", event => {
      const reading = approvals.get((event as CustomEvent<string>).detail);
      if (reading && ccb.requestApproval) void allowHost(ccb.requestApproval.bind(ccb), botId, reading).catch(() => false);
    });
    draw();
    void refresh();
    // Each tick also moves 「N 分鐘前」 and the time left on, so a page between two steps still shows it is live.
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      tickProgress(qa);
      if (!refreshing) void refresh();
    }, 2500);
    // Back from a hidden window or tab: read at once rather than on the next tick.
    const shown = () => { if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", shown);
    // The app's theme switches <html data-theme> (panel-page.ts): the cards get it with their last data and draw again.
    const themes = new MutationObserver(() => cards.repaint());
    themes.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      place.close();
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", shown);
      stopLive?.();
      stopWatch();
      themes.disconnect();
      cards.dispose();
      window.removeEventListener("resize", resize);
      menu.dispose();
      root.replaceChildren();
    };
  });
}
