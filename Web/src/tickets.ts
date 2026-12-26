// Ticket mode in chat: the switch and the next message's ticket beside the input box, the ticket's number on a filed
// reply, and the pane beside the chat: 在跑 on top (kept up by the app), the tickets below, one ticket's details inside it.
// The same tickets are the 研究工單 tab, which the pane's arrow opens at one of them.
// All of it is drawn from ChatState.tickets, except the pinned cards: the answer to the pane's watch names those (they are
// not stored with the view), and a card on screen is kept through redraws, so its page never loads again.
// The pane also lists what is at work now (waits.ts), with ticket mode off too: then only that, only while there is
// something, opening by itself only when something waits or a worker registered how far it is.
import { STATE_GROUPS, ticketTree } from "./ticket-groups";
import { post } from "./bridge";
import { composerHost, type ModelChange } from "./composer-host";
import { htmlDataChanged, htmlRenderCard } from "./html-render-card";
import { addGlyph, el, icon, iconButton, stateIcons } from "./inline-card";
import { chipProgress, WaitList } from "./waits";
import { t } from "./i18n";
import { openTicketStep, setPinnedTickets } from "./ticket-step";
import { jumpTo } from "./message-body";
import type { ChatState, PaneCardView, RunningMatterView, RunningRowView, TicketItemView, WaitRow } from "./types";

const FOLDED = "botling.tickets.folded";
/** With ticket mode off the pane is another thing to you: folding one says nothing of the other. */
const WAITS_FOLDED = "botling.waits.folded";
/** A window this narrow has no room beside the chat: the list is a strip until opened, and then ends above the input box. */
const NARROW = "(max-width: 640px)";
const WIDTH = "botling.tickets.width";
const DEFAULT_WIDTH = 280, MIN_WIDTH = 220;
/** How often a showing pane asks for its runs to be read. */
const WATCH_MS = 5000;

function configure(botID: string, change: ModelChange, failed: (reason: string) => void) {
  void composerHost?.configureModels?.(botID, change).catch((error: unknown) => failed(error instanceof Error ? error.message : String(error)));
}

/** The switch like the visual-replies one, and where the next message is expected to go (one press to change). */
export class TicketControls {
  readonly button = iconButton("ticket", "");
  readonly target = el("select", "ticket-target");
  /** Back to letting the bot decide; only while a ticket is picked. */
  readonly clear = iconButton("close", "", () => this.pickNone(), "ticket-icon ticket-clear");
  private botID = "";
  private on = false;
  private drawn = "";

  constructor() {
    // The visual-replies switch's look (composer-submit.ts), not the plain icon button's.
    this.button.className = "graphic-mode ticket-mode";
    this.button.append(el("span", "graphic-switch"));
    this.button.hidden = this.target.hidden = this.clear.hidden = true;
    this.button.addEventListener("click", () => configure(this.botID, { ticketMode: !this.on }, reason => { this.button.title = t("tickets.failed", { error: reason }); }));
    this.target.addEventListener("change", () => configure(this.botID, { ticketTarget: this.target.value || null }, reason => { this.target.title = t("tickets.failed", { error: reason }); }));
  }

  private pickNone(): void {
    configure(this.botID, { ticketTarget: null }, reason => { this.clear.title = t("tickets.failed", { error: reason }); });
  }

  update(state: ChatState): void {
    this.botID = state.botID;
    this.on = state.ticketMode === true;
    this.button.hidden = !!state.subagent || !composerHost?.configureModels;
    this.button.setAttribute("aria-pressed", String(this.on));
    this.button.title = t(this.on ? "tickets.on" : "tickets.off");
    this.button.setAttribute("aria-label", this.button.title.split("\n")[0]!);
    this.target.hidden = this.button.hidden || !this.on;
    const tickets = state.tickets;
    this.clear.hidden = this.target.hidden || !tickets?.picked;
    this.clear.title = t("tickets.clearTarget");
    this.clear.setAttribute("aria-label", this.clear.title);
    const value = tickets?.target ?? "";
    const rows = tickets?.items ?? [];
    const drawn = JSON.stringify([value, tickets?.picked, rows.map(row => [row.id, row.title])]);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    // "" lets the bot decide; the current expectation is named there until the user picks one.
    const name = (id: string) => [id, rows.find(row => row.id === id)?.title].filter(Boolean).join(" ");
    const guess = value && !tickets?.picked ? name(value) : "";
    const options = [new Option(guess ? t("tickets.autoMaybe", { ticket: guess }) : t("tickets.auto"), ""), new Option(t("tickets.new"), "new"),
      ...rows.map(row => new Option(name(row.id), row.id))];
    this.target.replaceChildren(...options);
    this.target.value = tickets?.picked ? value : "";
    this.target.title = !tickets?.picked ? guess ? t("tickets.targetMaybe", { ticket: guess }) : t("tickets.targetAuto")
      : value === "new" ? t("tickets.targetNew") : t("tickets.target", { ticket: name(value) });
  }
}

/** The input box. */
export interface TicketHost {
  readonly text: string;
  setText(text: string): void;
  append(text: string): void;
  focus(): void;
}

/**
 * Makes `nodes` the children of `parent`. One that is already there is not taken out (an iframe taken out loads again); one
 * that changes place is moved with `moveBefore`, which keeps it loaded.
 */
function arrange(parent: HTMLElement, nodes: readonly Node[]): void {
  const wanted = new Set(nodes);
  for (const child of [...parent.childNodes]) if (!wanted.has(child)) child.remove();
  const moving = parent as HTMLElement & { moveBefore?(node: Node, before: Node | null): void };
  nodes.forEach((node, index) => {
    const there = parent.childNodes[index] ?? null;
    if (there === node) return;
    if (node.parentNode === parent && moving.moveBefore) moving.moveBefore(node, there);
    else parent.insertBefore(node, there);
  });
}

/** A pinned card on screen. */
interface Shown extends PaneCardView { element: HTMLElement }

/** The ticket numbers on replies and the pane beside the chat. */
export class TicketPanel {
  private readonly root = el("aside", "ticket-panel");
  private readonly handle = el("div", "ticket-resize");
  private state: ChatState | null = null;
  /** The ticket whose details the pane shows in place of its list. */
  private opened: string | null = null;
  private readonly narrow = window.matchMedia?.(NARROW);
  private foldedWide = globalThis.localStorage?.getItem(FOLDED) === "1";
  private foldedNarrow = true;
  private waitsFoldedWide = globalThis.localStorage?.getItem(WAITS_FOLDED) === "1";
  private waitsFoldedNarrow = true;
  private width = Number(globalThis.localStorage?.getItem(WIDTH)) || DEFAULT_WIDTH;
  private drawn = "";
  private failed = "";
  private timer: ReturnType<typeof setInterval> | undefined;
  /** The cards pinned now (by run or ticket), and the ones on screen. */
  private cards = new Map<string, PaneCardView>();
  private readonly shownCards = new Map<string, Shown>();
  private used = new Set<string>();
  private readonly scroll = el("div", "ticket-list");
  private readonly detail = el("div", "ticket-list ticket-detail");
  private readonly matters = new Map<string, HTMLElement>();
  private asked: string | null = null;
  /** What the chat and its tickets looked like when the pinned cards were last asked for. */
  private known = "";
  /** What is at work now, as last answered; null: not answered (an app too old to say shows no pane). */
  private waits: readonly WaitRow[] | null = null;
  private readonly waitList = new WaitList();
  private waitsKnown = "";
  /** Chats whose pane opened while ticket mode was off: it stays open until nothing is at work there. */
  private readonly live = new Set<string>();

  constructor(private readonly host: TicketHost) {
    this.root.hidden = true;
    this.setWidth(this.width);
    this.handle.setAttribute("role", "separator");
    this.handle.setAttribute("aria-orientation", "vertical");
    this.handle.addEventListener("pointerdown", event => this.drag(event));
    document.body.append(this.root);
    setPinnedTickets((messageId, renderId) => this.pinnedTo(messageId, renderId));
    this.narrow?.addEventListener("change", () => { if (this.state) this.draw(); });
    const composer = document.getElementById("composer-slot");
    // The narrow window's opened list stops where the input box begins.
    if (composer && typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => this.root.style.setProperty("--ticket-bottom", `${window.innerHeight - composer.getBoundingClientRect().top}px`)).observe(composer);
    }
  }

  /** The one ticket that attachment is pinned to now: its copy in the chat opens steps like the pane's does. */
  private pinnedTo(messageId: string, renderId: string): string | undefined {
    // The floating report's replies have no ticket mode: they are told of their own ticket's chart alone.
    if (this.state?.excerpt) {
      const chart = this.state.excerptChart;
      return chart?.messageId === messageId && chart.renderId === renderId ? chart.ticket : undefined;
    }
    if (this.state?.ticketMode !== true || this.state.subagent) return undefined;
    const found = (this.state.tickets?.items ?? []).filter(item => {
      const card = this.cards.get(item.id);
      return card?.messageId === messageId && card.renderId === renderId;
    });
    return found.length === 1 ? found[0]!.id : undefined;
  }

  private setWidth(width: number): void {
    this.width = Math.round(Math.max(MIN_WIDTH, width));
    // The stylesheet keeps it under 60% of the window, whatever was dragged in a wider one.
    document.body.style.setProperty("--ticket-w", `${this.width}px`);
  }

  private drag(start: PointerEvent): void {
    if (start.button !== 0) return;
    start.preventDefault();
    this.handle.setPointerCapture?.(start.pointerId);
    const move = (event: PointerEvent) => this.setWidth(Math.min(window.innerWidth * 0.6, window.innerWidth - event.clientX));
    const end = () => {
      this.handle.removeEventListener("pointermove", move);
      this.handle.removeEventListener("pointerup", end);
      this.handle.removeEventListener("pointercancel", end);
      globalThis.localStorage?.setItem(WIDTH, String(this.width));
    };
    this.handle.addEventListener("pointermove", move);
    this.handle.addEventListener("pointerup", end);
    this.handle.addEventListener("pointercancel", end);
  }

  update(state: ChatState, list: HTMLElement): void {
    if (state.botID !== this.state?.botID) {
      this.opened = null; this.failed = "";
      this.cards.clear(); this.shownCards.clear(); this.matters.clear();
      this.waits = null; this.waitList.clear(); this.waitsKnown = "";
    }
    this.state = state;
    this.label(list);
    this.draw();
  }

  /** The watch's answer: the pinned cards as they are now. A card whose data changed is told to read it again. */
  setCards(botID: string, cards: readonly PaneCardView[]): void {
    if (botID !== this.state?.botID) return;
    this.cards = new Map(cards.map(card => [card.key, card]));
    for (const [key, shown] of this.shownCards) {
      const now = this.cards.get(key);
      if (now && now.renderId === shown.renderId && now.rev !== shown.rev) {
        shown.rev = now.rev;
        // A card that failed is drawn anew with the new data: its page may have stopped for good.
        if (shown.element.querySelector("[data-failed]")) {
          this.shownCards.delete(key);
          this.drawn = "";
        } else htmlDataChanged(shown.element);
      }
    }
    this.draw();
  }

  /** The answer to `waitRows`; a read that failed keeps the last one. */
  setWaits(botID: string, rows: readonly WaitRow[] | null): void {
    if (botID !== this.state?.botID || rows === null) return;
    // A peek that comes late says nothing of output: the open pane keeps what a full read already gave.
    this.waits = !this.open ? rows : rows.map(row => {
      // The same id waiting for something else has none of the old output.
      const read = row.unread ? this.waits?.find(old => old.id === row.id && !old.unread && JSON.stringify(old.on) === JSON.stringify(row.on)) : undefined;
      if (!read) return row;
      const { unread: _, ...now } = row;
      const { line, progress, output, changedAt, stalled } = read;
      // What the peek itself says is newer; with a progress command, its number comes from that alone.
      return { ...now, ...(line && !now.line ? { line } : {}), ...(progress && !now.progress && !now.label ? { progress } : {}),
        ...(output ? { output } : {}), ...(changedAt !== undefined ? { changedAt } : {}), ...(stalled ? { stalled } : {}) };
    });
    this.draw();
  }

  /** Whether the pane can show this chat's rows now. */
  get ready(): boolean { return !!this.waits?.length; }

  /** The chat's "waiting for workers" line was pressed. */
  reveal(): void {
    if (this.state) this.fold(false);
  }

  /** The card pinned to `key` (a run or a ticket), the same element for as long as it shows the same attachment. */
  private card(key: string, title: string, ticket?: string): HTMLElement | null {
    const pinned = this.cards.get(key);
    if (!pinned) return null;
    let shown = this.shownCards.get(key);
    if (!shown || shown.renderId !== pinned.renderId || shown.messageId !== pinned.messageId) {
      const element = el("div", "ticket-card");
      element.dataset.pin = key;
      element.append(htmlRenderCard(this.state!.botID, pinned.messageId, { id: pinned.renderId, title }, true, ticket));
      this.shownCards.set(key, shown = { ...pinned, element });
    }
    this.used.add(key);
    return shown.element;
  }

  /** The number of the ticket a reply is filed on, on the reply, with taking that back beside it. */
  private label(list: HTMLElement): void {
    const state = this.state!;
    const of = new Map<string, TicketItemView>();
    if (state.ticketMode === true && !state.subagent) for (const item of state.tickets?.items ?? []) for (const reply of item.replies) of.set(reply, item);
    for (const row of list.querySelectorAll<HTMLElement>(".row.bot[data-id]")) {
      const id = row.dataset.id!;
      const item = of.get(id);
      const body = row.querySelector<HTMLElement>(".bot-bubble, .bot-body");
      let head = row.querySelector<HTMLElement>(".ticket-filed");
      if (!item || !body) { head?.remove(); continue; }
      const filed = item.filed?.find(entry => entry.reply === id);
      const key = JSON.stringify([item.id, item.title, filed]);
      if (head?.parentElement === body && head.dataset.key === key) continue;
      head?.remove();
      head = el("div", "ticket-filed");
      head.dataset.key = key;
      const label = el("button", "ticket-label", item.id);
      label.type = "button";
      label.title = t("tickets.filed", { ticket: item.title });
      label.addEventListener("click", () => {
        this.opened = item.id;
        this.fold(false);
      });
      head.append(label);
      if (filed) {
        head.append(this.button("undo", t("tickets.unfile"), () => this.send({ do: "unfile", reply: id })));
        if (!filed.made) head.append(this.button("branch", t("tickets.split"), () => this.send({ do: "split", reply: id })));
      }
      body.prepend(head);
    }
  }

  private send(action: { do: "watch" | "dismiss" | "unfile" | "split" | "allow" | "open"; reply?: string; row?: string; host?: string }): void {
    post({ type: "ticketPane", ...action });
  }

  private get chosenFolded() {
    const narrow = this.narrow?.matches;
    if (this.state?.ticketMode === true) return narrow ? this.foldedNarrow : this.foldedWide;
    return narrow ? this.waitsFoldedNarrow : this.waitsFoldedWide;
  }

  private get folded() { return this.chosenFolded || (this.state?.ticketMode !== true && !this.live.has(this.state?.botID ?? "")); }

  private fold(folded: boolean): void {
    if (!folded && this.state) this.live.add(this.state.botID);
    const tickets = this.state?.ticketMode === true;
    if (this.narrow?.matches) {
      if (tickets) this.foldedNarrow = folded;
      else this.waitsFoldedNarrow = folded;
    } else {
      if (tickets) this.foldedWide = folded;
      else this.waitsFoldedWide = folded;
      globalThis.localStorage?.setItem(tickets ? FOLDED : WAITS_FOLDED, folded ? "1" : "0");
    }
    this.draw();
  }

  /** Whether anything may be at work: something is counted, or a turn is under way (its own commands are not counted yet). */
  private get probing(): boolean {
    const state = this.state;
    return !!state && !state.subagent && !state.excerpt && !!(state.waits || state.working);
  }

  private get open(): boolean { return !this.root.hidden && !this.folded; }

  private askWaits(): void {
    post({ type: "waitRows", ...(this.open ? {} : { peek: true as const }) });
  }

  /** While something may be at work, or the pane shows registered runs: has them read and the elapsed times redrawn. */
  private watch(on: boolean): void {
    if (!on) {
      clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    if (this.timer !== undefined) return;
    const runs = () => {
      if (document.visibilityState !== "hidden" && this.open && this.state?.ticketMode === true
        && (this.opened || this.state.tickets?.running?.some(matter => matter.rows.some(row => row.kind === "run")))) this.send({ do: "watch" });
    };
    this.timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      runs();
      if (this.probing) this.askWaits();
      this.draw();
    }, WATCH_MS);
    // The runs are read as soon as they show, not one interval later.
    setTimeout(() => { if (this.timer !== undefined) runs(); }, 0);
  }

  private draw(): void {
    const state = this.state!;
    const tickets = state.ticketMode === true && !state.subagent;
    const probing = this.probing;
    if (!probing && !state.subagent) { this.live.delete(state.botID); this.waits = null; this.waitList.clear(); }
    // Nothing left: the pane forgets that it opened by itself. Not at a turn's short gap, nor on an answer older than the count.
    if (!state.subagent && !state.working && !state.waits?.rows && this.waits?.length === 0) this.live.delete(state.botID);
    // The answer says what is at work and what really waits; the chat's count only says when to ask.
    // `opens`: what waits, or has a registered progress (`label`) you asked to see.
    const atWork = probing && this.waits?.length ? { rows: this.waits.length, opens: this.waits.some(row => row.real || row.label) } : undefined;
    const shown = tickets || !!atWork;
    const running = tickets ? state.tickets?.running ?? [] : [];
    if (atWork && !tickets && atWork.opens && !this.chosenFolded) this.live.add(state.botID);
    this.root.hidden = !shown;
    document.body.classList.toggle("tickets-open", shown && !this.folded);
    // With ticket mode off the folded pane is a small chip over the corner: nothing in the chat moves.
    document.body.classList.toggle("tickets-folded", tickets && this.folded);
    this.watch(probing || (this.open && (running.length > 0 || (tickets && this.opened !== null))));
    // A row came or went, a turn started or ended, or the pane opened: asked again at once.
    const counted = probing ? JSON.stringify([state.botID, state.waits, !!state.working, this.open]) : "";
    if (counted !== this.waitsKnown) {
      this.waitsKnown = counted;
      if (counted) this.askWaits();
    }
    if (!shown) {
      // Nothing of the last chat stays alive in the hidden pane: its cards' pages would go on running.
      for (const kept of [this.root, this.scroll, this.detail]) kept.replaceChildren();
      this.shownCards.clear();
      this.matters.clear();
      this.drawn = "";
      this.asked = null;
      this.known = "";
      return;
    }
    const items = tickets ? state.tickets?.items ?? [] : [];
    // The chat's copies of pinned charts need to know which are pinned, also while the pane is folded or lists. A turn may
    // only draw and pin one, leaving the tickets as they were: so also ask when a turn starts or ends, a message arrives or
    // the newest chart in the chat changes.
    const known = JSON.stringify([state.botID, items, state.working, state.waitingForWorkers, state.messages?.at(-1)?.id,
      state.messages?.findLast(message => message.htmlRenders?.length)?.htmlRenders!.at(-1)!.id]);
    if (known !== this.known) {
      this.known = known;
      if (tickets && items.length) this.send({ do: "watch" });
    }
    // A ticket just opened asks for its card at once.
    if (tickets && this.opened !== this.asked && !this.folded) {
      this.asked = this.opened;
      if (this.opened) this.send({ do: "watch" });
    }
    const drawn = JSON.stringify([items, running, this.folded, this.opened, this.failed, state.botID,
      [...this.cards.values()].map(card => [card.key, card.renderId, card.messageId]),
      running.length ? Math.floor(Date.now() / 60_000) : 0,
      tickets, atWork, atWork ? this.waits : null, atWork ? Math.floor(Date.now() / WATCH_MS) : 0]);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    this.root.classList.toggle("folded", this.folded);
    this.root.classList.toggle("chip", this.folded && !tickets);
    const far = this.folded && !tickets ? chipProgress(this.waits ?? []) : null;
    this.root.classList.toggle("counted", !!far);
    if (this.folded && !tickets) {
      const open = this.button("clock", t("waits.title"), () => this.fold(false));
      const count = el("span", "ticket-count live", String(atWork!.rows));
      count.title = t("waits.count", { count: atWork!.rows });
      addGlyph(count, stateIcons.running, "afterbegin");
      this.root.replaceChildren(open, count, ...(far ? [far] : []));
      this.shownCards.clear();
      this.matters.clear();
      this.asked = null;
      return;
    }
    if (this.folded) {
      const open = this.button("ticket", t("tickets.title"), () => this.fold(false));
      const count = el("span", "ticket-count", String(running.length || items.filter(item => item.state !== "done").length));
      if (running.length) {
        count.classList.add("live");
        count.title = t("tickets.runningCount", { count: running.length });
        count.insertAdjacentHTML("afterbegin", stateIcons.running);
      }
      this.root.replaceChildren(open, count);
      // Gone from the page: built anew when the pane opens again.
      this.shownCards.clear();
      this.matters.clear();
      this.asked = null;
      // A host a run cannot be read from until the user allows it.
      if (running.some(matter => matter.rows.some(row => row.state === "approve"))) {
        const need = this.button("shield", t("tickets.needsYou"), () => this.fold(false));
        need.classList.add("ticket-need");
        this.root.append(need);
      }
      return;
    }
    const scrolled = this.root.querySelector(".ticket-list")?.scrollTop ?? 0;
    const opened = items.find(item => item.id === this.opened);
    this.used = new Set();
    const parts = opened ? this.drawTicket(opened) : tickets ? this.drawList(items, running) : this.drawWaits();
    for (const key of this.shownCards.keys()) if (!this.used.has(key)) this.shownCards.delete(key);
    this.handle.title = t("tickets.widen");
    arrange(this.root, [this.handle, ...parts, ...(this.failed ? [el("div", "ticket-failed", this.failed)] : [])]);
    parts.at(-1)!.scrollTop = scrolled;
  }

  /** Ticket mode off: only what is at work, what really waits first (the core's order). */
  private drawWaits(): HTMLElement[] {
    const head = el("header", "ticket-head");
    head.append(el("strong", "", t("waits.title")), this.button("chevronRight", t("tickets.fold"), () => this.fold(true)));
    arrange(this.scroll, (this.waits ?? []).map(row => this.waitList.row(row)));
    return [head, this.scroll];
  }

  private drawList(items: readonly TicketItemView[], running: readonly RunningMatterView[]): HTMLElement[] {
    const head = el("header", "ticket-head");
    head.append(el("strong", "", t("tickets.title")), this.button("chevronRight", t("tickets.fold"), () => this.fold(true)));
    const entries: Node[] = [];
    // What is at work that no matter lists (the bot's own commands, workers outside a job) follows the matters.
    const listed = new Set(running.flatMap(matter => matter.rows.filter(row => row.kind === "worker").map(row => row.id)));
    const others = this.probing ? (this.waits ?? []).filter(row => !listed.has(row.id)) : [];
    if (running.length || others.length) {
      entries.push(el("div", "ticket-group", `${t("tickets.running")} ${running.length + others.length}`), ...running.map(matter => this.matter(matter)),
        ...others.map(row => this.waitList.row(row)));
    }
    for (const key of this.matters.keys()) if (!running.some(matter => matter.matter === key)) this.matters.delete(key);
    for (const group of STATE_GROUPS) {
      const rows = items.filter(item => item.state === group);
      if (!rows.length) continue;
      entries.push(el("div", "ticket-group", `${t(`tickets.state.${group}`)} ${rows.length}`));
      for (const { item, depth } of ticketTree(rows)) entries.push(this.row(item, depth));
    }
    if (!items.length) entries.push(el("div", "ticket-empty", t("tickets.empty")));
    arrange(this.scroll, entries);
    return [head, this.scroll];
  }

  /** One matter of 在跑: its workers, its registered runs and the step waiting on them. */
  private matter(matter: RunningMatterView): HTMLElement {
    let box = this.matters.get(matter.matter);
    if (!box) this.matters.set(matter.matter, box = el("div", "run-matter"));
    const parts: Node[] = [el("b", "run-title", matter.title)];
    for (const row of matter.rows) {
      const line = el("div", `run-row ${row.state} ${row.kind}`);
      const glyph = el("span", "run-icon");
      glyph.innerHTML = runIcon(row);
      glyph.title = t(`tickets.run.${row.state}`);
      glyph.setAttribute("aria-label", glyph.title);
      const name = el("span", "run-name", row.name);
      name.title = row.note ? `${row.name}\n${row.note}` : row.name;
      line.append(glyph, name, el("small", "run-value", runValue(row)));
      if (row.state === "approve" && row.host) {
        const host = row.host;
        // A run's script is named by its command, which has a space; a host never does.
        const allow = host.includes(" ") ? t("tickets.allowScript", { command: host }) : t("tickets.allow", { host });
        line.append(this.button("check", allow, () => this.send({ do: "allow", host })));
      }
      // Taking a run off the list only stops tracking it.
      const tracked = row.kind === "run" && row.state !== "done" && row.state !== "failed";
      if (row.kind !== "worker") line.append(this.button("close", t(tracked ? "tickets.untrack" : "tickets.dismiss"), () => this.send({ do: "dismiss", row: row.id })));
      const percent = row.percent ?? (row.current != null && row.total ? row.current / row.total * 100 : undefined);
      if (percent !== undefined && row.state !== "done") {
        const bar = el("div", "run-bar"), fill = el("i");
        fill.style.width = `${Math.min(100, Math.max(0, percent))}%`;
        bar.append(fill);
        line.append(bar);
      }
      if (row.kind === "next" && row.state === "waiting" && row.note) line.append(el("small", "run-after", t("tickets.after", { names: row.note })));
      if (row.state === "unreadable" && row.note) line.append(el("small", "run-after run-why", row.note));
      const wait = row.kind === "worker" && this.probing ? this.waits?.find(found => found.id === row.id) : undefined;
      if (wait) {
        const more = el("div", "wait-more");
        more.append(...this.waitList.details(wait));
        line.append(this.waitList.quoteButton(wait), more);
        this.waitList.opens(line, wait);
      }
      parts.push(line);
      const card = row.kind === "run" ? this.card(row.id, row.name) : null;
      if (card) parts.push(card);
    }
    arrange(box, parts);
    return box;
  }

  private button(name: Parameters<typeof icon>[0], title: string, press: () => void) {
    return iconButton(name, title, press, "ticket-icon");
  }

  private row(item: TicketItemView, depth: number): HTMLElement {
    const unit = el("div", "ticket-unit");
    unit.dataset.ticket = item.id;
    unit.style.setProperty("--depth", String(depth));
    const line = el("div", "ticket-row");
    if (item.fresh) line.classList.add("fresh");
    const main = el("button", "ticket-main");
    main.type = "button";
    const name = el("span", "ticket-name");
    name.append(el("span", "ticket-id", item.id), ` ${item.title}`);
    main.append(name);
    if (item.fresh) main.append(el("span", "ticket-conclusion", item.conclusion ? `${t("tickets.fresh")} · ${item.conclusion}` : t("tickets.fresh")));
    else if (item.conclusion) main.append(el("span", "ticket-conclusion", item.conclusion));
    main.addEventListener("click", () => { this.opened = item.id; this.draw(); });
    line.append(main, this.openInTab(item.id));
    unit.append(line);
    return unit;
  }

  /** The arrow: this ticket in the 研究工單 tab. */
  private openInTab(id: string) {
    return this.button("arrowOut", t("tickets.openTab"), () => this.send({ do: "open", row: id }));
  }

  /** Opens one step's small report, floating over the window. */
  private reportButton(ticket: string, step: string): HTMLButtonElement {
    return this.button("eye", t("tickets.openReport"), () => openTicketStep(ticket, step));
  }

  /** One ticket in place of the list: its conclusion, how it got here and what is still unanswered. */
  private drawTicket(item: TicketItemView): HTMLElement[] {
    const head = el("header", "ticket-head");
    head.append(this.button("chevronLeft", t("tickets.back"), () => { this.opened = null; this.draw(); }),
      el("strong", "ticket-title", item.id), ...(item.report ? [this.reportButton(item.id, item.id)] : []));
    const reply = item.replies.at(-1);
    if (reply) head.append(this.button("message", t("tickets.jump"), () => jumpTo(reply)));
    head.append(this.button("pen", t("tickets.ask"), () => this.ask(item.id)),
      this.openInTab(item.id),
      this.button("chevronRight", t("tickets.fold"), () => this.fold(true)));
    this.detail.dataset.ticket = item.id;
    const card = this.card(item.id, item.title, item.id);
    const detail = el("div");
    detail.append(el("div", "ticket-heading", item.title), el("div", "ticket-sub", t(`tickets.state.${item.state}`)),
      el("div", item.conclusion ? "ticket-text" : "ticket-text none", item.conclusion ?? t("tickets.noConclusion")));
    const above = [...detail.childNodes];
    detail.replaceChildren();
    if (item.parts.length) {
      detail.append(el("div", "ticket-sub", t("tickets.path")));
      // The steps as a compact index: one row each, the message behind it a click away.
      for (const part of item.parts) {
        const line = el("div", "ticket-part");
        const step = el("button", "ticket-step");
        step.type = "button";
        step.title = part.conclusion ?? part.title;
        step.append(el("span", "ticket-id", part.id), " ", el("span", "ticket-gist", step.title));
        if (part.replies.length) step.append(" ", el("span", "ticket-count", t("tickets.messages", { count: part.replies.length })));
        step.addEventListener("click", () => { if (part.replies[0]) jumpTo(part.replies[0]); });
        line.append(step, this.reportButton(item.id, part.id));
        detail.append(line);
      }
    }
    if (item.open.length) {
      detail.append(el("div", "ticket-sub", t("tickets.openQuestions")));
      for (const question of item.open) {
        const ask = el("button", "ticket-step", question);
        ask.type = "button";
        // Only fills the box, on this ticket: the user sends it.
        ask.addEventListener("click", () => this.ask(item.id, question));
        detail.append(ask);
      }
    }
    // The chart the bot drew comes first; without one, or when it cannot be drawn, the steps below are all there is.
    arrange(this.detail, [...above, ...(card ? [card] : []), ...detail.childNodes]);
    return [head, this.detail];
  }

  /** The next message goes to this ticket (the composer says so, and × there takes it back). */
  ask(ticket: string, words?: string): void {
    configure(this.state!.botID, { ticketTarget: ticket }, reason => { this.failed = t("tickets.failed", { error: reason }); this.draw(); });
    if (words) this.fill(words);
    else this.host.focus();
  }

  /** Puts words on a line of their own in the input box, once, without sending. */
  private fill(words: string): void {
    const written = this.host.text;
    if (!written.trim()) this.host.setText(words);
    else if (!written.split("\n").includes(words)) this.host.append(`${written.endsWith("\n") ? "" : "\n"}${words}`);
    this.host.focus();
  }
}

const runIcon = (row: RunningRowView): string =>
  row.state === "running" ? stateIcons.running : row.state === "done" ? stateIcons.done : row.state === "failed" ? stateIcons.failed
    : row.state === "stopped" ? stateIcons.skipped : row.state === "waiting" ? stateIcons.pending
      : icon(row.state === "approve" ? "shield" : "alert");

/** Numbers when a source gave them, otherwise how long it has been; the state in words when something is wrong. */
function runValue(row: RunningRowView): string {
  if (row.state === "failed" || row.state === "stalled" || row.state === "unreadable" || row.state === "approve" || row.state === "stopped" || row.state === "undone") {
    return t(`tickets.run.${row.state}`);
  }
  if (row.state === "done") return row.current != null && row.total ? `${row.current}／${row.total}` : t("tickets.run.done");
  if (row.current != null && row.total) return `${row.current}／${row.total}`;
  if (row.percent != null) return `${Math.round(row.percent)}%`;
  if (row.state === "waiting") return row.kind === "worker" ? t("tickets.run.waiting") : "";
  if (row.startedAt === undefined) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - row.startedAt) / 60_000));
  const time = minutes < 60 ? t("tickets.minutes", { count: minutes }) : t("tickets.hours", { h: Math.floor(minutes / 60), m: minutes % 60 });
  return t("tickets.elapsed", { time });
}
