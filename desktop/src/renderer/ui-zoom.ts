// The page's zoom (View > Zoom In / Out, ⌘+ ⌘-) as the number `--ui-zoom` on the page root, for the few places that line up with something the
// window draws natively and so does not zoom: the macOS traffic lights keep their size and place, while every CSS px of the page scales.
// The sidebar toggle's position (styles/08-traffic-lights.css) divides its distance from the lights by this number. Without it the page
// is at zoom 1 (the stylesheet falls back to 1), which is also what the Web build has.

/** The custom property on the page root. */
export const UI_ZOOM_PROPERTY = "--ui-zoom";

/** One zoom level is a factor of 1.2; Electron's zoomIn / zoomOut roles move the level by 0.5, so the zooms the menu makes are 1.2 ** (k / 2). */
const STEP = 1.2 ** 0.5;
/** Levels of Chromium's range (a factor of 0.25 to 5), in half steps. */
const FIRST_STEP = -15;
const LAST_STEP = 17;
/** The widths are whole numbers, so the ratio is off by about 0.2% at the smallest window; a docked DevTools or any other width that is not a zoom step is further off. */
const TOLERANCE = 0.005;

/**
 * The page zoom from the window's width (`window.outerWidth`, in points: the window does not zoom) and the page's width (`window.innerWidth`,
 * in CSS px: it shrinks as the page zooms in). The window's content fills it (titleBarStyle hiddenInset), so the ratio is the zoom. A ratio
 * that is not one of the menu's zoom steps (a docked DevTools narrows the page; a missing or absurd width) reads as 1, the old behaviour.
 */
export function uiZoomFrom(outerWidth: number, innerWidth: number): number {
  if (!(outerWidth > 0) || !(innerWidth > 0) || !Number.isFinite(outerWidth) || !Number.isFinite(innerWidth)) return 1;
  const ratio = outerWidth / innerWidth;
  for (let step = FIRST_STEP; step <= LAST_STEP; step++) {
    const zoom = STEP ** step;
    if (Math.abs(ratio / zoom - 1) <= TOLERANCE) return Number(zoom.toFixed(4));
  }
  return 1;
}

interface ZoomWindow { outerWidth: number; innerWidth: number; addEventListener(type: "resize", listener: () => void): void; removeEventListener(type: "resize", listener: () => void): void }
interface ZoomRoot { style: { setProperty(name: string, value: string): void } }

/** Sets `--ui-zoom` on `root` now and on every resize (a zoom step resizes the page in CSS px); returns the function that stops it. */
export function followUiZoom(win: ZoomWindow, root: ZoomRoot): () => void {
  const apply = () => { root.style.setProperty(UI_ZOOM_PROPERTY, String(uiZoomFrom(win.outerWidth, win.innerWidth))); };
  apply();
  win.addEventListener("resize", apply);
  return () => win.removeEventListener("resize", apply);
}

if (typeof document !== "undefined" && typeof window !== "undefined") followUiZoom(window, document.documentElement);
