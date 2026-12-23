// Back from an open chat on a phone (docs/remote-v1.md): the browser's own back (iOS's edge gesture, Android's button)
// closes the chat through one history entry; a Home Screen app has no such gesture, so there an edge swipe from the left
// does it. The swipe starts at the very edge and gives up as soon as the finger moves more down than across, so it never
// takes a vertical scroll.

/** One history entry for the open chat. */
export interface Nav {
  push(): void; back(): void; onPop(run: () => void): void;
  /** The page is on a chat's entry (left there by a reload). */
  onChat?(): boolean;
}

export class ChatHistory {
  private pushed = false;
  /** Pops of our own `back` still to come: not the user's. */
  private ignore = 0;
  /** A preview over the page has an entry of its own, above the chat's: back closes it first. */
  private over: (() => void) | null = null;

  constructor(private readonly nav: Nav | null, close: () => void) {
    nav?.onPop(() => {
      if (this.ignore > 0) { this.ignore--; return; }
      if (this.over) {
        const run = this.over;
        this.over = null;
        run();
        return;
      }
      if (!this.pushed) return;
      this.pushed = false;
      close();
    });
    // A reload inside a chat starts at the list on that chat's entry: it goes, or the first back would do nothing.
    if (nav?.onChat?.()) { this.ignore++; nav.back(); }
  }

  /** A chat was opened on a phone. */
  opened(): void {
    if (!this.nav || this.pushed) return;
    this.pushed = true;
    this.nav.push();
  }

  overlayOpened(close: () => void): void {
    if (!this.nav || this.over) return;
    this.over = close;
    this.nav.push();
  }

  /** The preview was closed by the page itself. */
  overlayClosed(): void {
    if (!this.nav || !this.over) return;
    this.over = null;
    this.ignore++;
    this.nav.back();
  }

  /** The chat was closed by the page itself: its entry goes too. */
  closed(): void {
    if (!this.nav || !this.pushed) return;
    this.pushed = false;
    this.ignore++;
    this.nav.back();
  }
}

/** Starts within this of the left edge (px). */
const EDGE = 32;
/** Moved this far (px) before the swipe is told from a scroll. */
const SLOP = 10;
/** Let go past this (px): back. */
const FAR = 80;

/** A wide table or code block read further right: a swipe to the right there scrolls it back, it does not leave the chat. */
function scrolledSideways(from: EventTarget | null, area: Element): boolean {
  for (let el = from instanceof Element ? from : null; el && el !== area; el = el.parentElement) if (el.scrollLeft > 0) return true;
  return false;
}

export function edgeSwipe(area: HTMLElement, moved: HTMLElement, enabled: () => boolean, onBack: () => void): void {
  let start: { x: number; y: number } | null = null;
  let across = false;
  let dx = 0;
  const end = (go: boolean): void => {
    start = null;
    moved.style.removeProperty("transform");
    if (go && across && dx > FAR) onBack();
    across = false;
    dx = 0;
  };
  area.addEventListener("touchstart", (event) => {
    end(false);
    const touch = event.touches[0];
    if (event.touches.length === 1 && touch && touch.clientX <= EDGE && enabled() && !scrolledSideways(event.target, area)) start = { x: touch.clientX, y: touch.clientY };
  }, { passive: true });
  area.addEventListener("touchmove", (event) => {
    const touch = event.touches[0];
    if (!start || !touch) return;
    dx = Math.max(0, touch.clientX - start.x);
    const dy = Math.abs(touch.clientY - start.y);
    if (!across) {
      if (dy > SLOP && dy >= dx) { start = null; return; }
      if (dx <= SLOP || dx < dy * 1.5) return;
      across = true;
    }
    event.preventDefault();
    moved.style.transform = `translateX(${dx}px)`;
  }, { passive: false });
  area.addEventListener("touchend", () => end(true), { passive: true });
  area.addEventListener("touchcancel", () => end(false), { passive: true });
}
