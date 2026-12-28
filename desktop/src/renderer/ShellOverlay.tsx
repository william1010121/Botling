import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

// Shell surfaces that cover chat share this lifetime contract, including body portals, task
// timelines and the folded rail's face peek (a tip outside it is drawn under the native chat).
// No class names, roles or individual feature selectors participate in native stacking.
// An overlay may say which box it covers (`area`, page CSS px): it then hides only the native views under that box, so the
// auto-hide title bar does not hide the browser page beside the chat. With no area, or an area it cannot measure, it covers all.
export interface OverlayBox { x: number; y: number; width: number; height: number }
interface Entry { revealImmediately: boolean; hover: boolean; area: (() => OverlayBox | null) | null }
const overlays = new Map<symbol, Entry>();
const listeners = new Set<() => void>();
const meets = (a: OverlayBox, b: OverlayBox) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const covers = (entry: Entry, target: OverlayBox | undefined) => {
  if (!target || !entry.area) return true;
  // An area that throws, or has a number that is not finite, is an area it cannot measure: it covers (a native view draws over the DOM).
  try {
    const area = entry.area();
    return !area || !Object.values(area).every(Number.isFinite) || meets(area, target);
  } catch { return true; }
};
/** Whether an overlay is open; with `target`, whether one covers that box (a native view's bounds). */
export const shellOverlayActive = (target?: OverlayBox) => [...overlays.values()].some((entry) => covers(entry, target));
export const shellOverlayRevealImmediately = (target?: OverlayBox) => [...overlays.values()].some((entry) => entry.revealImmediately && covers(entry, target));
/** Whether that box is covered only by overlays that hovering alone brought up: those do not take the keyboard. */
export const shellOverlayHoverOnly = (target?: OverlayBox) => {
  const covering = [...overlays.values()].filter((entry) => covers(entry, target));
  return covering.length > 0 && covering.every((entry) => entry.hover);
};
export function subscribeShellOverlays(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
/** `hover`: the pointer alone brings this overlay up (no press, no key), so typing elsewhere goes on under it. */
export function ShellOverlay({ children, active = true, revealImmediately = false, hover = false, area }: {
  children: ReactNode; active?: boolean; revealImmediately?: boolean; hover?: boolean; area?: () => OverlayBox | null }) {
  // The latest area getter, read when a native view asks (the box can move while the overlay is open).
  const areaRef = useRef(area);
  areaRef.current = area;
  const hasArea = !!area;
  useLayoutEffect(() => {
    if (!active) return;
    const token = Symbol();
    overlays.set(token, { revealImmediately, hover, area: hasArea ? () => areaRef.current?.() ?? null : null }); for (const listener of listeners) listener();
    return () => { overlays.delete(token); for (const listener of listeners) listener(); };
  }, [active, revealImmediately, hover, hasArea]);
  return <>{children}</>;
}
/** Body portals must use this instead of an unregistered createPortal. */
export function shellPortal(children: ReactNode, container: Element = document.body) {
  return createPortal(<ShellOverlay>{children}</ShellOverlay>, container);
}
