import type { TicketWorkerCapacity } from "../../../plugin-sdk/research-tickets";
import type { Origin, Ticket } from "../../../plugin-sdk/tickets/store";
import { TEXT_LIMIT, TITLE_LIMIT, TYPES, VIEW, sectionLabel, shownTitle, ticketState } from "../../../plugin-sdk/tickets/model";
import { menus } from "./menu";
import { isComposingEnter } from "../../../plugin-sdk/ime";
import { type Place, draftMemory, foldMemory, placeMemory, progressMemory } from "./memory";
import { tickProgress } from "./progress";
import { liveView } from "./live-view";
import { type ReportView, reportFrame, watchReport } from "./report-frame";
import { type CardCache, loadReport } from "./report-md-frame";
import { button, chatLabel, divider, el, gap, heading, icon, ident, separator, stamp, svgIcon } from "./dom";
import { askedQuestions, drawQa, questionDelivery, questionsOf, reportMarks, sectionItems, stageOf, stateItems } from "./qa";
import type { PageInfo, PagePart } from "../../../plugin-sdk/tickets/page";
import { type Item, type ReplyRef, type Viewing, chatJump, filedText, hasPath, ownRow, partDetail, pathRow, pickView, reportItems, summary, underWay, writingLine } from "./page";
import { type TicketRow, board, capacityItems, groupOf, historyItems, stateList, titleOf, topicCounts, tree } from "./views";
import css from "./style.css";
import tokens from "tickets-theme";

type Ccb = {
  context?: { botId?: string };
  panels: { register(id: string, mount: (root: HTMLElement) => () => void): void };
  host: { call(method: string, input: object): Promise<unknown> };
  /** Botling's own commands (panel-page.ts): here botling.openChat(botId, messageId). */
  commands?: { execute(id: string, ...args: string[]): void };
  /** The frame's per-device shell storage (panel-page.ts `ccb.storage`, shell/storage.ts), this plugin's namespace only. */
  storage?: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<unknown> };
  /** What the plugin's program part pushes (`ui.emit`; panel-page.ts `ccb.on`). */
  on?(name: string, handler: (data: unknown) => void): () => void;
  /** Asks the user on the app's approval sheet (panel-page.ts `ccb.requestApproval`). */
  requestApproval?(ask: { botId: string; command: string; folder: string; card?: string; detail?: string }): Promise<{ allowed?: boolean } | undefined>;
};

/** How long the first draw waits for the stored fold and place, so an open tree or another ticket does not flash first. */
const RAIL_WAIT_MS = 100;

/** What was last sent from a draft: sending the same text the same way again reuses its request id (no second ticket). */
type Request = { requestId: string; text: string; type: Ticket["type"]; parentId: string | null; origin: Origin | null; ask: boolean };
/** A text box's draft per ticket (null: a new ticket). `fork`: the question or section a sub-ticket would come from. */
type Draft = { text: string; type: Ticket["type"]; fork: Origin | null; request?: Request };

/** A stored draft as this panel writes it, or null. */
function readDraft(value: unknown): Draft | null {
  const raw = value as Partial<Draft> | null;
  if (!raw || typeof raw.text !== "string" || !raw.text || !TYPES.includes(raw.type!)) return null;
  return { text: raw.text.slice(0, TEXT_LIMIT), type: raw.type!, fork: raw.fork ?? null, ...(typeof raw.request?.requestId === "string" ? { request: raw.request } : {}) };
}

const asRow = (ticket: Ticket & { page?: PageInfo; focus?: boolean }, queued = false): TicketRow => ({ ...ticket, state: ticketState(ticket), queued });

export function activate(ccb: Ccb) {
  ccb.panels.register(VIEW, root => {
    const botId = ccb.context?.botId ?? "";
    const call = (method: string, params: object = {}) => ccb.host.call(method, { botId, ...params });
    let capacity: TicketWorkerCapacity | null = null;
    let tickets: TicketRow[] = [], selected: string | null = null, topic: string | null = null;
    let narrow = innerWidth <= 840, focus = false, listing = true, collapsed = false, reading = false, showSolved = true;
    // The list by state (as the chat pane) or the question tree by topic; 有結論 shown in the board is its own choice.
    let byTopic = false, boardSolved = false;
    // What the report area shows instead of the attached report, the full report being chosen, and rows opened.
    let merging = false, wanted: string | null = null, viewing: Viewing | null = null, picking = false, adding: string[] = [], toJump = "";
    const unticked = new Set<string>(), pathToggled = new Set<string>(), partTickets = new Map<string, Ticket | null>();
    let loaded = false, busy = false, disposed = false, refreshing = false, refreshAgain = false;
    let reportTicket: string | null = null, reportFrom = "", reportSource: string | null | undefined, reportMarked = "";
    // What the drawn report was read from (report.html's text, or report.md with its card hashes); the cards read so far.
    let reportKey: string | null | undefined;
    // Card files by the report they belong to (`from`): two reports may both have a `progress.html`.
    const cards = new Map<string, CardCache>();
    // Questions folded or unfolded against the default, answers shown in full, and open 「更早的 N 題」 (this mount only).
    const toggled = new Set<string>(), full = new Set<string>(), older = new Set<string>();
    const drafts = new Map<string | null, Draft>();
    const folds = new Set<string>();
    // Steps seen per question at the last draw (a new one pulses the progress dot), and each ticket's progress fold.
    const seen = new Map<string, number>();
    const progressFolds = progressMemory(ccb.storage, botId, () => { if (!disposed && loaded) draw(); }, () => tickets.map(row => row.id));
    const current = () => tickets.find(ticket => ticket.id === selected);
    const visible = () => focus ? tickets.filter(ticket => boardSolved || ticket.state !== "已解")
      : showSolved ? tickets : tickets.filter(ticket => groupOf(ticket) !== "done");
    // What was typed and not sent, also before this mount (memory.ts): the app removes the panel on every tab switch.
    const unsent = draftMemory(ccb.storage, botId, drafts, readDraft, () => {
      if (disposed) return;
      if (loaded && !busy) dropSent(); // the list answered first
      if (drafts.has(selected) || !unsent.stored(selected)) return;
      input.value = draft().text;
      if (loaded) draw();
    });
    const draft = (): Draft => drafts.get(selected) ?? unsent.stored(selected) ?? { text: "", type: current()?.type ?? TYPES[0], fork: null };
    const setDraft = (data: Draft) => { drafts.set(selected, data); unsent.save(); };
    // A draft whose send the panel never heard back from (it was removed first) is dropped once its request is a ticket's.
    const dropSent = () => {
      for (const ticket of tickets) for (const id of [null, ticket.id, ticket.parentId]) {
        const data = drafts.get(id) ?? unsent.stored(id), request = data?.request;
        if (!request || data.text.trim() !== request.text) continue;
        if (![ticket.requestId, ...ticket.questions.map(question => question.requestId)].includes(request.requestId)) continue;
        unsent.forget(id);
        if (id === selected) input.value = "";
      }
    };
    // The fold and, per project, the last ticket, view, reading mode and scroll (memory.ts); a click, or any press, key, wheel or draft, before an answer wins.
    const rails = foldMemory(ccb.storage, () => { if (!disposed) { collapsed = true; if (loaded) draw(); } });
    const fold = (next: boolean) => { rails.fold(next, collapsed !== next); collapsed = next; };
    // `quote` was the first question's bubble; the questions now sit in the page and scroll with it.
    const scroll = { top: 0, quote: 0 };
    let navigated = false, saved: Place | null = null;
    // A stored scroll offset still to reach (restoreScroll), and the shown report frame's sizing and jumps.
    let restoring: number | null = null, view: ReportView | null = null;
    const place = placeMemory(ccb.storage, botId, () => ({ id: selected, focus, reading, top: Math.round(scroll.top), quote: Math.round(scroll.quote), ...(byTopic ? { byTopic: true as const } : {}) }));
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
    const note = el("div", "bot-column"), progress = el("div", "note-by report-head"), report = el("div"), making = el("div", "making");
    // Above the questions: the conclusion and how the ticket got there; below them: the merged tickets.
    const top = el("div", "page-top"), parts = el("div", "path");
    messages.id = "messages";
    note.append(progress, making, report);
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
    qa.append(top, rows, parts);
    // The live slots, the --watch readings and the worker's own card of the shown ticket (live-view.ts).
    const lives = liveView({
      botId, qa, call, on: ccb.on?.bind(ccb), requestApproval: ccb.requestApproval?.bind(ccb),
      ticket: id => tickets.find(row => row.id === id), redraw: () => { if (loaded) draw(); },
      watched: () => { const ticket = current(); return ticket?.watch?.length ? [ticket.id] : []; },
    });
    form.append(input, tools);
    composer.append(form, ask);
    main.append(header, lanes, empty, messages, composer);
    shell.append(rail, main);
    const menu = menus(shell);
    root.replaceChildren(el("style", "", tokens + css), shell);

    function choose(id: string | null, asList = false) {
      if (loaded) navigated = true;
      menu.close();
      selected = id;
      viewing = null;
      picking = false;
      adding = [];
      unticked.clear();
      toJump = "";
      listing = asList;
      reading = false;
      input.value = draft().text;
      status.textContent = "";
      messages.scrollTop = scroll.top = scroll.quote = 0;
      restoring = null;
    }

    /** Opens the stored place once: its ticket if it still exists, else that view's default. Returns whether one was stored. */
    function resume() {
      const at = saved; saved = null;
      if (!at) return false;
      focus = at.focus;
      byTopic = !!at.byTopic;
      if (at.id === null || !tickets.some(ticket => ticket.id === at.id)) choose(narrow || focus ? null : visible()[0]?.id ?? null, true);
      else { choose(at.id); reveal(); reading = at.reading; scroll.top = at.top; }
      return true;
    }

    function restoreScroll() {
      messages.scrollTop = scroll.top;
      // Taken again each time the report's frame grows, until the user scrolls, presses or picks something.
      restoring = scroll.top || null;
      list.querySelector("[aria-current=true]")?.scrollIntoView?.({ block: "nearest" });
    }

    function reveal() {
      const ticket = current();
      if (!ticket) return;
      if (ticket.state === "已解" && focus) boardSolved = true;
      else if (ticket.state === "已解") showSolved = true;
      if (groupOf(ticket) === "done") showSolved = true;
      folds.delete("state:" + groupOf(ticket));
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

    /** A reply's line in chat. */
    const jumpChat = (to: ReplyRef) => ccb.commands?.execute("botling.openChat", to.bot, to.reply);

    function forkWords(ticket: Ticket, origin: Origin) {
      if ("q" in origin) return { label: "Q" + origin.q, text: questionsOf(ticket)[origin.q - 1]?.text ?? "" };
      return { label: sectionLabel(origin.section), text: ticket.sections.find(row => row.id === origin.section)?.title ?? "" };
    }

    /** A ⑂ beside a question or in the section menu: the next 開子工單 records where it came from. */
    function fork(origin: Origin | null) {
      if (busy || !selected) return;
      menu.close();
      setDraft({ ...draft(), fork: origin });
      drawComposer();
      input.focus();
    }

    function drawComposer() {
      const data = draft(), ticket = current();
      // Moving the box drops its focus, so it moves only when the page changes between a ticket and a new one.
      const home = ticket ? ask : form;
      if (input.parentElement !== home) home.prepend(input);
      ask.hidden = !ticket;
      form.hidden = !!ticket;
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
            setDraft({ ...draft(), type });
            drawComposer();
            input.focus();
          })),
        ]), gap(), send);
      }
      resizeInput();
    }

    function toggleSolved() {
      if (focus) boardSolved = !boardSolved;
      else showSolved = !showSolved;
      if (current() && !visible().includes(current()!)) choose(visible()[0]?.id ?? null, listing);
      draw();
      void refresh();
    }

    function setFilter(name: string | null) {
      topic = name;
      if (topic) {
        folds.delete("topic:" + topic);
        for (const state of ["open", "waiting", "done"]) folds.delete("state:" + state);
        if (!narrow && current()?.topic !== topic) return open(visible().find(row => row.topic === name)!.id);
      }
      draw();
    }

    function drawControls(target: HTMLElement, rows: TicketRow[]) {
      function view(board: boolean, topics: boolean) {
        focus = board;
        byTopic = topics;
        topic = null;
        choose(board || narrow ? null : visible()[0]?.id ?? null, true);
        draw();
        void refresh();
      }
      const name = focus ? "未解聚焦" : byTopic ? "問題樹" : "依狀態";
      const switcher = picker("view", "切換檢視", name, () => [
        option("依狀態", !focus && !byTopic, () => view(false, false)), option("問題樹", !focus && byTopic, () => view(false, true)),
        option("未解聚焦", focus, () => view(true, byTopic)),
      ]);
      switcher.prepend(svgIcon(focus ? "grid" : byTopic ? "workflow" : "queue", 16));
      const count = tickets.filter(row => groupOf(row) !== "done").length;
      target.replaceChildren(switcher, el("span", "amount", count + " 未解"), gap());
      if (!focus) {
        const control = icon("sliders", "依主題篩選");
        control.classList.toggle("on", !!topic);
        target.append(menu.attach(control, "filter", control.title, () => [
          heading("主題篩選"), option("全部主題", !topic, () => setFilter(null)), divider(),
          ...Array.from(topicCounts(rows), ([name, n]) => option(name + "　" + n, name === topic, () => setFilter(name))),
        ]));
      }
      const shown = focus ? boardSolved : showSolved, what = focus ? "已解" : "有結論";
      const solved = icon(shown ? "eyeSlash" : "checkCircle", (shown ? "隱藏" : "顯示") + what + "工單", toggleSolved);
      solved.setAttribute("aria-pressed", String(shown));
      solved.classList.toggle("on", shown && focus);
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
        if (event.key === "Enter" && !isComposingEnter(event)) {
          event.preventDefault();
          save();
        }
      };
      editor.append(field, icon("check", "儲存主題", save), icon("xmark", "取消", menu.close));
      return [heading("變更 " + ticket.id + " 的主題"), editor, divider(),
        ...Array.from(topicCounts(tickets).keys(), name => option(name, name === ticket.topic, () => void changeTopic(ticket.id, name)))];
    }

    /** The ticket's short title (the model's, or the question's words until it has one); the user's own replaces it for good. */
    function titleEditor(ticket: Ticket) {
      const editor = el("div", "line topic-editor");
      const field = el("input");
      field.setAttribute("aria-label", "工單標題");
      field.value = shownTitle(ticket).slice(0, TITLE_LIMIT);
      field.maxLength = TITLE_LIMIT;
      function save() {
        if (field.value.trim()) void changeTitle(ticket.id, field.value.trim());
        else field.focus();
      }
      field.onkeydown = event => {
        if (event.key === "Enter" && !isComposingEnter(event)) {
          event.preventDefault();
          save();
        }
      };
      editor.append(field, icon("check", "儲存標題", save), icon("xmark", "取消", menu.close));
      return [heading("變更 " + ticket.id + " 的標題"), editor, el("p", "caption", "原本的問題：" + (ticket.text.length > 200 ? ticket.text.slice(0, 200) + "…" : ticket.text))];
    }

    /** ⋯: the type, the topic, and (a list of its own) taking another ticket into this one. */
    function moreItems(ticket: TicketRow, pickMerge: () => void) {
      if (!merging) {
        const merge = button("把另一張工單併進來", pickMerge, "topic-choice merge-in");
        return [heading("類型 · " + ticket.type), ...topicEditor(ticket), divider(), merge];
      }
      return [heading("併進 " + ticket.id), ...tickets.filter(row => row.id !== ticket.id && row.parentId !== ticket.id).map(row => {
        const item = button("", () => { menu.close(); void mergeIn(ticket.id, row.id); }, "topic-choice merge-in");
        item.append(ident(row), el("span", "clip", titleOf(row)));
        item.title = row.id + " 併進 " + ticket.id + "：它的問題、回答和報告收在 " + ticket.id + " 底下，清單上不再單獨列出";
        return item;
      })];
    }

    /** The ⋯ button: it always opens on the type and topic; the merge list reopens it. */
    function moreButton(ticket: TicketRow) {
      const node: HTMLButtonElement = menu.attach(icon("more", "類型、主題與合併"), "edit", "類型、主題與合併", () => moreItems(ticket, () => {
        menu.close();
        merging = true;
        show.call(node, new MouseEvent("click") as PointerEvent);
      }));
      const show = node.onclick!, keys = node.onkeydown!;
      node.onclick = event => { merging = false; show.call(node, event); };
      node.onkeydown = event => { merging = false; keys.call(node, event); };
      return node;
    }

    function drawHeader(ticket?: TicketRow) {
      header.replaceChildren();
      if (tickets.length) {
        if (narrow || focus) header.append(icon("chevronLeft", "返回工單列表", () => { choose(null, true); draw(); }));
        else header.append(icon("sidebarLeft", collapsed || reading ? "展開工單列表" : "收合工單列表", () => {
          fold(!collapsed && !reading);
          reading = false;
          draw();
        }));
      }
      if (!ticket) header.append(el("strong", "", "研究工單"));
      else {
        const meta = el("div", "meta");
        meta.append(ident(ticket));
        const name = button("", null, "topic title-edit");
        name.append(el("span", "clip", titleOf(ticket)), svgIcon("pencil"));
        meta.append(menu.attach(name, "rename", "變更標題", () => titleEditor(ticket)));
        name.title = "變更標題 · " + titleOf(ticket) + (ticket.title ? "\n原本的問題：" + ticket.text : "");
        const parent = ticket.parentId, origin = ticket.origin;
        if (parent) {
          const where = !origin ? "" : "q" in origin ? "Q" + origin.q : sectionLabel(origin.section);
          const link = button("", () => open(parent), "parent");
          link.append(svgIcon("uturn", 13), el("b", "", parent));
          if (where) link.append("· " + where);
          link.title = (where ? "從 " + parent + " 的 " + where + " 分出來" : parent + " 的子工單") + " · 回到母工單";
          meta.append(link);
        }
        header.append(meta, gap());
        // The state is derived, as in the chat pane; its menu explains the research rules and marks 已解 or reopens.
        const pick = button("", null, "statepick");
        pick.append(chatLabel(groupOf(ticket), ticket.queued), svgIcon("chevronDown", 11));
        header.append(menu.attach(pick, "state", "狀態會自動判斷；點開可標為已解或重新開啟",
          () => stateItems(ticket, () => void solve(ticket.id), () => void reopen(ticket.id), ticket.page?.made)));
        if (groupOf(ticket) === "waiting") {
          const quick = icon("checkCircle", "標為已解", () => void solve(ticket.id));
          quick.classList.add("solve");
          header.append(quick);
        } else if (ticket.state === "已解") header.append(icon("uturn", "重新開啟", () => void reopen(ticket.id)));
        if (ticket.page?.reply) header.append(chatJump(ticket.page.reply, jumpChat));
        header.append(moreButton(ticket));
        header.append(separator());
        return;
      }
      header.append(gap());
    }

    /** A cited section: in the drawn report, or (a merged ticket keeps its own behind its row) once that one is shown. */
    function jump(section: string) {
      restoring = null;
      const ticket = current();
      if (report.querySelector("iframe") && (!viewing || (ticket && viewing.from === ownReport(ticket)?.from))) return view?.jump(section);
      toJump = section;
      if (ticket?.page) show(ownReport(ticket) ?? { from: "", label: "報告" });
    }

    function show(next: Viewing | null) {
      viewing = next;
      picking = false;
      draw();
      report.scrollIntoView?.({ block: "nearest" });
      void refresh();
    }

    /** The ticket's own report: the attached one, or, once that is a full report, the last one kept from before. */
    function ownReport(ticket: TicketRow): Viewing | null {
      const label = (ticket.page?.own.title ?? "原本") + "的報告";
      if (!ticket.page?.full) return ticket.reportPath ? { from: "", label } : null;
      const kept = ticket.page.versions.find(version => !version.full);
      return kept ? { from: "version:" + kept.name, label } : null;
    }

    /** The attached report stays behind the rows while merged tickets have no report of them all together. */
    const apart = (ticket: TicketRow) => !!ticket.page && hasPath(ticket.page) && !ticket.page.full;
    /** What the report area draws: `from` as the host takes it, or null for no report. */
    const shownFrom = (ticket: TicketRow) => picking ? null : viewing ? viewing.from : ticket.reportPath && !apart(ticket) ? "" : null;

    /** The report's frame, as tall as its content (report-frame.ts `watchReport`): the page is the one scroll area. */
    function showFrame(frame: HTMLIFrameElement) {
      view?.stop();
      // A redrawn report (a new answer's marks) starts as tall as the one it replaces: the page keeps the reader's place.
      const old = report.querySelector("iframe")?.style.height;
      if (old) frame.style.height = old;
      view = watchReport(frame, messages, () => { if (restoring !== null) messages.scrollTop = restoring; });
      report.replaceChildren(frame);
    }

    const versionItems = (ticket: TicketRow) => [heading("舊版本 · " + ticket.id), ...ticket.page!.versions.map(version => {
      const when = new Date(version.at).toLocaleString();
      return option((version.full ? "完整報告 · " : "報告 · ") + when, viewing?.from === "version:" + version.name,
        () => show({ from: "version:" + version.name, label: "舊版本 · " + when }));
    })];

    function pick() {
      picking = true;
      viewing = null;
      reading = false;
      draw();
    }

    function drawReportHead(ticket: TicketRow) {
      const page = ticket.page, from = shownFrom(ticket);
      const title = el("span", "line report-title");
      title.append(svgIcon("doc", 14), viewing ? viewing.label : page?.full || picking || (page && apart(ticket)) ? "完整報告" : "報告");
      progress.replaceChildren(title);
      const live = ticket.sections.filter(section => section.hash !== null);
      if (live.length && from === "") {
        const pick = button("", null, "secpick");
        pick.append(el("span", "sec", "§"), live.length + " 段", svgIcon("chevronDown", 11));
        progress.append(menu.attach(pick, "sections", "報告段落：點一下跳到該段，⑂ 從該段開子工單",
          () => sectionItems(ticket, id => { menu.close(); jump(id); }, fork)));
      }
      if (from === "") {
        const latest = Math.max(0, ...ticket.sections.flatMap(section => section.log.map(entry => entry.q ?? 0)));
        progress.append(separator(), stamp(ticket.updatedAt, "更新於 "));
        if (latest) progress.append(el("span", "muted", " · Q" + latest));
        if (page?.outdated) progress.append(el("span", "old-note", "比結論舊"));
      } else if (!ticket.reportPath && !viewing) progress.append(el("span", "muted", "尚未產生"));
      // 報告更新中: a worker wrote a step for a question that is not answered yet.
      const working = questionsOf(ticket).find(question => !question.answer && stageOf(ticket, question) === 2);
      if (working && ticket.reportPath && from === "") {
        const update = el("span", "upd", "報告更新中 · Q" + working.n);
        update.prepend(svgIcon("refresh", 12));
        progress.append(separator(), update);
      }
      progress.append(gap());
      if (viewing) progress.append(icon("xmark", "關掉這一份，回到現在的報告", () => { reading = false; show(null); }));
      if (page?.versions.length && !picking) {
        const older = button("", null, "secpick");
        older.append("舊版本 " + page.versions.length, svgIcon("chevronDown", 11));
        progress.append(menu.attach(older, "versions", "舊版本", () => versionItems(ticket)));
      }
      if (page && !picking && !underWay(page.writing) && from !== null) progress.append(button("做完整報告", pick, "make"));
      if (ticket.steps.length || ticket.assigned) {
        progress.append(menu.attach(icon("history", "工作紀錄"), "history", "工作紀錄", () => historyItems(ticket)));
      }
      if (from !== null) {
        progress.append(icon(reading ? "collapse" : "expand", reading ? "回到工單" : "展開閱讀報告", () => {
          reading = !reading;
          draw();
        }));
      }
    }

    /** Above the report: choosing what goes into a full report, or its progress while it is written. */
    function drawMaking(ticket: TicketRow) {
      const page = ticket.page;
      if (page && picking) {
        const others = adding.flatMap(id => {
          const row = tickets.find(each => each.id === id);
          return row ? [{ id, title: titleOf(row), conclusion: row.page?.conclusion ?? null }] : [];
        });
        const items = reportItems(ticket, page, others);
        const add = button("＋ 加別張工單", null, "link add-ticket");
        menu.attach(add, "add", "加別張工單進同一份報告", () => tickets.filter(row => row.id !== ticket.id)
          .map(row => option(row.id + " " + titleOf(row), adding.includes(row.id), () => {
            adding = adding.includes(row.id) ? adding.filter(id => id !== row.id) : [...adding, row.id];
            draw();
          })));
        making.replaceChildren(...pickView(items, unticked, key => { if (!unticked.delete(key)) unticked.add(key); draw(); }, add,
          () => void writeReport(ticket, items), () => { picking = false; draw(); }));
      } else if (page?.writing) making.replaceChildren(writingLine(ticket, page.writing, () => void dismissReport(ticket.id)));
      else making.replaceChildren();
    }

    function writeReport(ticket: TicketRow, items: Item[]) {
      const words = ({ name, text, said = text }: Item) => name + (said ? "（" + said.slice(0, 80) + "）" : "");
      const include = items.filter(item => !unticked.has(item.key)).map(words);
      const exclude = items.filter(item => unticked.has(item.key)).map(words);
      const others = adding;
      return mutate(async () => {
        await call("writeReport", { id: ticket.id, requestId: crypto.randomUUID(), others, include, exclude });
        if (selected === ticket.id) picking = false;
      }, "無法要求完整報告。");
    }

    const dismissReport = (id: string) => mutate(() => call("dismissReport", { id }) as Promise<void>);
    const mergeIn = (id: string, source: string) => mutate(async () => {
      const { undo } = await call("merge", { id, source }) as { undo: number };
      partTickets.clear();
      status.replaceChildren(source + " 已併進 " + id, icon("uturn", "復原這次合併", () => void unmerge(source, undo)));
    }, "無法合併。");
    const unmerge = (source: string, undo: number) => mutate(async () => {
      await call("unmerge", { undo });
      partTickets.clear();
      status.textContent = source + " 已分開";
    }, "併單之後工單又改過，沒辦法復原這次合併。");

    function loadPart(ticket: TicketRow, part: PagePart, index: number) {
      const key = ticket.id + ":" + index + ":" + part.id;
      if (partTickets.has(key)) return partTickets.get(key);
      partTickets.set(key, undefined as unknown as Ticket | null);
      void call("part", { id: ticket.id, index }).then(found => {
        partTickets.set(key, found as Ticket | null);
        if (!disposed) draw();
      }, () => { partTickets.delete(key); });
      return undefined;
    }

    /** The conclusion, what is unresolved and the rows of how the ticket got there. */
    function drawPath(ticket: TicketRow) {
      const page = ticket.page;
      if (!page) {
        top.replaceChildren();
        parts.replaceChildren();
        rows.hidden = false;
        return;
      }
      const opened = (key: string, byDefault: boolean) => pathToggled.has(ticket.id + ":" + key) !== byDefault;
      const flip = (key: string) => () => {
        const at = ticket.id + ":" + key;
        if (!pathToggled.delete(at)) pathToggled.add(at);
        draw();
      };
      const ownOpen = opened("own", !hasPath(page) || askedQuestions(ticket, page.made).some(question => !question.answer));
      const kept = ownReport(ticket);
      top.replaceChildren(...summary(ticket, page, words => { input.value = words; setDraft({ ...draft(), text: words }); resizeInput(); input.focus(); }),
        el("h2", "section-head", "怎麼走到這裡"),
        ...page.filed.map(filed => {
          const row = pathRow({ key: "filed:" + filed.reply, name: "之後收進來", text: filedText(filed, page.conclusion), report: null, fresh: true,
            expanded: false, toggle: () => jumpChat(filed) });
          row.lastElementChild!.replaceWith(chatJump(filed, jumpChat));
          return row;
        }),
        ownRow(ticket, page, ownOpen, flip("own"), hasPath(page) && kept ? () => show(kept) : null));
      rows.hidden = !ownOpen;
      parts.replaceChildren(...page.parts.flatMap((part, index) => {
        const key = "part:" + index, expanded = opened(key, false);
        const row = pathRow({ key, name: part.title, text: part.conclusion ?? "", expanded, toggle: flip(key),
          report: part.report ? () => show({ from: key, label: part.id + " " + part.title }) : null });
        row.title = part.id + " " + part.title + (part.conclusion ? "\n" + part.conclusion : "");
        return expanded ? [row, partDetail(part, loadPart(ticket, part, index), jumpChat)] : [row];
      }));
    }

    function drawDetail(ticket: TicketRow) {
      qa.hidden = reading;
      const children = tickets.filter(row => row.parentId === ticket.id);
      const parent = ticket.parentId ? tickets.find(row => row.id === ticket.parentId) : undefined;
      drawPath(ticket);
      lives.draw(ticket, parts => drawQa({
        box: rows, report: reportTicket === ticket.id ? reportSource : undefined, toggled, full, older,
        progress: progressFolds, seen, ...parts, redraw: draw, open, jump, fork,
        retry: (id, requestId) => void retry(id, requestId),
        made: !!ticket.page?.made, none: ticket.page?.reply ? chatJump(ticket.page.reply, jumpChat) : null,
      }, ticket, children, parent));
      drawReportHead(ticket);
      drawMaking(ticket);
      const from = shownFrom(ticket);
      boardBox.classList.toggle("has-report", from !== null);
      if (from !== null) {
        if (reportTicket !== ticket.id || reportFrom !== from) {
          reportTicket = ticket.id;
          reportFrom = from;
          reportSource = reportKey = undefined;
          reportMarked = "";
          report.className = "frame";
          report.replaceChildren(el("p", "no-report", "正在載入報告…"));
        }
        return;
      }
      reportTicket = null;
      reportSource = reportKey = undefined;
      reading = false;
      view?.stop();
      if (picking) return report.replaceChildren();
      const first = askedQuestions(ticket, ticket.page?.made)[0];
      report.className = "no-report";
      if (apart(ticket)) {
        const writing = underWay(ticket.page!.writing);
        report.replaceChildren(svgIcon("doc"), writing ? "寫好後會顯示在這裡。" : "還沒有合起來的報告",
          ...(writing ? [] : [button("做完整報告", pick, "make go")]));
        return;
      }
      const message = (first && questionDelivery(first)) || (ticket.queued ? "已排入佇列。開始執行後，這裡會顯示進度。"
        : ticket.state === "已解" ? "這張工單沒有附上報告。" : first ? "第一題答完後，報告會出現在這裡。" : "還沒有報告。");
      report.replaceChildren(svgIcon("doc"), message,
        ...(ticket.page && !first && !underWay(ticket.page.writing) ? [button("做完整報告", pick, "make go")] : []));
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
      if (!ticket) {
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
        if (rows.length) list.replaceChildren(byTopic ? tree(rows, tickets, selected, open, folds, topic, draw)
          : stateList(rows, selected, open, folds, topic, draw));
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
      if (!lanes.hidden) lanes.replaceChildren(board(rows, open, boardSolved));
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
          call("list") as Promise<(Ticket & { page?: PageInfo; focus?: boolean })[]>,
          (call("workerCapacity") as Promise<TicketWorkerCapacity>).catch(() => null),
          loaded || railReady,
        ]);
        wanted = rows.find(row => row.focus)?.id ?? wanted;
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
          if (!busy) dropSent();
          draw();
          if (resumed) restoreScroll();
        }
        // The chat pane's arrow named one ticket (said once by the host).
        if (wanted && !busy) {
          const id = wanted;
          wanted = null;
          focus = false;
          open(id);
        }
        const ticket = current();
        if (!ticket) return;
        const from = shownFrom(ticket);
        if (from === null) return;
        try {
          let cache = cards.get(ticket.id + "@" + from);
          if (!cache) cards.set(ticket.id + "@" + from, cache = new Map());
          const where = from ? { from } : {};
          const loaded = await loadReport((method, input) => call(method, { ...input, ...where }), ticket.id, cache);
          if (disposed || reportTicket !== ticket.id || reportFrom !== from) return;
          // Read the marks after the await: a poll may have brought a newer answer for this ticket meanwhile.
          // Another report than the attached one carries none of the ticket's marks.
          const marks = reportMarks(from ? { ...ticket, sections: [], questions: [], answer: null } : current() ?? ticket), marked = JSON.stringify(marks), key = loaded?.key ?? null;
          if (key !== reportKey || marked !== reportMarked) {
            if (loaded) showFrame(reportFrame(loaded.source, marks, loaded.srcdoc(marks)));
            else report.replaceChildren(el("p", "no-report", "找不到已附上的報告。"));
            const titled = key !== reportKey;
            reportSource = loaded?.source ?? null;
            reportKey = key;
            reportMarked = marked;
            if (toJump && loaded) view?.jump(toJump);
            toJump = "";
            // Chips of sections the ticket does not track yet take their titles from this report.
            if (titled) draw();
          }
        } catch {
          if (!disposed && reportTicket === ticket.id && reportFrom === from && !report.querySelector("iframe")) {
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
      // A reply without the page keeps the one last read; the next poll brings the new one.
      tickets = tickets.map(row => row.id === ticket.id ? asRow({ page: row.page, ...ticket }, row.queued) : row);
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

    function changeTitle(id: string, title: string) {
      if (selected !== id) return;
      return mutate(async () => {
        const updated = await call("setTitle", { id, title }) as Ticket;
        if (disposed) return;
        replace(updated);
        if (selected === id) menu.close();
        draw();
      }, "無法儲存標題。");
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
        unsent.saveNow();
        const request = data.request!;
        const result = await (asking
          ? call("ask", { question: { requestId: request.requestId, text: request.text, id: at } })
          : call("submit", { submission: {
            requestId: request.requestId, text: request.text, type: request.type, parentId: request.parentId, origin: request.origin,
          } })) as Ticket;
        unsent.forget(at);
        if (disposed) return;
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

    for (const type of ["pointerdown", "keydown", "wheel"]) shell.addEventListener(type, () => { if (loaded) navigated = true; restoring = null; }, true);
    // Only a scroll the user makes moves the kept offsets: a hidden or redrawn panel reads 0 and must not store that.
    // A stored offset the page cannot reach yet (the report is still loading) is not a scroll the user made.
    messages.onscroll = () => {
      if (restoring !== null && messages.scrollTop < restoring) return;
      scroll.top = messages.scrollTop;
      place.remember();
    };
    input.oninput = () => { setDraft({ ...draft(), text: input.value }); resizeInput(); };
    input.onkeydown = event => {
      if (event.key === "Enter" && !event.shiftKey && !isComposingEnter(event)) {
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
    return () => {
      place.close();
      unsent.close();
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", shown);
      lives.dispose();
      view?.stop();
      window.removeEventListener("resize", resize);
      menu.dispose();
      root.replaceChildren();
    };
  });
}
