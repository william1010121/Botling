// Back from an open chat on a phone (docs/remote-v1.md): the browser's own back (iOS's edge gesture, Android's button)
// closes the chat through one history entry; a Home Screen app has no such gesture, so there an edge swipe from the left
// does it. The swipe starts at the very edge and gives up as soon as the finger moves more down than across, so it never
// takes a vertical scroll.

/** One history entry for the open chat. */
export interface Nav {
  /** `depth`: how many of the page's entries there are with this one. */
  push(depth?: number): void;
  /** `steps` entries at once (default 1), as one pop. */
  back(steps?: number): void;
  onPop(run: () => void): void;
  /** The page is on one of these entries (left there by a reload): true, or how deep. */
  onChat?(): boolean | number;
}

export class ChatHistory {
  private pushed = false;
  /** Pops of our own `back` still to come: not the user's. */
  private ignore = 0;
  /** What lies over the page (a preview, the settings page and its sub page), each with an entry of its own above the chat's: back closes the top one first. */
  private readonly over: Array<() => void> = [];
  /** The chat was closed under something lying over it: its entry goes once that is gone. */
  private stale = false;

  /** `adopt`: the chat on whose entry a reload left the page is about to be opened again, so the entry is kept. */
  constructor(private readonly nav: Nav | null, close: () => void, adopt = false) {
    nav?.onPop(() => {
      if (this.ignore > 0) { this.ignore--; return; }
      const run = this.over.pop();
      if (run) {
        run();
        if (this.stale && !this.over.length) { this.stale = false; this.pushed = false; this.pop(1); }
        return;
      }
      if (!this.pushed) return;
      this.pushed = false;
      close();
    });
    // A reload inside a chat starts at the list on that chat's entry: it goes, or the first back would do nothing.
    const left = nav?.onChat?.();
    if (!left) return;
    const depth = typeof left === "number" ? left : 1;
    if (!adopt) { this.pop(depth); return; }
    this.pushed = true;
    if (depth > 1) this.pop(depth - 1);
  }

  /** Takes our own entries off; its one pop is not the user's. */
  private pop(steps: number): void {
    this.ignore++;
    if (steps > 1) this.nav!.back(steps);
    else this.nav!.back();
  }

  private push(): void {
    this.nav!.push((this.pushed ? 1 : 0) + this.over.length);
  }

  /** A chat was opened on a phone. */
  opened(): void {
    this.stale = false;
    if (!this.nav || this.pushed) return;
    this.pushed = true;
    this.push();
  }

  overlayOpened(close: () => void): void {
    if (!this.nav) return;
    this.over.push(close);
    this.push();
  }

  /** The top `levels` overlays were closed by the page itself. */
  overlayClosed(levels = 1): void {
    const gone = this.over.splice(Math.max(0, this.over.length - levels)).length;
    if (!this.nav || !gone) return;
    const chat = this.stale && !this.over.length;
    if (chat) { this.stale = false; this.pushed = false; }
    this.pop(gone + (chat ? 1 : 0));
  }

  /** The chat was closed by the page itself: its entry goes too. */
  closed(): void {
    if (!this.nav || !this.pushed) return;
    if (this.over.length) { this.stale = true; return; }
    this.pushed = false;
    this.pop(1);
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
