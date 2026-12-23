// Ticket mode in chat: the switch and the next message's ticket beside the input box, the ticket's number on a filed
// reply, and 我在做什麼, the list beside the chat. All of it is drawn from ChatState.tickets.
import { post } from "./bridge";
import { composerHost, type ModelChange } from "./composer-host";
import { el, icon, iconButton } from "./inline-card";
import { t } from "./i18n";
import { jumpTo } from "./message-body";
import type { ChatState, TicketItemView } from "./types";

const FOLDED = "botling.tickets.folded";
const GROUPS = ["open", "waiting", "done"] as const;
/** A window this narrow has no room beside the chat: the list is a strip until opened, and then ends above the input box. */
const NARROW = "(max-width: 640px)";
/** A second press on 整理成報告 within this time asks for nothing more. */
const REPORT_AGAIN_MS = 5000;

function configure(botID: string, change: ModelChange, failed: (reason: string) => void) {
  void composerHost?.configureModels?.(botID, change).catch((error: unknown) => failed(error instanceof Error ? error.message : String(error)));
}

/** The switch like the visual-replies one, and where the next message is expected to go (one press to change). */
export class TicketControls {
  readonly button = iconButton("ticket", "");
  readonly target = el("select", "ticket-target");
  private botID = "";
  private on = false;
  private drawn = "";

  constructor() {
    // The visual-replies switch's look (composer-submit.ts), not the plain icon button's.
    this.button.className = "graphic-mode ticket-mode";
    this.button.append(el("span", "graphic-switch"));
    this.button.hidden = this.target.hidden = true;
    this.button.addEventListener("click", () => configure(this.botID, { ticketMode: !this.on }, reason => { this.button.title = t("tickets.failed", { error: reason }); }));
    this.target.addEventListener("change", () => configure(this.botID, { ticketTarget: this.target.value || null }, reason => { this.target.title = t("tickets.failed", { error: reason }); }));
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

/** The ticket numbers on replies and the list beside the chat. */
export class TicketPanel {
  private readonly root = el("aside", "ticket-panel");
  private state: ChatState | null = null;
  private opened: string | null = null;
  private picking: Set<string> | null = null;
  private readonly narrow = window.matchMedia?.(NARROW);
  private foldedWide = globalThis.localStorage?.getItem(FOLDED) === "1";
  private foldedNarrow = true;
  private reported = { key: "", at: 0 };
  private drawn = "";
  private failed = "";

  constructor(private readonly host: TicketHost) {
    this.root.hidden = true;
    document.body.append(this.root);
    this.narrow?.addEventListener("change", () => { if (this.state) this.draw(); });
    const composer = document.getElementById("composer-slot");
    // The narrow window's opened list stops where the input box begins.
    if (composer && typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => this.root.style.setProperty("--ticket-bottom", `${window.innerHeight - composer.getBoundingClientRect().top}px`)).observe(composer);
    }
  }

  update(state: ChatState, list: HTMLElement): void {
    if (state.botID !== this.state?.botID) { this.opened = null; this.picking = null; this.failed = ""; }
    this.state = state;
    this.label(list);
    this.draw();
  }

  /** The number of the ticket a reply is filed on, on the reply. */
  private label(list: HTMLElement): void {
    const state = this.state!;
    const of = new Map<string, TicketItemView>();
    if (state.ticketMode === true && !state.subagent) for (const item of state.tickets?.items ?? []) for (const reply of item.replies) of.set(reply, item);
    for (const row of list.querySelectorAll<HTMLElement>(".row.bot[data-id]")) {
      const item = of.get(row.dataset.id!);
      const body = row.querySelector<HTMLElement>(".bot-bubble, .bot-body");
      let label = row.querySelector<HTMLButtonElement>(".ticket-label");
      if (!item || !body) { label?.remove(); continue; }
      if (!label || label.parentElement !== body) {
        label?.remove();
        label = el("button", "ticket-label");
        label.type = "button";
        label.addEventListener("click", () => {
          this.opened = label!.textContent;
          this.fold(false);
        });
        body.prepend(label);
      }
      if (label.textContent !== item.id) label.textContent = item.id;
      label.title = item.title;
    }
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

  private draw(): void {
    const state = this.state!;
    const shown = state.ticketMode === true && !state.subagent;
    this.root.hidden = !shown;
    document.body.classList.toggle("tickets-open", shown && !this.folded);
    document.body.classList.toggle("tickets-folded", shown && this.folded);
    if (!shown) return;
    const items = state.tickets?.items ?? [];
    const drawn = JSON.stringify([items, this.folded, this.opened, this.picking && [...this.picking], this.failed, state.botID]);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    this.root.classList.toggle("folded", this.folded);
    if (this.folded) {
      const open = this.button("ticket", t("tickets.title"), () => this.fold(false));
      this.root.replaceChildren(open, el("span", "ticket-count", String(items.filter(item => item.state !== "done").length)));
      return;
    }
    const head = el("header", "ticket-head");
    const pick = this.button("check", t("tickets.pick"), () => { this.picking = this.picking ? null : new Set(); this.draw(); });
    pick.setAttribute("aria-pressed", String(!!this.picking));
    head.append(el("strong", "", t("tickets.title")), pick, this.button("chevronRight", t("tickets.fold"), () => this.fold(true)));
    const scroll = el("div", "ticket-list");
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
    if (this.failed) this.root.append(el("div", "ticket-failed", this.failed));
  }

  private button(name: Parameters<typeof icon>[0], title: string, press: () => void) {
    return iconButton(name, title, press, "ticket-icon");
  }

  private row(item: TicketItemView, depth: number): HTMLElement {
    const unit = el("div", "ticket-unit");
    unit.dataset.ticket = item.id;
    unit.style.setProperty("--depth", String(depth));
    const line = el("div", "ticket-row");
    const main = el("button", "ticket-main");
    main.type = "button";
    main.setAttribute("aria-expanded", String(this.opened === item.id));
    const name = el("span", "ticket-name");
    name.append(el("span", "ticket-id", item.id), ` ${item.title}`);
    main.append(name);
    if (item.conclusion) main.append(el("span", "ticket-conclusion", item.conclusion));
    main.addEventListener("click", () => {
      if (this.picking) {
        if (!this.picking.delete(item.id)) this.picking.add(item.id);
      } else {
        this.opened = this.opened === item.id ? null : item.id;
        const reply = item.replies.at(-1);
        if (this.opened && reply) jumpTo(reply);
      }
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
    if (this.opened === item.id && !this.picking) {
      const detail = this.detail(item);
      if (detail.childElementCount) unit.append(detail);
    }
    return unit;
  }

  /** How it got here (the tickets merged into it) and what is still unanswered; the conclusion is on the row above. */
  private detail(item: TicketItemView): HTMLElement {
    const detail = el("div", "ticket-detail");
    if (item.parts.length) {
      detail.append(el("div", "ticket-sub", t("tickets.path")));
      for (const part of item.parts) {
        const step = el("button", "ticket-step");
        step.type = "button";
        step.append(el("span", "ticket-id", part.id), ` ${part.conclusion ?? part.title}`);
        if (part.replies.length) step.append(el("span", "ticket-count", t("tickets.messages", { count: part.replies.length })));
        step.addEventListener("click", () => { if (part.replies[0]) jumpTo(part.replies[0]); });
        detail.append(step);
      }
    }
    if (item.open.length) {
      detail.append(el("div", "ticket-sub", t("tickets.openQuestions")));
      for (const question of item.open) {
        const ask = el("button", "ticket-step", question);
        ask.type = "button";
        // Only fills the box, on this ticket: the user sends it.
        ask.addEventListener("click", () => {
          configure(this.state!.botID, { ticketTarget: item.id }, reason => { this.failed = t("tickets.failed", { error: reason }); this.draw(); });
          this.fill(question);
        });
        detail.append(ask);
      }
    }
    return detail;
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
