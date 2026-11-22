// The notes board (the chat's second style, `chatStyle: "board"`): your line stays where it is (the right-hand bubble) and everything said
// after it, by anyone, until your next line, sits in one `.board` container under it: a height cap and a scroll of its own
// (chat/07-notes-board.css). `groupBoards` is the one step that wraps and unwraps; it runs after every state and is idempotent (a second
// pass changes nothing). Everything else walks the rows through rows.ts, so incremental drawing, `data-id` lookups, decorations and plugins
// see the same rows in the same order, with or without the wrappers.
//
//   your line   a `.row.user`, or the `.stamped` wrapper holding one: a child of the list, never inside a board (nothing is drawn for it)
//   .board      a div, a child of the list, holding every row after your line up to your next line (replies, decorations, the typing
//               bubble, call-in lines); `.board-empty` when none of them is shown (folded away, hidden): it takes no room
//   .board-tab  a zero-height div before a board whose summary is ready: the switch on the board's top-right edge (board-summary.ts)
//
// A row already drawn is never moved when it can stay: the wrapper that holds most of a run is reused, rows go in by position, and only a
// row that is out of place moves (a moved component frame loads again). In the Bubble style, and in a subagent's view, nothing is wrapped.

import { syncTab } from "./board-summary";
/** The switch's event (board-summary.ts), for the page (main.ts) to hear it without one more import line (main.ts is at the 800-line cap). */
export { BOARD_MODE_EVENT } from "./board-summary";
import { isBoard, isTab, rowsOf } from "./rows";

/**
 * Marks the newest message's row `latest`: its read marks stay in sight when the others show theirs only on hover.
 * `id` null (an empty chat): none.
 */
export function markLatest(list: HTMLElement, id: string | null): void {
  for (const row of list.querySelectorAll<HTMLElement>(".row.latest")) if (row.dataset.id !== id) row.classList.remove("latest");
  if (id === null) return;
  for (const row of list.querySelectorAll<HTMLElement>(".row")) if (row.dataset.id === id) row.classList.add("latest");
}

/** Your own line: a user row, or the timestamp wrapper that holds one. */
function isHead(element: HTMLElement): boolean {
  return element.classList.contains("row") ? element.classList.contains("user") : element.classList.contains("stamped") && !!element.querySelector(":scope > .row.user");
}

/** Not drawn now: folded behind a decoration, hidden by the page (the live rows when an older window is shown). */
function isHidden(element: HTMLElement): boolean {
  return element.hidden || element.style.display === "none" || element.classList.contains("decoration-folded");
}

/** Each board's switch (board-summary.ts), kept for as long as the board is: the same element and button on every state. */
const tabs = new WeakMap<HTMLElement, HTMLElement>();

/** A summary's element in a run: the decoration that made its board a summarized one (decorations.ts marks it `data-board-mode`). */
function summaryOf(rows: HTMLElement[]): HTMLElement | undefined {
  return rows.find((row) => !!row.dataset.boardMode);
}

/** Takes every board off (its rows go back into the list, in place) and every switch with them. */
function unwrap(list: HTMLElement): void {
  for (const child of [...list.children]) {
    if (isTab(child)) child.remove();
    else if (isBoard(child)) child.replaceWith(...child.childNodes);
  }
}

/**
 * Wraps each run of rows after your lines in a `.board`, and keeps your lines in the list. `on` false (the Bubble style, or a subagent's view,
 * which has no question rows): takes the boards off. Only what is out of place moves, so calling it after every state costs no DOM change when
 * nothing moved.
 */
export function groupBoards(list: HTMLElement, on = true): void {
  if (!on) { unwrap(list); return; }
  // What should be there: your lines, and between them the runs of everything else.
  const units: Array<HTMLElement | HTMLElement[]> = [];
  let run: HTMLElement[] | null = null;
  for (const row of rowsOf(list)) {
    if (isHead(row)) { units.push(row); run = null; } else if (run) run.push(row);
    else { run = [row]; units.push(run); }
  }
  const runs = units.filter((unit): unit is HTMLElement[] => Array.isArray(unit));
  // A run keeps the board that holds most of its rows (the first one, on a tie): the boards already there are not made again.
  const held: Array<{ run: HTMLElement[]; board: HTMLElement; count: number }> = [];
  for (const rows of runs) {
    const counts = new Map<HTMLElement, number>();
    for (const row of rows) {
      const parent = row.parentElement;
      if (parent && isBoard(parent) && parent.parentElement === list) counts.set(parent, (counts.get(parent) ?? 0) + 1);
    }
    for (const [board, count] of counts) held.push({ run: rows, board, count });
  }
  held.sort((a, b) => b.count - a.count);
  const boardOf = new Map<HTMLElement[], HTMLElement>();
  const taken = new Set<HTMLElement>();
  for (const { run: rows, board } of held) {
    if (boardOf.has(rows) || taken.has(board)) continue;
    boardOf.set(rows, board);
    taken.add(board);
  }
  for (const rows of runs) {
    if (!boardOf.has(rows)) boardOf.set(rows, Object.assign(list.ownerDocument.createElement("div"), { className: "board" }));
  }
  // Each board holds its run, in order. What else is in it (your line put in at its end, a row of another run) is left for the list below to move out.
  for (const rows of runs) {
    const board = boardOf.get(rows)!;
    const mine = new Set(rows);
    let at = board.firstElementChild;
    for (const row of rows) {
      while (at && at !== row && !mine.has(at as HTMLElement)) at = at.nextElementSibling;
      if (at === row) at = at.nextElementSibling;
      else board.insertBefore(row, at);
    }
  }
  // The list holds your lines and the boards, in order; a board that holds nothing any more goes.
  // A board with a ready summary has its switch just before it (a zero-height item: the gap before the board is as without it, chat/07-notes-board.css).
  const wanted: HTMLElement[] = [];
  for (const unit of units) {
    if (!Array.isArray(unit)) { wanted.push(unit); continue; }
    const board = boardOf.get(unit)!;
    const marker = summaryOf(unit);
    if (marker) {
      const tab = syncTab(list.ownerDocument, tabs.get(board) ?? null, marker, unit.every(isHidden));
      tabs.set(board, tab);
      wanted.push(tab);
    } else tabs.delete(board);
    wanted.push(board);
  }
  const keep = new Set<Element>(wanted);
  let at = list.firstElementChild;
  for (const unit of wanted) {
    while (at && at !== unit && !keep.has(at)) at = at.nextElementSibling;
    if (at === unit) at = at.nextElementSibling;
    else list.insertBefore(unit, at);
  }
  for (const child of [...list.children]) if (!keep.has(child)) child.remove();
  for (const [rows, board] of boardOf) board.classList.toggle("board-empty", rows.every(isHidden));
}
