// The right pane's rows of what is at work now (`waits.view`): a worker or one of the bot's commands, what it waits for,
// the newest line of its output, how long it has run and since when nothing new came, and a button that asks the bot
// about it. Drawn inside the ticket pane (tickets.ts), with ticket mode on or off.
import { formatDuration } from "../../desktop/src/contract/duration";
import type { WaitRow } from "../../desktop/src/contract/waits";
import { post } from "./bridge";
import { language, t } from "./i18n";
import { el, icon, iconButton, stateIcons } from "./inline-card";

/** How long after a press the button stays off when no message of yours has shown up. */
const ASK_HOLD_MS = 15_000;

const span = (ms: number) => formatDuration(Math.max(0, ms), { style: "rounded", lang: language() });

function glyph(row: WaitRow): string {
  if (row.stalled) return icon("alert");
  switch (row.on.type) {
    case "command": return icon("terminal");
    case "monitor": return icon("eye");
    case "agent": return icon("bot");
    case "check": return icon("clock");
    case "apiRetry": return icon("retry");
    case "process": return stateIcons.pending;
    default: return stateIcons.running;
  }
}

/** What it waits for in words; a worker just at work: its latest step, or that it is at work. */
function what(row: WaitRow): string {
  if (row.on.type === "working") return row.on.text || t("waits.on.working");
  const kind = t(`waits.on.${row.on.type}`);
  return row.on.text && row.on.type !== "process" ? `${kind} · ${row.on.text}` : kind;
}

function since(row: WaitRow, now: number): string {
  if (row.on.type === "check") {
    return row.broken ? t("waits.broken") : row.lastCheck !== undefined ? t("waits.checked", { time: span(now - row.lastCheck) }) : t("waits.unchecked");
  }
  if (row.changedAt === undefined) return "";
  const time = span(now - row.changedAt);
  return row.stalled ? t("waits.stalled", { time }) : now - row.changedAt < 60_000 ? t("waits.fresh") : t("waits.quiet", { time });
}

/** The question the ask button sends; the output is quoted as data. */
export function askMessage(row: WaitRow): string {
  const asked = t("waits.askMessage", { name: row.name, what: what(row) });
  return row.line ? `${asked}\n${t("waits.askOutput")}\n> ${row.line.slice(0, 200)}` : asked;
}

export class WaitList {
  /** Each row on screen, kept while nothing it shows changes (so a button keeps the cursor). */
  private readonly shown = new Map<string, { key: string; element: HTMLElement }>();
  /** Rows asked about: your newest line then, and when. */
  private readonly asked = new Map<string, { after: string; at: number }>();
  /** Your newest line in the chat now: a new one ends the hold. */
  lastYours = "";

  clear(): void {
    this.shown.clear();
    this.asked.clear();
  }

  private held(id: string): boolean {
    const asked = this.asked.get(id);
    return !!asked && asked.after === this.lastYours && Date.now() - asked.at < ASK_HOLD_MS;
  }

  /** A press on a worker's row opens the worker, as its row in the worker list does. */
  opens(element: HTMLElement, row: WaitRow): void {
    if (row.kind !== "worker") return;
    element.classList.add("opens");
    element.addEventListener("click", event => {
      if (!(event.target as Element).closest(".wait-ask, .ticket-icon")) post({ type: "openSubagent", id: row.id });
    });
  }

  askButton(row: WaitRow): HTMLButtonElement {
    const button = iconButton("message", t("waits.ask"), () => {
      if (this.held(row.id)) return;
      this.asked.set(row.id, { after: this.lastYours, at: Date.now() });
      button.disabled = true;
      post({ type: "askWaiting", id: row.id, text: askMessage(row) });
    }, "ticket-icon wait-ask");
    button.disabled = this.held(row.id);
    return button;
  }

  /** The lines under a row's name: what it waits for, its newest output, and how fresh that is. */
  details(row: WaitRow): HTMLElement[] {
    const parts = [el("div", "wait-what", what(row))];
    parts[0]!.title = what(row);
    if (row.line) {
      const line = el("div", "wait-line", row.line);
      line.title = row.line;
      parts.push(line);
    } else if (!row.unread && (row.on.type === "command" || row.on.type === "monitor")) {
      parts.push(el("div", "wait-none", t(row.output ? "waits.noOutputYet" : "waits.noOutput")));
    }
    const words = since(row, Date.now());
    if (words) parts.push(el("div", row.stalled || row.broken ? "wait-since stalled" : "wait-since", words));
    return parts;
  }

  elapsed(row: WaitRow): string {
    return span(Date.now() - row.startedAt);
  }

  row(row: WaitRow): HTMLElement {
    const key = JSON.stringify([row, this.elapsed(row), since(row, Date.now()), this.held(row.id), language()]);
    const known = this.shown.get(row.id);
    if (known?.key === key) return known.element;
    const element = el("div", `wait-row${row.real ? " real" : ""}${row.stalled ? " stalled" : ""}`);
    element.dataset.wait = row.id;
    const top = el("div", "wait-top");
    const mark = el("span", "run-icon");
    mark.innerHTML = glyph(row);
    mark.title = row.on.type === "working" ? t("waits.on.working") : t(`waits.on.${row.on.type}`);
    mark.setAttribute("aria-label", mark.title);
    const name = el(row.kind === "worker" ? "button" : "span", "wait-name", row.name);
    if (name instanceof HTMLButtonElement) name.type = "button";
    name.title = row.name;
    top.append(mark, name, el("small", "run-value", this.elapsed(row)), this.askButton(row));
    element.append(top, ...this.details(row));
    this.opens(element, row);
    this.shown.set(row.id, { key, element });
    return element;
  }
}
