// The newest board follows its own bottom while a reply streams (the notes board style, chat/07-notes-board.css): each board scrolls inside
// itself (a height cap), so the page's own follow of the bottom cannot do it. The same rule as the page's (main.ts `followBottom`): at the very
// bottom (4px) it follows; a wheel turned up over it, or dragging its scrollbar up 80px or more, stops it; back at the bottom starts it again. Only the newest board follows (the last child
// of the list, when no line of yours comes after it); an older board stays where you left it. The state is per board (a WeakMap), so a board
// scrolled up is not the next one's business. The page's own follow is untouched: scroll events do not bubble, so the page never sees these.
// One downward gesture does not stop at a board's end (`carry`): Chromium keeps a whole wheel gesture on the box it started in, so what a box
// cannot use is passed on by hand, a board to the page, the page to the newest board.
import { isBoard } from "./rows";

/** How far from the bottom (px) still counts as being at it when scrolling up (the page's `bottomSlack`). */
const slack = 80;
/** Back at the bottom this close: follows again. */
const atBottom = 4;

interface Follow { stuck: boolean; top: number }

/** Where you read inside a board: its first row in view, and how far below the board's top edge that row is (px). */
export interface BoardPlace { row: Element; top: number }

const distance = (board: HTMLElement) => board.scrollHeight - board.scrollTop - board.clientHeight;

/** Wheel turns this close together (ms) are one gesture: what Chromium allows a wheel without gesture phases. */
const gestureGap = 500;

/** A downward gesture: the board it started in (null: the page's), where the page and the newest board were left, and the board last under the pointer. */
interface Gesture { at: number; board: HTMLElement | null; pageTop: number; pageHeight: number; newestTop: number; over: Element | null; overTop: number }

/** Whether something smaller than a board under the pointer (a long command, a text area) can still scroll down: then the turn is its own. */
function innerTakesWheel(target: EventTarget | null, page: HTMLElement): boolean {
  for (let box = target instanceof Element ? target : null; box && box !== page; box = box.parentElement) {
    if (box instanceof HTMLElement && !isBoard(box) && distance(box) > 1 && /auto|scroll/.test(getComputedStyle(box).overflowY)) return true;
  }
  return false;
}

/**
 * Whether a wheel turn over a board is the board's own: it can still scroll that way. At its edge, over no board, or over one with no room to
 * scroll (shorter than its cap), it goes on to the page.
 */
export function boardTakesWheel(event: Pick<WheelEvent, "target" | "deltaY">): boolean {
  return wheelBoard(event) !== null;
}

/** The board a wheel turn scrolls (`boardTakesWheel`), or null when the turn is the page's. */
function wheelBoard(event: Pick<WheelEvent, "target" | "deltaY">): HTMLElement | null {
  const target = event.target;
  if (!(target instanceof Element)) return null;
  const board = target.closest<HTMLElement>(".board");
  if (!isBoard(board) || board.scrollHeight <= board.clientHeight) return null;
  return (event.deltaY < 0 ? board.scrollTop > 0 : event.deltaY > 0 && distance(board) > 1) ? board : null;
}

export class BoardFollow {
  private readonly states = new WeakMap<HTMLElement, Follow>();
  private watcher: ResizeObserver | null = null;
  private watching: HTMLElement | null = null;
  private gesture: Gesture | null = null;

  constructor(private readonly list: HTMLElement) {
    // Capture: a scroll does not bubble.
    list.addEventListener("scroll", (event) => this.scrolled(event.target), { capture: true, passive: true });
    // A wheel turned up over a board that can still scroll up is you reading back in it: that board stops following at once, as the page does
    // on a wheel up (main.ts `readBack`). The 80px rule alone is for dragging its scrollbar: a trackpad's small steps would each be pulled back
    // to the bottom by the next streamed line before they added up to 80px.
    list.addEventListener("wheel", (event) => {
      const board = event.deltaY < 0 ? wheelBoard(event) : null;
      if (board) this.state(board).stuck = false;
    }, { passive: true });
    // On the page, not the list: a turn in the margin beside the boards counts too.
    const page = list.closest<HTMLElement>("#scroller");
    page?.addEventListener("wheel", (event) => this.carry(event, page), { passive: true });
  }

  /**
   * Passes on what a downward turn's own box cannot use. A gesture that started in a board stays that board's for Chromium even at its end, so
   * the page is moved for it; once the page is at its end too, the newest board takes the turn (Chromium keeps a gesture that started on the
   * page there). Nothing is prevented, so nothing is scrolled twice: the page moving by itself shows that Chromium has it (a new gesture), and it
   * is left to it. Upward turns are never passed on.
   */
  private carry(event: WheelEvent, page: HTMLElement): void {
    const newest = this.newest();
    if (!newest || event.deltaY <= 0 || event.ctrlKey || Math.abs(event.deltaX) > event.deltaY || innerTakesWheel(event.target, page)) {
      this.gesture = null;
      return;
    }
    if (!this.gesture || event.timeStamp - this.gesture.at > gestureGap) this.gesture = {
      at: 0, board: wheelBoard(event), pageTop: page.scrollTop, pageHeight: page.scrollHeight, newestTop: newest.scrollTop, over: null, overTop: 0 };
    const gesture = this.gesture;
    gesture.at = event.timeStamp;
    // Another board under the pointer has moved: Chromium is scrolling it (the next flick started on it inside the pause, and the page had
    // brought it there), so the turns are that board's now and the page is not moved as well.
    const over = event.target instanceof Element ? event.target.closest(".board") : null;
    if (over instanceof HTMLElement && over === gesture.over && over !== gesture.board && Math.abs(over.scrollTop - gesture.overTop) > 1) gesture.board = over;
    gesture.over = over;
    gesture.overTop = over?.scrollTop ?? 0;
    // A board taken off the page while the gesture runs (an older window paged away) is still where Chromium holds it: it has no room, so on.
    const board = gesture.board;
    // Another height: rows were put in or taken out, and the page was moved to keep your place, not by the gesture.
    if (page.scrollHeight !== gesture.pageHeight) { gesture.pageHeight = page.scrollHeight; gesture.pageTop = page.scrollTop; }
    // Still scrolling inside the board it started in.
    if (board && distance(board) > 1) { gesture.pageTop = page.scrollTop; return; }
    if (distance(page) > 1) {
      if (!board) return;
      if (Math.abs(page.scrollTop - gesture.pageTop) > 1) { gesture.board = null; return; }
      page.scrollTop += event.deltaY;
      gesture.pageTop = page.scrollTop;
    } else if (board !== newest && distance(newest) > 1) {
      // Moved by itself: Chromium is scrolling it (a new gesture started on it).
      if (Math.abs(newest.scrollTop - gesture.newestTop) > 1) { gesture.board = newest; return; }
      newest.scrollTop += event.deltaY;
      gesture.newestTop = newest.scrollTop;
      if (over === newest) gesture.overTop = newest.scrollTop;
    }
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

  /**
   * The place you read inside `board` (main.ts keeps it with the page's reading place while an older or newer page is put in): its first row
   * in view. Null when no row of it is in view.
   */
  placeIn(board: HTMLElement): BoardPlace | null {
    const frame = board.getBoundingClientRect();
    for (const row of board.children) {
      const rect = row.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > frame.top && rect.top < frame.bottom) return { row, top: rect.top - frame.top };
    }
    return null;
  }

  /**
   * Scrolls the board that holds `place.row` so that row is where it was in it again (older rows put in front of it in the same board, or rows
   * taken off its top, do not move what you read). Not the newest board while it follows its bottom: there the bottom is the place. Nothing when
   * the row is gone or no longer in a board.
   */
  keep(place: BoardPlace): void {
    const board = place.row.parentElement;
    if (!place.row.isConnected || !isBoard(board) || (board === this.newest() && this.state(board).stuck)) return;
    const shift = place.row.getBoundingClientRect().top - board.getBoundingClientRect().top - place.top;
    if (!shift) return;
    board.scrollTop += shift;
    this.state(board).top = board.scrollTop;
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
