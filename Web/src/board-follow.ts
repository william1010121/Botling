// The newest board follows its own bottom while a reply streams (the notes board style, chat/07-notes-board.css): each board scrolls inside
// itself (a height cap), so the page's own follow of the bottom cannot do it. The same rule as the page's (main.ts `followBottom`): at the very
// bottom (4px) it follows; scrolling up 80px or more stops it; back at the bottom starts it again. Only the newest board follows (the last child
// of the list, when no line of yours comes after it); an older board stays where you left it. The state is per board (a WeakMap), so a board
// scrolled up is not the next one's business. The page's own follow is untouched: scroll events do not bubble, so the page never sees these.
import { isBoard } from "./rows";

/** How far from the bottom (px) still counts as being at it when scrolling up (the page's `bottomSlack`). */
const slack = 80;
/** Back at the bottom this close: follows again. */
const atBottom = 4;

interface Follow { stuck: boolean; top: number }

const distance = (board: HTMLElement) => board.scrollHeight - board.scrollTop - board.clientHeight;

/**
 * Whether a wheel turn over a board is the board's own: it can still scroll that way. At its edge, over no board, or over one with no room to
 * scroll (shorter than its cap), it goes on to the page.
 */
export function boardTakesWheel(event: Pick<WheelEvent, "target" | "deltaY">): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const board = target.closest<HTMLElement>(".board");
  if (!isBoard(board) || board.scrollHeight <= board.clientHeight) return false;
  return event.deltaY < 0 ? board.scrollTop > 0 : event.deltaY > 0 && distance(board) > 1;
}

export class BoardFollow {
  private readonly states = new WeakMap<HTMLElement, Follow>();
  private watcher: ResizeObserver | null = null;
  private watching: HTMLElement | null = null;

  constructor(private readonly list: HTMLElement) {
    // Capture: a scroll does not bubble.
    list.addEventListener("scroll", (event) => this.scrolled(event.target), { capture: true, passive: true });
  }

  /** The board that follows: the list's last child, when it is a board. */
  private newest(): HTMLElement | null {
    const last = this.list.lastElementChild;
    return isBoard(last) ? last : null;
  }

  private state(board: HTMLElement): Follow {
    let found = this.states.get(board);
    if (!found) { found = { stuck: true, top: 0 }; this.states.set(board, found); }
    return found;
  }

  /** Whether `board` follows its bottom now. */
  stuck(board: HTMLElement): boolean {
    return this.state(board).stuck;
  }

  private scrolled(target: EventTarget | null): void {
    if (!(target instanceof HTMLElement) || !isBoard(target)) return;
    const found = this.state(target);
    const top = target.scrollTop;
    const left = distance(target);
    if (left < atBottom) found.stuck = true;
    else if (top < found.top && left >= slack) found.stuck = false;
    found.top = top;
  }

  private toBottom(board: HTMLElement): void {
    board.scrollTop = board.scrollHeight;
    this.state(board).top = board.scrollTop;
  }

  /** The newest board's bottom again, if it follows. */
  private follow(): void {
    const board = this.newest();
    if (board && this.state(board).stuck) this.toBottom(board);
  }

  /** After the list changed: follows the newest board, and watches its size and its rows' (a card's frame sizing itself, an image loading). */
  update(): void {
    const board = this.newest();
    if (board !== this.watching) {
      this.watcher?.disconnect();
      this.watcher = null;
      this.watching = board;
    }
    if (!board) return;
    if (!this.watcher && typeof ResizeObserver === "function") this.watcher = new ResizeObserver(() => this.follow());
    if (this.watcher) {
      this.watcher.disconnect();
      this.watcher.observe(board);
      for (const row of board.children) this.watcher.observe(row);
    }
    this.follow();
  }
}
