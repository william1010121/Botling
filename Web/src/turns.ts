// The notes board (the chat's second style, `chatStyle: "board"`): your line stays where it is (the right-hand bubble) and everything
// said after it, by anyone, until your next line, sits on one board under it. The list stays flat (every row is still a direct
// child of #messages, so incremental drawing, `data-id` lookups, decorations and plugins are untouched): this file only puts
// classes on the children, and the stylesheet (chat/07-notes-board.css) draws the board from them.
//
//   .turn-head   your line (a `.row.user`, or the `.stamped` wrapper holding it): it ends the board before it, nothing is drawn for it
//   .in-board    everything after it up to your next line (rows, decorations, the typing bubble, call-in lines)
//   .board-first / .board-last    the board's first and last child (rounded corners)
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

const CLASSES = ["turn-head", "in-board", "board-first", "board-last"] as const;

/** Your own line: a user row, or the timestamp wrapper that holds one. */
function isHead(element: HTMLElement): boolean {
  return element.classList.contains("row") ? element.classList.contains("user") : element.classList.contains("stamped") && !!element.querySelector(":scope > .row.user");
}

/** Not drawn now: folded behind a decoration, hidden by the page (the live rows when an older window is shown). */
function isHidden(element: HTMLElement): boolean {
  return element.hidden || element.style.display === "none" || element.classList.contains("decoration-folded");
}

/**
 * Puts the turn classes on the list's children. `on` false (the Bubble style, or a subagent's view, which has no question rows): clears them.
 * Only classes that change are touched, so calling it after every state costs no DOM change when nothing moved.
 */
export function markTurns(list: HTMLElement, on = true): void {
  const want = new Map<HTMLElement, Set<string>>();
  let board: HTMLElement[] = [];
  const close = () => {
    if (board.length) { want.get(board[0]!)!.add("board-first"); want.get(board[board.length - 1]!)!.add("board-last"); }
    board = [];
  };
  const children = [...list.children] as HTMLElement[];
  for (const element of children) {
    const classes = new Set<string>();
    want.set(element, classes);
    if (!on || isHidden(element)) continue;
    if (isHead(element)) {
      close();
      classes.add("turn-head");
    } else {
      classes.add("in-board");
      board.push(element);
    }
  }
  close();
  for (const element of children) for (const name of CLASSES) element.classList.toggle(name, want.get(element)!.has(name));
}
