// A board's summary in the notes board style (chat/07-notes-board.css). A plugin's decoration can be the summary of the board it sits in (its
// renderer's `boardSummary`, decorations.ts). A past board with a ready summary shows the summary instead of its rows; the newest board shows its
// rows; a switch on the board's top-left edge goes between the two. Where the choice is kept, and the switch itself, are here.
//
// Every board with a reply has the switch (user, 2026-11-22: 「每一個白板都可以按…我可以手動觸發的」). With a ready summary it goes between summary and
// rows. With none, pressing it asks the plugin for one (`boardAsk`, decorations.ts); it shows busy until the summary is ready (the board then turns
// to it) or failed, and a press on a failed one asks again. What is being asked is kept here, by your line before the board.
//
// A summary goes stale when its board grows after it was made (user, 2026-11-22: 「過時後可重按重新統整」). The toggle stays what it was (summary and
// rows both reachable); a second small button beside it, there only while the summary is stale or being made again, asks for the whole board again
// (`stale`, then busy and failed as for a board with no summary). The old summary stays shown until the new one is ready.
//
// The choice is kept by summary (chat, plugin and decoration key), in memory for as long as the page runs: it must not jump when the chat is
// drawn again (a reply streaming, an older page put in front) or opened again. It is never written to a message. Drawing, toggling and opening a
// chat never ask a model: only a press on a switch with no summary does.
import { t, type Key } from "./i18n";

export type BoardMode = "summary" | "original";

/** Most choices kept: the oldest go first (a chat's old boards are rarely switched). */
const LIMIT = 400;
const chosen = new Map<string, BoardMode>();

/** What a summary's board shows now: the person's choice, or the default (the summary for a past board, the rows for the newest). */
export function boardMode(key: string, newest: boolean): BoardMode {
  return chosen.get(key) ?? (newest ? "original" : "summary");
}

export function setBoardMode(key: string, mode: BoardMode): void {
  chosen.delete(key);
  chosen.set(key, mode);
  while (chosen.size > LIMIT) chosen.delete(chosen.keys().next().value as string);
}

/** Sent from the switch (a bubbling event on the list): the page (main.ts, one line: it is at the 800-line cap) draws the decorations again with the new mode, then sorts the boards and their switches. */
export const BOARD_MODE_EVENT = "ccb-board-mode";
/** Sent from a switch with no summary when it is pressed (`detail: { head }`, your line before the board): the page asks the plugin for one (turns.ts `watchBoards`). */
export const BOARD_ASK_EVENT = "ccb-board-ask";

/** How long an ask may stay unanswered (no summary, no failure) before the switch says failed: the summarizer's own limit is 60 s. */
export const ASK_LIMIT_MS = 120_000;

/**
 * What a plugin says about a board summary: not ready and still being written, or failed; or ready but `stale` (the board grew after it was made), or
 * ready while a new one is being written or failed (`loading`, `failed`). `run` grows with each try, so an old failure is not the answer to a new press.
 */
export interface BoardStatus { status: "loading" | "failed" | "stale"; run: number }

/**
 * Asks in flight by your line before the board: `from` is the run of the failure the press retried (-1: none); `written` once the page saw the summary
 * being written for it (a summary that was being written and then is gone, with no failure, was dropped by the plugin: the press is over); `key` the
 * summary the press is to replace ("" for a board with none): that one, still stale, is not the answer.
 */
const asking = new Map<string, { from: number; at: number; written: boolean; key: string }>();
/** Asks that failed to start (the plugin refused or the call failed); a decoration's own failure is its status. */
const failedAsks = new Set<string>();

export function resetBoardAsks(): void {
  asking.clear();
  failedAsks.clear();
}

/** Starts an ask; false when one is already in flight (a second press, a double tap, does nothing). */
function startAsk(head: string, from: number, key: string): boolean {
  if (asking.has(head)) return false;
  failedAsks.delete(head);
  asking.set(head, { from, at: Date.now(), written: false, key });
  return true;
}

/** Is a press on the board of `head` still waiting for its summary (the limit's timer, turns.ts `watchBoards`, sorts again only then). */
export function askWaiting(head: string): boolean {
  return asking.has(head);
}

/** The ask could not start. */
export function failAsk(head: string): void {
  if (asking.delete(head)) failedAsks.add(head);
}

/**
 * What the page saw of the summary `key` on the board of `head`: `"ready"` answers a press (true: the board turns to its summary, whatever its
 * default), and so does a `stale` one that is not the summary the press was to replace (a new one the board outgrew while it was written); a failure
 * of a newer run than the press retried answers it too (the switch then shows the failure); anything else leaves it waiting.
 */
export function settleAsk(head: string | null, seen: "ready" | BoardStatus | undefined, key = ""): boolean {
  const entry = head ? asking.get(head) : undefined;
  if (!head || !entry || !seen) return false;
  // (The summary the press was to replace, still stale, answers nothing: it is still the one drawn.)
  if (seen === "ready" || (seen.status === "stale" && key !== "" && key !== entry.key)) { asking.delete(head); failedAsks.delete(head); return true; }
  if (seen.status === "failed" && seen.run > entry.from) asking.delete(head);
  else if (seen.status === "loading") entry.written = true;
  return false;
}

export type TabMode = BoardMode | "idle" | "busy" | "failed" | "stale";

/** What a board's switch is, from what is on the page for it. */
export interface TabInfo {
  /** The ready summary's mode (null: no ready summary). */
  mode: BoardMode | null;
  key: string;
  /** Your line before the board (null: none is drawn). */
  head: string | null;
  /** A summary not ready that is being written or failed; or, with a ready summary, that it is stale or being made again. */
  status: BoardStatus | null;
}

/** What a press in flight, a summary being written and a failure say about a board: busy, failed, or null (nothing to show). */
function pending(info: TabInfo): "busy" | "failed" | null {
  const entry = info.head ? asking.get(info.head) : undefined;
  if (entry && Date.now() - entry.at > ASK_LIMIT_MS) failAsk(info.head!);
  // The summary was being written and is gone with no failure (your next line found the board changed, the plugin dropped it): nothing pending again.
  // (With an old summary still there, that is its `stale` status again.)
  else if (entry && entry.written && (!info.status || info.status.status === "stale")) asking.delete(info.head!);
  else if (entry) return "busy";
  if (info.status?.status === "loading") return "busy";
  if (info.status?.status === "failed" || (info.head && failedAsks.has(info.head))) return "failed";
  return null;
}

/** The toggle (or, with no summary, the button that asks for one): the summary's mode when there is a ready one, otherwise what is pending, otherwise idle. */
function tabMode(info: TabInfo): TabMode {
  return info.mode ?? pending(info) ?? "idle";
}

/** The second button, only beside a ready summary that has a status (stale, or being made again) and only when your line before the board is known to ask about. */
function redoMode(info: TabInfo): TabMode | null {
  if (!info.mode || !info.head || !info.status) return null;
  return pending(info) ?? "stale";
}

const SVG = "http://www.w3.org/2000/svg";
const MARKS = {
  /** Lines of text: the whole board. */
  lines: "M2.5 4h11M2.5 8h11M2.5 12h7",
  /** A sparkle: the summary (to show it, or to make it). */
  sparkle: "M8 2v3.5M8 10.5V14M2 8h3.5M10.5 8H14M4.2 4.2l1.6 1.6M10.2 10.2l1.6 1.6M11.8 4.2l-1.6 1.6M5.8 10.2l-1.6 1.6",
  /** An open ring (it turns: the page's own `spin`). */
  spinner: "M8 2a6 6 0 1 0 6 6",
  /** A circle with an exclamation mark. */
  failed: "M8 2.2a5.8 5.8 0 1 0 0 11.6 5.8 5.8 0 0 0 0-11.6ZM8 5v3.4M8 11h.01",
  /** An arrow going round: make it again (the summary is stale). */
  redo: "M13.5 8a5.5 5.5 0 1 1-1.6-3.9L13.5 5.5M13.5 2.5v3h-3",
};
const LABELS: Record<TabMode, Key> = {
  summary: "board.showFull", original: "board.showSummary", idle: "board.summarize", busy: "board.summarizing", failed: "board.summarizeFailed", stale: "board.stale",
};
/** Small marks, no letters: what pressing will show (lines or sparkle), a sparkle to make one, a ring while it is made, an alert when it failed, an arrow to make it again. */
function icon(doc: Document, mode: TabMode): SVGElement {
  const svg = doc.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  if (mode === "busy") svg.setAttribute("class", "board-tab-spinner");
  const path = doc.createElementNS(SVG, "path");
  path.setAttribute("d", mode === "summary" ? MARKS.lines : mode === "busy" ? MARKS.spinner : mode === "failed" ? MARKS.failed : mode === "stale" ? MARKS.redo : MARKS.sparkle);
  svg.append(path);
  return svg;
}

/** Writes a button's state: only what changed. */
function paint(doc: Document, button: HTMLButtonElement, mode: TabMode): void {
  const label = t(LABELS[mode]);
  if (button.title !== label) { button.title = label; button.setAttribute("aria-label", label); }
  if ((button.getAttribute("aria-busy") === "true") !== (mode === "busy")) {
    if (mode === "busy") button.setAttribute("aria-busy", "true"); else button.removeAttribute("aria-busy");
  }
  if (button.dataset.mode !== mode || !button.firstChild) {
    button.dataset.mode = mode;
    button.replaceChildren(icon(doc, mode));
  }
}

function press(tab: HTMLElement, button: HTMLButtonElement): void {
  const mode = button.dataset.mode;
  if (mode === "busy") return;
  if (mode === "idle" || mode === "failed" || mode === "stale") {
    // No summary, or a stale one: ask for one (the page, `watchBoards`, passes it on). The button is busy from this press, whatever the plugin answers.
    const head = button.dataset.head;
    if (!head || !startAsk(head, Number(button.dataset.run ?? -1), button.dataset.key ?? "")) return;
    paint(tab.ownerDocument, button, "busy");
    tab.dispatchEvent(new CustomEvent(BOARD_ASK_EVENT, { bubbles: true, detail: { head } }));
    return;
  }
  const key = button.dataset.key;
  if (!key) return;
  setBoardMode(key, mode === "summary" ? "original" : "summary");
  tab.dispatchEvent(new CustomEvent(BOARD_MODE_EVENT, { bubbles: true }));
}

/**
 * Makes (or updates) a board's switch: `tab` is the zero-height list item before the board (null: not made yet), `info` what is on the page for the
 * board (`TabInfo`: the summary's mode and key, your line before it, a summary still being written or failed), `empty` whether the board shows
 * nothing. Only a change is written, so a second call costs no DOM change. Returns the tab.
 */
export function syncTab(doc: Document, tab: HTMLElement | null, info: TabInfo, empty: boolean): HTMLElement {
  let element = tab;
  if (!element) {
    element = doc.createElement("div");
    element.className = "board-tab";
  }
  if (element.hidden !== empty) element.hidden = empty;
  let button = element.querySelector<HTMLButtonElement>(":scope > button:not(.board-tab-redo)");
  if (!button) button = addButton(doc, element, "board-tab-button");
  // The label says what pressing does: the whole board, the summary, or make one.
  paint(doc, button, tabMode(info));
  if (button.dataset.key !== info.key) button.dataset.key = info.key;
  const head = info.head ?? "";
  if (button.dataset.head !== head) button.dataset.head = head;
  const run = String(info.status?.status === "failed" ? info.status.run : -1);
  if (button.dataset.run !== run) button.dataset.run = run;
  // The second button: a summary that is stale (or being made again) can be asked for again; the toggle above is untouched.
  const again = redoMode(info);
  let redo = element.querySelector<HTMLButtonElement>(":scope > button.board-tab-redo");
  if (again) {
    redo ??= addButton(doc, element, "board-tab-button board-tab-redo");
    paint(doc, redo, again);
    if (redo.dataset.key !== info.key) redo.dataset.key = info.key;
    if (redo.dataset.head !== head) redo.dataset.head = head;
    if (redo.dataset.run !== run) redo.dataset.run = run;
  } else redo?.remove();
  return element;
}

/** A button of the switch (the toggle, or the second one), pressing as `press` says. */
function addButton(doc: Document, owner: HTMLElement, className: string): HTMLButtonElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = className;
  button.addEventListener("click", () => press(owner, button));
  owner.append(button);
  return button;
}
