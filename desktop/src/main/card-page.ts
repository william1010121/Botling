// Content Security Policies for the botling-card:// pages main serves (component, panel and result pages)
// and the types of files a result page may load beside it.

/**
 * A library component's page (Web/src's `componentPage`): its own inline scripts and styles run,
 * pictures come only as data:/blob: or from botling-card://image/ (pictures its data named), and
 * it reaches nothing else — no network, no frames, no forms, no workers.
 */
export const COMPONENT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob: botling-card:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  // Only result pages (the 「網頁預覽卡片」 card's frame, Phase 5c): main serves files inside an artifacts folder there.
  "frame-src botling-card://preview",
  "child-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/**
 * A plugin panel's page (its web part in a sandboxed frame): as COMPONENT_CSP, plus `blob:` scripts so
 * the plugin's module (its own source text, given by the core) can be imported, and frames of card pages
 * (botling-card://page/<token>, the tiles `ccb.tile` asks for; main serves each token once, under
 * COMPONENT_CSP, so a tile frames nothing further). Still no network, forms or workers; the frame is
 * `sandbox="allow-scripts"` (opaque origin).
 */
export const PAGE_URL = "botling-card://page/";

/**
 * Whether a frame may load `url` as a tile of a plugin's panel (`ccb.tile`): a component page (never a panel's)
 * in a frame whose parent is a panel page the app page itself holds, started by that panel (or by nothing). `kind`
 * is what main served under a token. Every other card page loads only in the app page or the chat page.
 */
export function tileNavigation(url: string, parent: { url: string; childOfApp: boolean } | null, byParent: boolean, kind: (token: string) => "panel" | "component" | null): boolean {
  const token = (page: string) => (page.startsWith(PAGE_URL) ? page.slice(PAGE_URL.length).split(/[?#/]/)[0] || null : null);
  const tile = token(url);
  const panel = parent ? token(parent.url) : null;
  return !!tile && !!panel && !!parent?.childOfApp && byParent && kind(tile) === "component" && kind(panel) === "panel";
}

/** A registered panel may put a static inline document in its own iframe (research ticket reports). */
export function panelReportNavigation(
  url: string, parent: { url: string; childOfApp: boolean } | null, byParent: boolean, isTicketPanel: (token: string) => boolean,
): boolean {
  if (url !== "about:srcdoc" || !parent?.childOfApp || !byParent || !parent.url.startsWith(PAGE_URL)) return false;
  return isTicketPanel(parent.url.slice(PAGE_URL.length));
}

/**
 * Whether a frame may load a result page (botling-card://preview/) as a preview card's frame: started by the card's own
 * component page (or by nothing), which is either in the chat page, or a card inside a plugin's panel page the app page
 * itself holds (the Note tab's cards, `ccb.card`, in a main tab's panel). The shell's own viewer is checked apart.
 */
export function cardPreviewNavigation<F extends { url: string; parent: F | null }>(parent: F | null, initiator: F | null, mainFrame: F,
  chatFrame: (frame: F | null) => boolean, kind: (token: string) => "panel" | "component" | null): boolean {
  const token = (page: string) => (page.startsWith(PAGE_URL) ? page.slice(PAGE_URL.length).split(/[?#/]/)[0] || null : null);
  if (!parent || (initiator && initiator !== parent)) return false;
  const card = token(parent.url);
  if (!card) return false;
  if (chatFrame(parent.parent)) return true;
  const panel = parent.parent ? token(parent.parent.url) : null;
  return !!panel && parent.parent!.parent === mainFrame && kind(card) === "component" && kind(panel) === "panel";
}

export const PANEL_CSP = COMPONENT_CSP
  .replace("script-src 'unsafe-inline'", "script-src 'unsafe-inline' blob:")
  .replace("frame-src botling-card://preview", "frame-src botling-card://preview botling-card://page/");
