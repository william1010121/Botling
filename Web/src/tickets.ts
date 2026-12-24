// Ticket mode in chat: the switch and the next message's ticket beside the input box, the ticket's number on a filed
// reply, and the pane beside the chat: 在跑 on top (kept up by the app), the tickets below, one ticket's details inside it.
// All of it is drawn from ChatState.tickets.
import { post } from "./bridge";
import { composerHost, type ModelChange } from "./composer-host";
import { el, icon, iconButton, stateIcons } from "./inline-card";
import { t } from "./i18n";
import { jumpTo } from "./message-body";
import type { ChatState, RunningMatterView, RunningRowView, TicketItemView } from "./types";

const FOLDED = "botling.tickets.folded";
const GROUPS = ["open", "waiting", "done"] as const;
/** A window this narrow has no room beside the chat: the list is a strip until opened, and then ends above the input box. */
const NARROW = "(max-width: 640px)";
/** A second press on 整理成報告 within this time asks for nothing more. */
const REPORT_AGAIN_MS = 5000;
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

/** The ticket numbers on replies and the pane beside the chat. */
export class TicketPanel {
  private readonly root = el("aside", "ticket-panel");
  private readonly handle = el("div", "ticket-resize");
  private state: ChatState | null = null;
  /** The ticket whose details the pane shows in place of its list. */
  private opened: string | null = null;
  private picking: Set<string> | null = null;
  private readonly narrow = window.matchMedia?.(NARROW);
  private foldedWide = globalThis.localStorage?.getItem(FOLDED) === "1";
  private foldedNarrow = true;
  private width = Number(globalThis.localStorage?.getItem(WIDTH)) || DEFAULT_WIDTH;
  private reported = { key: "", at: 0 };
  private drawn = "";
  private failed = "";
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly host: TicketHost) {
    this.root.hidden = true;
    this.setWidth(this.width);
    this.handle.setAttribute("role", "separator");
    this.handle.setAttribute("aria-orientation", "vertical");
    this.handle.addEventListener("pointerdown", event => this.drag(event));
    document.body.append(this.root);
    this.narrow?.addEventListener("change", () => { if (this.state) this.draw(); });
    const composer = document.getElementById("composer-slot");
    // The narrow window's opened list stops where the input box begins.
    if (composer && typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => this.root.style.setProperty("--ticket-bottom", `${window.innerHeight - composer.getBoundingClientRect().top}px`)).observe(composer);
    }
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
    if (state.botID !== this.state?.botID) { this.opened = null; this.picking = null; this.failed = ""; }
    this.state = state;
    this.label(list);
    this.draw();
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

  private send(action: { do: "watch" | "dismiss" | "unfile" | "split" | "allow"; reply?: string; row?: string; host?: string }): void {
    post({ type: "ticketPane", ...action });
  }

  private get folded() { return this.narrow?.matches ? this.foldedNarrow : this.foldedWide; }

  private fold(folded: boolean): void {
    if (this.narrow?.matches) this.foldedNarrow = folded;
    else {
      this.foldedWide = folded;
      globalThis.localStorage?.setItem(FOLDED, folded ? "1" : "0");
    }
    this.draw();
  }

  /** While the pane shows registered runs, has them read and the elapsed times redrawn; nothing otherwise. */
  private watch(on: boolean): void {
    if (!on) {
      clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    if (this.timer !== undefined) return;
    const ask = () => {
      if (document.visibilityState === "hidden") return;
      if (this.state?.tickets?.running?.some(matter => matter.rows.some(row => row.kind === "run"))) this.send({ do: "watch" });
      this.draw();
    };
    this.timer = setInterval(ask, WATCH_MS);
    // Read as soon as it shows, not one interval later.
    setTimeout(() => { if (this.timer !== undefined) ask(); }, 0);
  }

  private draw(): void {
    const state = this.state!;
    const shown = state.ticketMode === true && !state.subagent;
    const running = shown ? state.tickets?.running ?? [] : [];
    this.root.hidden = !shown;
    document.body.classList.toggle("tickets-open", shown && !this.folded);
    document.body.classList.toggle("tickets-folded", shown && this.folded);
    this.watch(shown && !this.folded && running.length > 0);
    if (!shown) return;
    const items = state.tickets?.items ?? [];
    const drawn = JSON.stringify([items, running, this.folded, this.opened, this.picking && [...this.picking], this.failed, state.botID,
      running.length ? Math.floor(Date.now() / 60_000) : 0]);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    this.root.classList.toggle("folded", this.folded);
    if (this.folded) {
      const open = this.button("ticket", t("tickets.title"), () => this.fold(false));
      const count = el("span", "ticket-count", String(running.length || items.filter(item => item.state !== "done").length));
      if (running.length) {
        count.classList.add("live");
        count.title = t("tickets.runningCount", { count: running.length });
        count.insertAdjacentHTML("afterbegin", stateIcons.running);
      }
      this.root.replaceChildren(open, count);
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
    if (opened && !this.picking) this.drawTicket(opened);
    else this.drawList(items, running);
    this.root.prepend(this.handle);
    this.handle.title = t("tickets.widen");
    if (this.failed) this.root.append(el("div", "ticket-failed", this.failed));
    const scroll = this.root.querySelector(".ticket-list");
    if (scroll) scroll.scrollTop = scrolled;
  }

  private drawList(items: readonly TicketItemView[], running: readonly RunningMatterView[]): void {
    const head = el("header", "ticket-head");
    const pick = this.button("check", t("tickets.pick"), () => { this.picking = this.picking ? null : new Set(); this.draw(); });
    pick.setAttribute("aria-pressed", String(!!this.picking));
    head.append(el("strong", "", t("tickets.title")), pick, this.button("chevronRight", t("tickets.fold"), () => this.fold(true)));
    const scroll = el("div", "ticket-list");
    if (running.length) {
      scroll.append(el("div", "ticket-group", `${t("tickets.running")} ${running.length}`), ...running.map(matter => this.matter(matter)));
    }
    for (const group of GROUPS) {
      const rows = items.filter(item => item.state === group);
      if (!rows.length) continue;
      scroll.append(el("div", "ticket-group", `${t(`tickets.state.${group}`)} ${rows.length}`));
      for (const { item, depth } of tree(rows)) scroll.append(this.row(item, depth));
    }
    if (!items.length) scroll.append(el("div", "ticket-empty", t("tickets.empty")));
    this.root.replaceChildren(head, scroll);
    if (this.picking?.size) {
      const report = el("button", "ticket-report", t("tickets.report", { count: this.picking.size }));
      report.type = "button";
      report.addEventListener("click", () => { this.report(items.filter(item => this.picking?.has(item.id))); });
      this.root.append(report);
    }
  }

  /** One matter of 在跑: its workers, its registered runs and the step waiting on them. */
  private matter(matter: RunningMatterView): HTMLElement {
    const box = el("div", "run-matter");
    box.append(el("b", "run-title", matter.title));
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
        line.append(this.button("check", t("tickets.allow", { host }), () => this.send({ do: "allow", host })));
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
      box.append(line);
    }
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
    main.addEventListener("click", () => {
      if (this.picking) {
        if (!this.picking.delete(item.id)) this.picking.add(item.id);
      } else this.opened = item.id;
      this.draw();
    });
    if (this.picking) {
      const box = el("input");
      box.type = "checkbox";
      box.checked = this.picking.has(item.id);
      box.tabIndex = -1;
      line.append(box);
    }
    line.append(main);
    if (!this.picking) line.append(this.button("report", t("tickets.reportOne"), () => this.report([item])));
    unit.append(line);
    return unit;
  }

  /** Opens a report in the app's own view; the press must be the user's own (`data-url`, shim.ts). */
  private reportButton(url: string, title: string): HTMLButtonElement {
    const button = this.button("eye", t("tickets.openReport"), () => post({ type: "openReport", url, label: title }));
    button.dataset.url = url;
    return button;
  }

  /** One ticket in place of the list: its conclusion, how it got here and what is still unanswered. */
  private drawTicket(item: TicketItemView): void {
    const head = el("header", "ticket-head");
    head.append(this.button("chevronLeft", t("tickets.back"), () => { this.opened = null; this.draw(); }),
      el("strong", "ticket-title", item.id), ...(item.report ? [this.reportButton(item.report, item.title)] : []));
    const reply = item.replies.at(-1);
    if (reply) head.append(this.button("message", t("tickets.jump"), () => jumpTo(reply)));
    head.append(this.button("pen", t("tickets.ask"), () => this.ask(item.id)),
      this.button("report", t("tickets.reportOne"), () => this.report([item])),
      this.button("chevronRight", t("tickets.fold"), () => this.fold(true)));
    const detail = el("div", "ticket-list ticket-detail");
    detail.dataset.ticket = item.id;
    detail.append(el("div", "ticket-heading", item.title), el("div", "ticket-sub", t(`tickets.state.${item.state}`)),
      el("div", item.conclusion ? "ticket-text" : "ticket-text none", item.conclusion ?? t("tickets.noConclusion")));
    if (item.parts.length) {
      detail.append(el("div", "ticket-sub", t("tickets.path")));
      for (const part of item.parts) {
        const line = el("div", "ticket-part");
        const step = el("button", "ticket-step");
        step.type = "button";
        step.append(el("span", "ticket-id", part.id), ` ${part.conclusion ?? part.title}`);
        if (part.replies.length) step.append(el("span", "ticket-count", t("tickets.messages", { count: part.replies.length })));
        step.addEventListener("click", () => { if (part.replies[0]) jumpTo(part.replies[0]); });
        line.append(step, ...(part.report ? [this.reportButton(part.report, part.title)] : []));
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
    this.root.replaceChildren(head, detail);
  }

  /** The next message goes to this ticket (the composer says so, and × there takes it back). */
  private ask(ticket: string, words?: string): void {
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

  /** 整理成報告: the user's press is a message in the chat, and the bot runs the report writer as for any request. */
  private report(items: readonly TicketItemView[]): void {
    const about = items.find(item => item.id === this.opened) ?? items[0];
    if (!about) return;
    const key = items.map(item => item.id).join();
    if (this.reported.key === key && Date.now() - this.reported.at < REPORT_AGAIN_MS) return;
    this.reported = { key, at: Date.now() };
    const text = t("tickets.reportMessage", { tickets: items.map(item => `${item.id}「${item.title}」`).join("、") });
    const botID = this.state!.botID;
    this.picking = null;
    this.failed = "";
    const send = async () => {
      // The message is filed on the ticket it asks about.
      await composerHost?.configureModels?.(botID, { ticketTarget: about.id });
      if (composerHost) await composerHost.send({ type: "send", botID, text });
      else post({ type: "send", text });
    };
    void send().catch((error: unknown) => {
      this.reported = { key: "", at: 0 };
      this.failed = t("tickets.failed", { error: error instanceof Error ? error.message : String(error) });
      this.draw();
    });
    this.draw();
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

/** A group's tickets with each child under its parent, when the parent is in the same group. */
function tree(rows: readonly TicketItemView[]): { item: TicketItemView; depth: number }[] {
  const here = new Set(rows.map(row => row.id));
  const out: { item: TicketItemView; depth: number }[] = [];
  const add = (item: TicketItemView, depth: number) => {
    out.push({ item, depth });
    for (const child of rows.filter(row => row.parent === item.id)) add(child, Math.min(depth + 1, 4));
  };
  for (const item of rows.filter(row => !row.parent || !here.has(row.parent))) add(item, 0);
  return out;
}
