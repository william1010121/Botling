// A board's summary in the notes board style (chat/07-notes-board.css). A plugin's decoration can be the summary of the board it sits in (its
// renderer's `boardSummary`, decorations.ts). A past board with a ready summary shows the summary instead of its rows; the newest board shows its
// rows; a switch on the board's top-right edge goes between the two. Where the choice is kept, and the switch itself, are here.
//
// The choice is kept by summary (chat, plugin and decoration key), in memory for as long as the page runs: it must not jump when the chat is
// drawn again (a reply streaming, an older page put in front) or opened again. It is never written to a message and never asks a model.
import { t } from "./i18n";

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

const SVG = "http://www.w3.org/2000/svg";
/** Two small marks, no letters: lines of text (the whole board) or a sparkle (the summary): what pressing will show. */
function icon(doc: Document, lines: boolean): SVGElement {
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
  const path = doc.createElementNS(SVG, "path");
  path.setAttribute("d", lines ? "M2.5 4h11M2.5 8h11M2.5 12h7" : "M8 2v3.5M8 10.5V14M2 8h3.5M10.5 8H14M4.2 4.2l1.6 1.6M10.2 10.2l1.6 1.6M11.8 4.2l-1.6 1.6M5.8 10.2l-1.6 1.6");
  svg.append(path);
  return svg;
}

function press(tab: HTMLElement, button: HTMLButtonElement): void {
  const key = button.dataset.key;
  if (!key) return;
  setBoardMode(key, button.dataset.mode === "summary" ? "original" : "summary");
  tab.dispatchEvent(new CustomEvent(BOARD_MODE_EVENT, { bubbles: true }));
}

/**
 * Makes (or updates) a board's switch: `tab` is the zero-height list item before the board (null: not made yet), `marker` the summary's element
 * in the board (it carries `data-board-mode` and `data-board-key`), `empty` whether the board shows nothing. Only a change is written, so a
 * second call costs no DOM change. Returns the tab.
 */
export function syncTab(doc: Document, tab: HTMLElement | null, marker: HTMLElement, empty: boolean): HTMLElement {
  const mode = marker.dataset.boardMode === "original" ? "original" : "summary";
  const key = marker.dataset.boardKey ?? "";
  let element = tab;
  if (!element) {
    element = doc.createElement("div");
    element.className = "board-tab";
  }
  if (element.hidden !== empty) element.hidden = empty;
  let button = element.querySelector<HTMLButtonElement>(":scope > button");
  if (!button) {
    button = doc.createElement("button");
    button.type = "button";
    button.className = "board-tab-button";
    const owner = element;
    const self = button;
    button.addEventListener("click", () => press(owner, self));
    element.append(button);
  }
  // The label says what pressing does: from the summary, the whole board; from the board, the summary.
  const label = t(mode === "summary" ? "board.showFull" : "board.showSummary");
  if (button.title !== label) { button.title = label; button.setAttribute("aria-label", label); }
  if (button.dataset.mode !== mode || !button.firstChild) {
    button.dataset.mode = mode;
    button.replaceChildren(icon(doc, mode === "summary"));
  }
  if (button.dataset.key !== key) button.dataset.key = key;
  return element;
}
