// The rows of a message list, through the board wrappers. In the board style (chat/07-notes-board.css) the rows after your line sit in one
// `.board` container, a direct child of #messages; everywhere else the rows are the list's own children. The chat's loops (incremental drawing,
// decorations, the speed on the latest reply) must not care which: they walk the list's rows with these, which step into a board and out of it and
// skip a board that holds nothing, so the same code is right in both styles (in the Bubble style there is no wrapper and every step is a sibling step).
//
// Your own line, the list's other children and the board itself are `units`: the children of the list. The reading place is kept by unit (a board
// does not move when you scroll inside it; a row inside it does). A board's switch (`.board-tab`, board-summary.ts) is neither: every walk skips it.

/** A board wrapper (turns.ts `groupBoards` makes them): by its class, nothing else. */
export function isBoard(node: Element | null | undefined): node is HTMLElement {
  return !!node && node.classList.contains("board");
}

/** A board's switch (board-summary.ts): a zero-height list child before its board; it is no row and no unit with an id. */
export function isTab(node: Element | null | undefined): boolean {
  return !!node && node.classList.contains("board-tab");
}

/** The first row of `root` (a list, or a board): into a board, over one that holds nothing. */
export function firstRow(root: ParentNode): HTMLElement | null {
  for (let node = root.firstElementChild; node; node = node.nextElementSibling) {
    if (isTab(node)) continue;
    if (!isBoard(node)) return node as HTMLElement;
    const found = firstRow(node);
    if (found) return found;
  }
  return null;
}

/** The last row of `root`, the same way. */
export function lastRow(root: ParentNode): HTMLElement | null {
  for (let node = root.lastElementChild; node; node = node.previousElementSibling) {
    if (isTab(node)) continue;
    if (!isBoard(node)) return node as HTMLElement;
    const found = lastRow(node);
    if (found) return found;
  }
  return null;
}

function step(from: Element, forward: boolean): HTMLElement | null {
  let at: Element = from;
  for (;;) {
    for (let node = forward ? at.nextElementSibling : at.previousElementSibling; node; node = forward ? node.nextElementSibling : node.previousElementSibling) {
      if (isTab(node)) continue;
      if (!isBoard(node)) return node as HTMLElement;
      const found = forward ? firstRow(node) : lastRow(node);
      if (found) return found;
    }
    // The end of a board: on from the board itself.
    const parent = at.parentElement;
    if (!parent || !isBoard(parent)) return null;
    at = parent;
  }
}

/** The row after `row` in the list (the next unit's first row when `row` ends its board), or null. */
export function nextRow(row: Element): HTMLElement | null {
  return step(row, true);
}

/** The row before `row` in the list, or null. */
export function prevRow(row: Element): HTMLElement | null {
  return step(row, false);
}

/** Every row of `root`, in order. */
export function rowsOf(root: ParentNode): HTMLElement[] {
  const rows: HTMLElement[] = [];
  for (let row = firstRow(root); row; row = nextRow(row)) rows.push(row);
  return rows;
}

/** Puts `row` last among the rows of `list` (in the newest board, after its last row); nothing moves when it is there already. */
export function putLast(list: HTMLElement, row: HTMLElement): void {
  const last = lastRow(list);
  if (last === row) return;
  if (last) last.after(row);
  else list.append(row);
}

/** The child of `list` that holds `element` (the element itself, or its board), or null when it is not in the list. */
export function unitOf(list: HTMLElement, element: Element): HTMLElement | null {
  for (let node: Element | null = element; node; node = node.parentElement) if (node.parentElement === list) return node as HTMLElement;
  return null;
}

/** A unit's message id: its own, or that of the first row inside it that has one (a board, a timestamp wrapper); null when it has none. */
export function unitId(unit: HTMLElement): string | null {
  return unit.dataset.id ?? unit.querySelector<HTMLElement>(".row[data-id]")?.dataset.id ?? null;
}
