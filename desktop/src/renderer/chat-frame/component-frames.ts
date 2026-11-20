// Component frames for the reused chat page. Web/src draws each library component in an
// `<iframe sandbox="allow-scripts" srcdoc=…>` holding its template and the `ccb` runtime
// (components.ts `componentPage`). A srcdoc frame inherits the chat page's CSP, which allows no
// inline script, so here such a page is handed to main instead (`card.page`, through the app
// page), which serves it from `botling-card://page/<token>` under its own strict CSP; the frame
// stays sandboxed (opaque origin, no storage, no bridge, no network). Web/src's own listener in
// the chat page still finds the frame by its window and handles every `ccb` call, as in 1.x;
// what it posts goes through the app page and the core, which decide what it may do.
//
// Frames without scripts (`sandbox=""`, a summary's source snapshots) keep their srcdoc.
import { WEB, type FrameMessage } from "./protocol";
import { componentHostPage, showInHost } from "../web-pages";
import { toShell, fromShell, nativeChat } from "./transport";

const native = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "srcdoc")!;
let next = 0;
const waiting = new Map<number, (url: string | null, why?: string) => void>();
const pageOf = new WeakMap<HTMLIFrameElement, string>();

/** Pages handed over so far (for tests). */
export const handed = { count: 0 };

/** The url main serves the page at, or why there is none (shown in the frame once the hand-over is given up). */
type Handed = { url: string } | { why: string };

function page(html: string): Promise<Handed> {
  const id = ++next;
  return new Promise((resolve) => {
    waiting.set(id, (url, why) => resolve(url ? { url } : { why: why ?? "主程式沒有提供頁面" }));
    const message: FrameMessage = { botling: "page", id, html };
    if (!toShell(message)) { waiting.delete(id); resolve({ why: `送不出去（連線未就緒，或頁面太大：${Math.ceil(html.length / 1000)} KB）` }); }
  });
}

fromShell(message => {
  if (message?.botling !== "page") return;
  const resolve = waiting.get(message.id);
  if (!resolve) return;
  waiting.delete(message.id);
  resolve(message.url);
});

nativeChat?.subscribe(packet => {
  if ("unbound" in packet) { for (const resolve of waiting.values()) resolve(null, "連線中斷"); waiting.clear(); }
});

/** When a refused or lost hand-over is tried again, in ms (the shell may be rebinding, or main busy); after the last the frame says it failed. */
const retryAfter = [500, 1_500, 4_000, 10_000, 30_000];
/** What a frame was served: the url it was given and whether that url has loaded once (a later load is a reload). */
const served = new WeakMap<HTMLIFrameElement, { url: string; loaded: boolean }>();
const watched = new WeakSet<HTMLIFrameElement>();
/** The newest hand-over of each frame: an older one (an earlier page, or the same page asked for again) stops at its next step. */
const generation = new WeakMap<HTMLIFrameElement, number>();
/** Frames showing the failure note in their srcdoc (that attribute beats `src`, so a new page takes it off first). */
const failed = new WeakSet<HTMLIFrameElement>();

/** What a frame shows once its page could not be handed over: a visible note instead of a blank box. A static page, no script; `why` is one of this file's own sentences (no outside text). */
function failurePage(why: string): string {
  return `<!doctype html><meta charset="utf-8"><style>:root{color-scheme:light dark}body{margin:0;padding:12px;font:13px/1.5 system-ui,sans-serif;color:CanvasText;background:transparent}b{display:block}small{opacity:.7;word-break:break-word}</style><b>卡片載入失敗</b><small>${why}</small>`;
}

/**
 * Hands `html` to the shell and gives the frame the url main serves it at. A hand-over the wire refused (a page too big for it, the
 * chat not bound just then) or main did not answer leaves the frame with no src, a blank box the chat page believes is built, so it is
 * asked again a few times, and after the last the frame shows the reason (`failurePage`). `main` serves one page per html, so asking
 * again for a page it still has gives the url the frame has. `generation`: only the newest hand-over of a frame goes on.
 */
function hand(frame: HTMLIFrameElement, html: string, attempt = 0, own = (generation.get(frame) ?? 0) + 1): void {
  generation.set(frame, own);
  void page(html).then((handed) => {
    if (generation.get(frame) !== own) return;
    if ("why" in handed) {
      const delay = retryAfter[attempt];
      if (delay !== undefined) setTimeout(() => { if (generation.get(frame) === own) hand(frame, html, attempt + 1, own); }, delay);
      // A frame that has loaded a page before (this was a reload) shows what it loaded, or the browser's own "Not found"; only one that never got a page is blank.
      else if (!served.has(frame)) showFailure(frame, handed.why);
      return;
    }
    if (served.get(frame)?.url === handed.url) return;
    served.set(frame, { url: handed.url, loaded: false });
    frame.setAttribute("src", handed.url);
  });
}

/** The frame says the card did not load. A frame with no `served` entry: its own load is no reload, so this does not start the hand-over again. */
function showFailure(frame: HTMLIFrameElement, why: string): void {
  failed.add(frame);
  native.set!.call(frame, failurePage(why));
}

/** A load after the first of its url is a reload (the frame was moved in the page, or loaded a page main had dropped): its page is handed over again. */
function watchReloads(frame: HTMLIFrameElement): void {
  if (watched.has(frame)) return;
  watched.add(frame);
  frame.addEventListener("load", () => {
    const own = served.get(frame);
    const html = pageOf.get(frame);
    if (!own || html === undefined) return;
    if (!own.loaded) { own.loaded = true; return; }
    hand(frame, html);
  });
}

Object.defineProperty(HTMLIFrameElement.prototype, "srcdoc", {
  configurable: true,
  enumerable: native.enumerable,
  get(this: HTMLIFrameElement) {
    return pageOf.get(this) ?? native.get!.call(this);
  },
  set(this: HTMLIFrameElement, html: string) {
    const sandbox = this.getAttribute("sandbox") ?? "";
    if (!sandbox.split(/\s+/).includes("allow-scripts")) {
      native.set!.call(this, html);
      return;
    }
    const value = String(html);
    pageOf.set(this, value);
    handed.count++;
    // Botling Web: the bridge's sandboxed frame host draws it (no server page, no command).
    if (WEB) { showInHost(this, componentHostPage(value)); return; }
    served.delete(this);
    if (failed.delete(this)) this.removeAttribute("srcdoc");
    watchReloads(this);
    hand(this, value);
  },
});

// A component frame is a page of its own (another process): the pointer over it does not make the chat page's
// holder around it :hover, so a hover bar over a frame (a preview card's quick entry, a pinned card's
// tools) would never show. The component page says when the pointer enters and leaves it (`ccb: "hover"`): the
// holder gets `.hovered` then, which frame.css treats as :hover (Phase 5c).
window.addEventListener("message", (event: MessageEvent) => {
  const data = event.data as { ccb?: unknown; on?: unknown } | null;
  if (!data || data.ccb !== "hover") return;
  for (const frame of document.querySelectorAll<HTMLIFrameElement>("iframe.component-frame")) {
    if (frame.contentWindow !== event.source) continue;
    frame.closest(".preview-holder, .pin-holder")?.classList.toggle("hovered", data.on === true);
  }
});
