// A plugin view's side of live sources (contract/live-source.ts, the host's `api.live`): look while visible, let go when not.
// "Visible" is the element on screen (an IntersectionObserver: another tab, a folded part or scrolled away is not) and the
// page shown (`document.hidden`: a minimized window is not). While both hold, `tick` runs now and every `everyMs`; when either
// stops, `hidden` runs once (the view tells its program part to unwatch). Nothing runs while hidden.
export type { LiveProgress, LiveReading } from "./live-source";

export const LIVE_TICK_MS = 5_000;

type Observer = { observe(element: Element): void; disconnect(): void };
export interface VisibilityWorld {
  doc: { hidden: boolean; addEventListener(type: "visibilitychange", fn: () => void): void; removeEventListener(type: "visibilitychange", fn: () => void): void };
  observe(element: Element, onChange: (onScreen: boolean) => void): Observer;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const browser = (): VisibilityWorld => ({
  doc: document,
  observe: (element, onChange) => {
    const observer = new IntersectionObserver((entries) => {
      const last = entries.at(-1);
      if (last) onChange(last.isIntersecting);
    });
    observer.observe(element);
    return observer;
  },
  setInterval: (fn, ms) => window.setInterval(fn, ms),
  clearInterval: (handle) => window.clearInterval(handle as number),
});

/** Runs `tick` while `element` is visible (see the head of this file); returns a stop that also calls `hidden` if it was visible. */
export function whileVisible(element: Element, tick: () => void, hidden: () => void, options: { everyMs?: number; world?: VisibilityWorld } = {}): () => void {
  const world = options.world ?? browser();
  const everyMs = options.everyMs ?? LIVE_TICK_MS;
  let onScreen = false, timer: unknown = null, stopped = false;
  const update = () => {
    const visible = !stopped && onScreen && !world.doc.hidden;
    if (visible && timer === null) {
      timer = world.setInterval(tick, everyMs);
      tick();
    } else if (!visible && timer !== null) {
      world.clearInterval(timer);
      timer = null;
      hidden();
    }
  };
  const observer = world.observe(element, (value) => { onScreen = value; update(); });
  world.doc.addEventListener("visibilitychange", update);
  return () => {
    if (stopped) return;
    stopped = true;
    observer.disconnect();
    world.doc.removeEventListener("visibilitychange", update);
    update();
  };
}

/** A view's id for `api.live.watch` (a lease key): new for each shown view. */
export function liveViewId(): string {
  return `v${crypto.randomUUID().replace(/-/g, "")}`;
}
