// The page's zoom (View > Zoom In / Out, ⌘+ ⌘-) as the number `--ui-zoom` on the page root, for the few places that line up with something the
// window draws natively and so does not zoom: the macOS traffic lights keep their size and place, while every CSS px of the page scales.
// The sidebar toggle's position (styles/08-traffic-lights.css) divides its distance from the lights by this number; those rules apply only
// under the root's lights attribute, set on macOS (elsewhere the window has a native title bar and nothing covers the page).
// The zoom is Electron's own number (the preload's webFrame.getZoomFactor(), window.botling.zoomFactor), not a guess from window sizes:
// outerWidth / innerWidth only works while Chromium keeps outerWidth out of the zoom, and a docked DevTools breaks it.

/** The custom property on the page root. */
export const UI_ZOOM_PROPERTY = "--ui-zoom";
/** The root attribute that says the window's traffic lights sit over the page (macOS, titleBarStyle hiddenInset). */
export const TRAFFIC_LIGHTS_ATTRIBUTE = "data-traffic-lights";
/** Chromium's zoom range (a factor of 0.25 to 5); anything else is not a zoom. */
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 5;

/** The zoom the bridge's `zoomFactor()` returns, to 4 places; 1 when there is no such function, it throws, or its value is not a zoom. */
export function uiZoomFrom(read: unknown): number {
  if (typeof read !== "function") return 1;
  let zoom: unknown;
  try { zoom = read(); } catch { return 1; }
  if (typeof zoom !== "number" || !Number.isFinite(zoom) || zoom < MIN_ZOOM || zoom > MAX_ZOOM) return 1;
  return Number(zoom.toFixed(4));
}

interface ZoomBridge { platform?: unknown; zoomFactor?: unknown }
interface ZoomWindow { botling?: ZoomBridge; addEventListener(type: "resize", listener: () => void): void; removeEventListener(type: "resize", listener: () => void): void }
interface ZoomRoot { style: { setProperty(name: string, value: string): void }; setAttribute(name: string, value: string): void }

/**
 * Marks the root on macOS and sets `--ui-zoom` on it now and on every resize: a zoom step changes the page's width in CSS px, so Chromium
 * fires resize, and a zoom the page gets after it loaded (Chromium keeps the zoom per origin) does too. Returns the function that stops it.
 */
export function followUiZoom(win: ZoomWindow, root: ZoomRoot): () => void {
  const bridge = win.botling;
  if (bridge?.platform === "darwin") root.setAttribute(TRAFFIC_LIGHTS_ATTRIBUTE, "");
  const apply = () => { root.style.setProperty(UI_ZOOM_PROPERTY, String(uiZoomFrom(bridge?.zoomFactor))); };
  apply();
  win.addEventListener("resize", apply);
  return () => win.removeEventListener("resize", apply);
}

if (typeof document !== "undefined" && typeof window !== "undefined") followUiZoom(window as unknown as ZoomWindow, document.documentElement);
