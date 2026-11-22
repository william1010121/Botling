// The notes board (chat layout): each turn opens with your question row (the bot's face and your bubble) and everything said
// after it, by anyone, until your next line, sits on one board under it. The list stays flat (every row is still a direct
// child of #messages, so incremental drawing, `data-id` lookups, decorations and plugins are untouched): this file only puts
// classes on the children, and the stylesheet (chat/07-notes-board.css) draws the board from them.
//
//   .turn-head   your line (a `.row.user`, or the `.stamped` wrapper holding it): the question row; the current turn's one is
//                `.pinned` (sticky at the top of the page) while its board scrolls under it
//   .in-board    everything after it up to your next line (rows, decorations, the typing bubble, call-in lines)
//   .board-first / .board-last / .board-tail    the board's first and last child (rounded corners), and the last child of the
//                newest board (where a little room is kept below)
//
// A row folded away (decoration-folded, display: none) is not counted: the corners go on what is shown.

/**
 * Marks the newest message's row `latest`: its read marks stay in sight when the others show theirs only on hover.
 * `id` null (an empty chat): none.
 */
export function markLatest(list: HTMLElement, id: string | null): void {
  for (const row of list.querySelectorAll<HTMLElement>(".row.latest")) if (row.dataset.id !== id) row.classList.remove("latest");
  if (id === null) return;
  for (const row of list.querySelectorAll<HTMLElement>(".row")) if (row.dataset.id === id) row.classList.add("latest");
}

const CLASSES = ["turn-head", "in-board", "board-first", "board-last", "board-tail"] as const;

/** Your own line: a user row, or the timestamp wrapper that holds one. */
function isHead(element: HTMLElement): boolean {
  return element.classList.contains("row") ? element.classList.contains("user") : element.classList.contains("stamped") && !!element.querySelector(":scope > .row.user");
}

/** Not drawn now: folded behind a decoration, hidden by the page (the live rows when an older window is shown). */
function isHidden(element: HTMLElement): boolean {
  return element.hidden || element.style.display === "none" || element.classList.contains("decoration-folded");
}

/**
 * Puts the turn classes on the list's children. `on` false (a subagent's view, which has no question rows): clears them.
 * Only classes that change are touched, so calling it after every state costs no DOM change when nothing moved.
 */
export function markTurns(list: HTMLElement, on = true): void {
  const want = new Map<HTMLElement, Set<string>>();
  let board: HTMLElement[] = [];
  const close = () => {
    if (board.length) { want.get(board[0]!)!.add("board-first"); want.get(board[board.length - 1]!)!.add("board-last"); }
    board = [];
  };
  let lastShown: HTMLElement | null = null;
  const children = [...list.children] as HTMLElement[];
  for (const element of children) {
    const classes = new Set<string>();
    want.set(element, classes);
    if (!on || isHidden(element)) continue;
    lastShown = element;
    if (isHead(element)) {
      close();
      classes.add("turn-head");
    } else {
      classes.add("in-board");
      board.push(element);
    }
  }
  close();
  if (lastShown && want.get(lastShown)!.has("board-last")) want.get(lastShown)!.add("board-tail");
  for (const element of children) for (const name of CLASSES) element.classList.toggle(name, want.get(element)!.has(name));
}

/**
 * Pins the current turn's question row: the last one whose top has reached the page's top (or is about to be covered by the pinned one,
 * so the next question takes over as it arrives, not after it has slid under). Only that one is `.pinned` (sticky), so an earlier
 * question never shows from behind a later one that is shorter. Nothing is pinned while the first question is still in view.
 */
export function pinCurrentHead(scroller: HTMLElement, list: HTMLElement): void {
  const top = scroller.getBoundingClientRect().top;
  const heads = [...list.querySelectorAll<HTMLElement>(":scope > .turn-head")];
  let current: HTMLElement | null = null;
  for (const head of heads) {
    const reach = current ? current.offsetHeight : 0;
    if (head.getBoundingClientRect().top <= top + reach + 1) current = head;
    else break;
  }
  for (const head of heads) head.classList.toggle("pinned", head === current);
}

/**
 * The first of the list's children in view in `box` (the scroller's box), the row the reading place is kept by. Never the pinned
 * question row: its sticky box stays at the top whatever the scroll, so it cannot tell how far the page moved (a page of older lines
 * put in above would jump, and a chat you come back to would open at the turn's start instead of where you were).
 * `withId`: only a message's own row (one with `data-id`).
 */
export function rowInView(list: HTMLElement, box: { top: number; bottom: number }, withId = false): HTMLElement | undefined {
  return ([...list.children] as HTMLElement[]).find((row) => {
    if (row.classList.contains("pinned") || (withId && !row.dataset.id)) return false;
    const rect = row.getBoundingClientRect();
    return rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom;
  });
}
