// A worker's live progress card (`ticket step … --card FILE`): an HTML file the worker writes once, shown by the view in
// place of the default live area of the question's progress (progress.ts `custom`). The app does the refreshing: each
// reading of the ticket's `--watch` (host.ts "live", every 5 s while shown) is posted into the card, which draws it as it
// likes and keeps its own state between posts (the frame is not reloaded on a poll).
//
// The frame: `sandbox="allow-scripts"` only (an opaque origin: no same-origin, forms, popups, modals, top navigation or
// downloads), and the document starts with CARD_CSP (no network: inline script and style, data: images and fonts), before
// any of the worker's markup. The app's frame guard refuses a frame navigating itself (main.ts `panelReportNavigation`).
//
// What the card gets (CardData, by postMessage; the injected `botling.onData(fn)` calls `fn` with it, now and on each
// post): one post per `--watch` source on every reading (a ticket can watch runs side by side), each with the source, its
// short name and the list of all the ticket's sources, its status, the last ≤ CARD_LINES lines of its tail
// (LiveReading.tail), the last JSON value in all of the tail, the app's own parsed progress, when it was read, and the
// app's theme (also set on its <html> as `data-theme` and the app's CSS variables). A card keeps what it draws by
// `d.source`; `botling.readings` is the latest post of each source now watched, in `d.sources` order.
// It answers its height (auto height, as a chat html_render card) and any uncaught error: an error, or a card file that is
// gone or too large, makes the view draw the default live area instead.
import type { LiveProgress, LiveReading } from "../../../plugin-sdk/live-source";
import { sourceLabels } from "./live";

/** The card document's policy: offline (no fetch, frame, worker, form or base), inline script and style, data: images and fonts. */
export const CARD_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; "
  + "connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";
/** The frame's sandbox: scripts and nothing else (never allow-same-origin). */
export const CARD_SANDBOX = "allow-scripts";
/** Lines of the tail a card gets, oldest first. */
export const CARD_LINES = 500;
/** The frame's height before the card says its own, and the most it may take. */
export const CARD_FIRST_HEIGHT = 120;
export const CARD_MAX_HEIGHT = 1200;
/** The app's CSS variables a card gets (Web/src/tokens.css), with their values in the current theme. */
export const CARD_THEME_VARS = [
  "--text", "--muted", "--faint", "--soft-text", "--line", "--strong-line", "--border", "--ground", "--card", "--raised",
  "--hover", "--code", "--link", "--blue", "--green", "--orange", "--purple", "--error", "--accent-bg",
] as const;

export type CardTheme = Readonly<{ mode: "light" | "dark"; vars: Readonly<Record<string, string>> }>;

/** One post into the card (`message` event `data`, and `botling.onData`'s argument). */
export type CardData = Readonly<{
  type: "botling.live";
  version: 1;
  /** The `--watch` this post is about (a path or ssh:HOST:PATH), or null when the ticket has none. */
  source: string | null;
  /** Its short name, unique among the ticket's sources (`ocr-v2/train.log`), or null with no source. */
  label: string | null;
  /** All the ticket's sources now, in their `--watch` order: a post comes for each on every reading. */
  sources: readonly string[];
  /** ok: read at readAt; waiting: not read yet; approve: the user has not allowed the host yet; error: the last read failed; none: no --watch. */
  status: LiveReading["status"] | "none";
  error: string | null;
  /** When the last good read was (ms since 1970), or null. */
  readAt: number | null;
  /** The tail's last lines (≤ CARD_LINES), oldest first, escapes and control characters taken out. */
  lines: readonly string[];
  /** The tail parsed as JSON when it is one JSON value, else its last line that is, else null. */
  json: unknown;
  /** What the app itself read from the tail (steps x/y, percent, tqdm, JSON fields), or null. */
  progress: LiveProgress | null;
  theme: CardTheme;
}>;

/** The app's theme now, from the view's own root (data-theme, as tokens.css: dark unless "light"). */
export function themeOf(root: HTMLElement = document.documentElement): CardTheme {
  const style = getComputedStyle(root);
  const vars: Record<string, string> = {};
  for (const name of CARD_THEME_VARS) {
    const value = style.getPropertyValue(name).trim();
    if (value) vars[name] = value;
  }
  return { mode: root.dataset.theme === "light" ? "light" : "dark", vars };
}

const parse = (text: string): { ok: true; value: unknown } | { ok: false } => {
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false }; }
};

/** The tail as JSON: the whole of it when it is one value (a metrics file), else its last line that is one (JSON lines). */
export function lastJson(rows: readonly string[]): unknown {
  const whole = rows.join("\n").trim();
  if (!whole) return null;
  const all = parse(whole);
  if (all.ok) return all.value;
  for (let i = rows.length - 1; i >= 0; i--) {
    const line = rows[i]!.trim();
    if (!/^[[{]/.test(line)) continue;
    const one = parse(line);
    if (one.ok) return one.value;
  }
  return null;
}

/**
 * What the card gets for `reading` (null: the ticket has no --watch, or no reading yet), one of the ticket's `sources`
 * (default: that one alone) named by `labels` (sourceLabels).
 */
export function cardData(reading: LiveReading | null, theme: CardTheme, sources: readonly string[] = reading ? [reading.source] : [],
  labels: ReadonlyMap<string, string> = sourceLabels(sources)): CardData {
  const tail = Array.isArray(reading?.tail) ? reading.tail : null;
  const lines = tail === null ? [...(reading?.progress?.lines ?? [])] : tail.slice(-CARD_LINES);
  const source = reading?.source ?? null;
  return {
    type: "botling.live", version: 1,
    source, label: source === null ? null : labels.get(source) ?? source, sources: [...sources],
    status: reading?.status ?? "none", error: reading?.error ?? null, readAt: reading?.readAt ?? null,
    lines, json: tail === null ? null : lastJson(tail), progress: reading?.progress ?? null, theme,
  };
}

/** The posts for one reading of a ticket's sources: one per source, in order; one "none" post when it has none. */
export function cardPosts(readings: readonly LiveReading[], theme: CardTheme): CardData[] {
  if (!readings.length) return [cardData(null, theme, [])];
  const sources = readings.map(reading => reading.source), labels = sourceLabels(sources);
  return readings.map(reading => cardData(reading, theme, sources, labels));
}

// Runs in the card before any of its own markup: `botling.onData`, the theme on <html>, its height and errors to the view.
export const CARD_BOOT = `(()=>{
const fns=[];let last=null;const latest=new Map();
const up=m=>parent.postMessage(m,"*");
const fail=e=>up({type:"botling.card-error",message:String((e&&e.message)||e).slice(0,300)});
const run=(f,d)=>{try{f(d)}catch(e){fail(e)}};
const paint=t=>{if(!t||typeof t!=="object")return;const r=document.documentElement;
r.dataset.theme=t.mode==="light"?"light":"dark";r.style.colorScheme=r.dataset.theme;
for(const k of Object.keys(t.vars||{}))if(/^--[a-z-]+$/.test(k))r.style.setProperty(k,String(t.vars[k]));};
addEventListener("message",e=>{if(e.source!==parent)return;const d=e.data;if(!d||d.type!=="botling.live")return;last=d;
const keep=Array.isArray(d.sources)?d.sources.map(String):[];for(const k of [...latest.keys()])if(!keep.includes(k))latest.delete(k);
if(d.source!==null)latest.set(String(d.source),d);paint(d.theme);for(const f of fns.slice())run(f,d);});
addEventListener("error",e=>fail(e.error||e.message));
addEventListener("unhandledrejection",e=>fail(e.reason));
let sent=-1;const size=()=>{const h=Math.ceil(document.documentElement.getBoundingClientRect().height);if(h!==sent){sent=h;up({type:"botling.card-height",height:h});}};
const look=new ResizeObserver(size);look.observe(document.documentElement);
addEventListener("DOMContentLoaded",()=>{if(document.body)look.observe(document.body);size();up({type:"botling.card-ready"});});
const now=()=>!last?[]:last.source===null?[last]:Array.isArray(last.sources)?last.sources.map(String).filter(k=>latest.has(k)).map(k=>latest.get(k)):[...latest.values()];
window.botling=Object.freeze({onData(f){if(typeof f!=="function")return;fns.push(f);for(const d of now())run(f,d);},get data(){return last;},get readings(){return now();}});
})();`;

const attr = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** The theme as the card's first CSS (its own CSS comes after and wins): the variables, and plain defaults. */
function themeCss(theme: CardTheme) {
  const vars = Object.entries(theme.vars).filter(([name]) => /^--[a-z-]+$/.test(name))
    .map(([name, value]) => `${name}:${value.replace(/[;{}<>\\]/g, "")}`).join(";");
  return `:root{${vars}}html{color-scheme:${theme.mode}}`
    + "body{margin:0;color:var(--text);background:transparent;font:13px/1.5 -apple-system,\"PingFang TC\",\"Noto Sans TC\",sans-serif}";
}

/**
 * The card's srcdoc: the policy first (so it holds for all of the worker's markup), the theme, the boot script, then the
 * worker's HTML as written (its own <html>, <head> and <body> tags join these).
 */
export function cardDocument(html: string, theme: CardTheme): string {
  return `<!doctype html><html lang="zh-Hant" data-theme="${theme.mode}"><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="${attr(CARD_CSP)}">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<style data-botling>${themeCss(theme)}</style><script>${CARD_BOOT.replace(/<\//g, "<\\/")}</script></head>${html}`;
}

export interface LiveCard {
  readonly element: HTMLIFrameElement;
  /** Posts each of `readings` (a ticket's sources, in order) into the card; kept, and posted again whenever it (re)loads. */
  push(readings: readonly LiveReading[]): void;
  /** The app's theme changed: posts the last readings again with it. */
  repaint(theme: CardTheme): void;
  dispose(): void;
}

export type CardOptions = Readonly<{
  theme: CardTheme;
  /** The frame's name for VoiceOver. */
  title?: string;
  /** The card failed (an uncaught error): the view draws its default live area. Called once. */
  onFail?(message: string): void;
  /** The window the card's messages arrive on (tests). */
  win?: Window;
}>;

/** A card's frame, sized by the card and fed by `push`. */
export function liveCard(html: string, options: CardOptions): LiveCard {
  const win = options.win ?? window;
  let theme = options.theme, data: CardData[] = [], failed = false;
  const frame = document.createElement("iframe");
  frame.className = "pg-card";
  frame.setAttribute("sandbox", CARD_SANDBOX);
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.setAttribute("aria-label", options.title ?? "即時進度");
  // The frame's own look, so it fills its place wherever the view puts it: as wide as the area, no border, transparent.
  Object.assign(frame.style, { display: "block", width: "100%", border: "0", background: "transparent", height: CARD_FIRST_HEIGHT + "px" });
  frame.srcdoc = cardDocument(html, theme);
  const post = () => { if (!failed) for (const one of data) frame.contentWindow?.postMessage(one, "*"); };
  const onMessage = (event: MessageEvent) => {
    if (!frame.contentWindow || event.source !== frame.contentWindow || event.origin !== "null") return;
    const message = event.data as { type?: unknown; height?: unknown; message?: unknown } | null;
    if (!message || typeof message !== "object") return;
    if (message.type === "botling.card-ready") post();
    else if (message.type === "botling.card-height") {
      const height = message.height;
      if (typeof height === "number" && Number.isFinite(height) && height >= 0) frame.style.height = Math.max(1, Math.min(Math.ceil(height), CARD_MAX_HEIGHT)) + "px";
    } else if (message.type === "botling.card-error" && !failed) {
      failed = true;
      options.onFail?.(typeof message.message === "string" ? message.message.slice(0, 300) : "error");
    }
  };
  win.addEventListener("message", onMessage);
  return {
    element: frame,
    push(readings) { data = cardPosts(readings, theme); post(); },
    repaint(next) {
      theme = next;
      if (data.length) { data = data.map(one => ({ ...one, theme })); post(); }
    },
    dispose() { win.removeEventListener("message", onMessage); },
  };
}

type Movable = HTMLElement & { moveBefore?(node: Node, child: Node | null): void };
/** Into `parent` without reloading a frame where the page can (both in the page), else a plain append. */
const move = (parent: Movable, frame: HTMLElement) => {
  if (typeof parent.moveBefore === "function" && parent.isConnected && frame.isConnected) parent.moveBefore(frame, null);
  else parent.append(frame);
};

type Loaded = { path: string; at: string; html: string } | null;
type Entry = { key: string; state: "loading" | "ready" | "failed"; card: LiveCard | null; readings: readonly LiveReading[]; tries: number };

/** Loads of a failed card again, each on the next good reading (the worker may have been writing the file). */
export const CARD_RETRIES = 3;

/**
 * The view's cards by ticket id: `element` loads a ticket's card when it is new or named again (`--card` changes `at`),
 * and answers its frame once loaded, or null (the default live area: no card, loading, gone or failed). `changed` asks the
 * view to draw again when a card becomes ready or fails. A failed card is loaded again on the next good reading, at most
 * CARD_RETRIES times; then it stays failed until it is named again.
 */
export class LiveCards {
  private readonly cards = new Map<string, Entry>();
  constructor(private readonly load: (id: string) => Promise<Loaded>, private readonly theme: () => CardTheme,
    private readonly changed: () => void) {}

  element(id: string, card: { path: string; at: string } | null): HTMLIFrameElement | null {
    const key = card ? card.path + "\n" + card.at : null;
    const entry = this.cards.get(id);
    if (entry && entry.key === key) return entry.state === "ready" ? entry.card!.element : null;
    this.drop(id);
    if (key === null) return null;
    this.start(id, { key, state: "loading", card: null, readings: entry?.readings ?? [], tries: 0 });
    return null;
  }

  private start(id: string, next: Entry) {
    this.cards.set(id, next);
    this.load(id).then(loaded => {
      if (this.cards.get(id) !== next) return;
      if (!loaded) { next.state = "failed"; this.changed(); return; }
      next.card = liveCard(loaded.html, {
        theme: this.theme(), title: id + " 的即時進度",
        onFail: () => {
          if (this.cards.get(id) !== next) return;
          next.state = "failed";
          next.card?.element.remove();
          this.changed();
        },
      });
      next.card.push(next.readings);
      next.state = "ready";
      this.changed();
    }, () => {
      if (this.cards.get(id) !== next) return;
      next.state = "failed";
      this.changed();
    });
  }

  /** `element` in a holder the view puts where the card goes (`place` moves the frame in after the draw), or null. */
  slot(id: string, card: { path: string; at: string } | null): HTMLElement | null {
    if (!this.element(id, card)) return null;
    const holder = document.createElement("div");
    holder.dataset.liveCard = id;
    return holder;
  }

  /**
   * Before the view redraws: moves the shown frames into `dock` (hidden, still in the page), then `place` puts each in its
   * holder. With `moveBefore` a frame keeps its page; without it, it reloads and the last data is posted again on ready.
   */
  park(dock: HTMLElement) {
    for (const entry of this.cards.values()) {
      const frame = entry.state === "ready" ? entry.card?.element : null;
      if (frame?.isConnected && frame.parentElement !== dock) move(dock, frame);
    }
  }

  place(root: ParentNode) {
    for (const holder of root.querySelectorAll<HTMLElement>("[data-live-card]")) {
      const entry = this.cards.get(holder.dataset.liveCard!);
      const frame = entry?.state === "ready" ? entry.card?.element : null;
      if (frame && frame.parentElement !== holder) move(holder, frame);
    }
  }

  /** A new reading of ticket `id`'s sources (each one's, in order): posted into its card, one post per source. */
  push(id: string, readings: readonly LiveReading[]) {
    const entry = this.cards.get(id);
    if (!entry) return;
    entry.readings = readings;
    if (entry.state === "failed" && readings.some(reading => reading.status === "ok") && entry.tries < CARD_RETRIES) {
      entry.card?.dispose();
      this.start(id, { key: entry.key, state: "loading", card: null, readings, tries: entry.tries + 1 });
    } else entry.card?.push(readings);
  }

  repaint() {
    const theme = this.theme();
    for (const entry of this.cards.values()) entry.card?.repaint(theme);
  }

  /** Forgets the cards of tickets not in `ids` (no longer shown). */
  keep(ids: ReadonlySet<string>) {
    for (const id of [...this.cards.keys()]) if (!ids.has(id)) this.drop(id);
  }

  dispose() {
    for (const id of [...this.cards.keys()]) this.drop(id);
  }

  private drop(id: string) {
    const card = this.cards.get(id)?.card;
    card?.dispose();
    card?.element.remove();
    this.cards.delete(id);
  }
}
