// Charts a bot drew in its chat (html_render) on the Remote v1 page (docs/remote-v1.md). A bot line names its charts
// (`renders`); each goes where the line has its `<render id="…"/>` line (outside a ``` fence), the rest above the text,
// as the desktop chat places them (Web/src/html-render-placement.ts).
//
// A chart is the bot's own HTML, so it never enters this page: it is written into a sandboxed frame (`allow-scripts`,
// never `allow-same-origin`: an opaque origin, away from this page's storage and device tokens) that loads the relay's
// card.html. A srcdoc frame would take this page's own policy (`style-src 'self'`, `script-src 'self'`), which blocks
// the chart's inline styles and scripts; card.html has its own (relay/src/server.ts). The frame says it is ready, the page
// sends the chart's document, and its height comes back from the chart's own measuring script (as on the desktop), first
// the height the bot asked for. The page's own theme variables, dark and light, are set ahead of the chart's own styles.
//
// A chart is read only when its card comes near the chat's scroll box (an IntersectionObserver), once per chart (a
// rebuilt line or an open chat again uses the copy kept, a few dozen at most). Few reads are out at once (the host takes
// four calls per device, and sending and answering need some of them); the rest wait, the nearest to the screen first,
// and a `busy` answer is asked again. One too large for a relay frame, or no longer on the host, says to look at it on
// the computer; any other failure offers to try again.
import type { CallResult } from "./client";
import type { ThemeChoice } from "./store";
import type { RemoteCardRef } from "../../src/remote/wire";
import { markdown } from "./markdown";
import { typed } from "./typed";

export interface RenderRef { id: string; title: string; height: number | null }
export interface RenderDoc { botId: string; id: string; html: string }
/** A line as far as its charts go (app.ts's `RemoteLine`). */
export interface RenderLine { text: string; renders?: RenderRef[]; cards?: RemoteCardRef[]; role?: string; state?: string | null }
export type ReadRender = (id: string) => Promise<CallResult<RenderDoc>>;

/** The tallest a chart frame grows (as the desktop card, contract/html-render.ts `HTML_MAX_HEIGHT`). */
const MAX_HEIGHT = 4096;
/** A chart that asked for no height starts at this (px) until it says its own. */
const DEFAULT_HEIGHT = 240;
/** Charts kept on this page (each under one relay frame). */
const KEEP = 24;
/** How near the chat's visible part a card must come to be read (px above and below). */
const NEAR = "600px 0px";
/** Chart reads out at once, per computer: the host answers `busy` past 4 calls of one device (src/remote/host-link.ts). */
const AT_ONCE = 2;
/** A `busy` answer is asked again this often, this many times, before the card says it failed. */
const BUSY_WAIT_MS = 500;
const BUSY_TRIES = 20;

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
const WORDS = zh
  ? { away: "連上後顯示圖表", computer: "這張圖只能在電腦上看", failed: "讀不到這張圖", retry: "再試一次" }
  : { away: "The chart shows once connected", computer: "This chart can only be seen on the computer", failed: "Could not load this chart", retry: "Try again" };

/**
 * The page's colours (remote.css) as the chart theme variables of `HTML_RENDER_BASE_STYLE`, whose own are the Mac
 * app's: `--bg` is the ground a reply stands on, `--surface` a card, `--c1` the accent.
 */
const DARK_VARS = "--bg:#0A0A0A;--fg:#F5F5F5;--fg-2:#838383;--fg-3:#838383;"
  + "--grid:#191919;--axis:#2E2E2E;--surface:#111111;--border:#191919;--popover:#111111;"
  + "--c1:#4B7CF3;--c2:#FFB900;--c3:#00D492;--c4:#A684FF;--c5:#FF637E;--c6:#00BCFF;--c7:#9AE600;--c8:#A1A1A1;"
  + "--neg:#FF6467;--warn:var(--c2);";
const LIGHT_VARS = "--bg:#FCFCFC;--fg:#27272A;--fg-2:#6F6F79;--fg-3:#6F6F79;"
  + "--grid:#E4E4E7;--axis:#D4D4D8;--surface:#FCFCFC;--border:#E4E4E7;--popover:#FFFFFF;"
  + "--c1:#1B4ED8;--c2:#D26900;--c3:#008A5E;--c4:#7F22FE;--c5:#EC003F;--c6:#007BC2;--c7:#4D8A00;--c8:#71717B;"
  + "--neg:#C10007;--warn:#BB4D00;";

const SCHEME = /\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/g;

/** A theme the user chose (not "system") written into `prefers-color-scheme` queries, which the phone's setting would answer. */
export function themedQueries(text: string, theme: ThemeChoice): string {
  return theme === "system" ? text : text.replace(SCHEME, (_, asked: string) => (asked === theme ? "(min-width: 0px)" : "(max-width: 0px)"));
}

/**
 * The document's color-scheme as the page's, whatever it declares itself: the frame element takes the page's
 * (remote.css), and a browser paints an opaque canvas behind a document whose scheme differs from its frame's.
 */
export function schemeRule(theme: ThemeChoice): string {
  const rule = (scheme: string) => `:root:root,:root:root body{color-scheme:${scheme}!important}`;
  return theme === "system" ? `@media (prefers-color-scheme: dark){${rule("dark")}}@media (prefers-color-scheme: light){${rule("light")}}` : rule(theme);
}

/** Where a chart can ask for the phone's setting: its styles, scripts and tag attributes (`media`), not its words. */
const ASKS = /<style\b[^>]*>[\s\S]*?<\/style>|<script\b[^>]*>[\s\S]*?<\/script>|<[a-z][^<>]*>/gi;

/**
 * The chart's document with the page's theme set right after its base style (ahead of the bot's own styles, which still
 * win): both themes by the phone's setting ("system"), or the one the user chose. Only the color-scheme cannot be
 * overridden by the chart, and with a chosen theme its own `prefers-color-scheme` queries answer as that theme.
 */
export function themedChart(html: string, theme: ThemeChoice = "system"): string {
  const own = theme === "system" ? html : html.replace(ASKS, (part) => themedQueries(part, theme));
  const end = own.indexOf("</style>");
  if (end < 0) return own;
  const at = end + "</style>".length;
  const vars = theme === "system" ? `@media (prefers-color-scheme: dark){:root{color-scheme:dark;${DARK_VARS}}}@media (prefers-color-scheme: light){:root{${LIGHT_VARS}}}`
    : `:root{color-scheme:${theme};${theme === "dark" ? DARK_VARS : LIGHT_VARS}}`;
  return `${own.slice(0, at)}<style>${vars}${schemeRule(theme)}</style>${own.slice(at)}`;
}

/** The marker line the desktop places a chart at (Web/src/html-render-placement.ts). */
const MARKER = /^<render[ \t]+id[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)')[ \t]*\/>[ \t]*$/;

/**
 * The line's text cut at its charts' marker lines (a marker for a chart the line does not name stays as text) and at its
 * component cards' places, as the computer places them: a card at the end, or with no place, follows the text.
 */
export function placeRenders(line: RenderLine): Array<{ text: string } | { ref: RenderRef } | { card: RemoteCardRef }> {
  const refs = line.renders ?? [];
  const byId = new Map(refs.map((ref) => [ref.id, ref]));
  const placed = new Set<string>();
  const parts: Array<{ text: string } | { ref: RenderRef } | { card: RemoteCardRef }> = [];
  let fence = false;
  const words = (piece: string) => {
    let text: string[] = [];
    const flush = () => {
      const joined = text.join("\n").replace(/^\n+|\n+$/g, "");
      if (joined) parts.push({ text: joined });
      text = [];
    };
    for (const row of piece.split("\n")) {
      if (/^\s*```/.test(row)) fence = !fence;
      const match = fence ? null : MARKER.exec(row.replace(/\r$/, ""));
      const ref = match ? byId.get(match[1] ?? match[2] ?? "") : undefined;
      if (ref && !placed.has(ref.id)) {
        flush();
        parts.push({ ref });
        placed.add(ref.id);
      } else text.push(row);
    }
    flush();
  };
  const cards = line.cards ?? [];
  const inline = cards.filter((card) => card.at !== null && card.at < line.text.length).sort((a, b) => a.at! - b.at! || a.index - b.index);
  let from = 0;
  for (const card of inline) {
    words(line.text.slice(from, card.at!));
    parts.push({ card });
    from = card.at!;
  }
  words(line.text.slice(from));
  for (const card of cards) if (!inline.includes(card)) parts.push({ card });
  return [...refs.filter((ref) => !placed.has(ref.id)).map((ref) => ({ ref })), ...parts];
}

const NS = "http://www.w3.org/2000/svg";
function icon(d: string): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}
const LAPTOP = "M4 6h16v10H4zM2 19h20";
const RETRY = "M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5";

type Loaded = { html: string } | { gone: true };
/** A card to fill: `key` is `<host>/<bot>/<chart>`. */
interface Wanted { card: HTMLElement; key: string; ref: RenderRef; read: ReadRender }
const hostOf = (key: string): string => key.slice(0, key.indexOf("/"));

/** One page's charts: what was read, what is being read, the frames shown and the cards waiting to come near. */
export class RenderCards {
  /** Read charts by chat and id (their documents as read), newest last; definite refusals too. */
  private readonly kept = new Map<string, Loaded>();
  private readonly reading = new Map<string, Promise<Loaded | null>>();
  /** Cards that came near and wait for their turn, and the reads out per computer. */
  private waiting: Wanted[] = [];
  private readonly out = new Map<string, number>();
  /** Chart frames shown, newest last, with the document each is sent (themed) when its card.html says it is ready. */
  private readonly frames = new Map<HTMLIFrameElement, string>();
  private readonly near = new WeakMap<Element, () => void>();
  private observer: IntersectionObserver | null | undefined;

  /**
   * `scroller`: the chat's scroll box (a card counts as near by it). `onResize` runs a frame's height change (the chart
   * reported its own height after it loaded): the page measures the chat around it, to keep a chat at its end there.
   */
  constructor(private readonly scroller: () => Element | null, private readonly onResize: (resize: () => void) => void = (resize) => resize(),
    private readonly theme: () => ThemeChoice = () => "system") {
    window.addEventListener("message", (event) => this.onMessage(event));
  }

  /**
   * The user chose another theme: each frame shown is replaced by a new one, which loads card.html and is sent its chart
   * in it. Never `src` again on the same frame: that adds a history entry, which the system's back would come to first.
   */
  retheme(): void {
    for (const [frame, html] of [...this.frames]) {
      if (!frame.isConnected) continue;
      const next = frame.cloneNode(false) as HTMLIFrameElement; // its sandbox, source and height with it
      this.frames.delete(frame);
      this.frames.set(next, html);
      frame.replaceWith(next);
    }
  }

  /** The line's text and charts, in place; just the text (one `.text`) for a line without charts. */
  lineBody(line: RenderLine, chatKey: string, read: ReadRender, shown: ReadonlySet<string> = new Set(), away = false,
    cardOf?: (ref: RemoteCardRef) => HTMLElement): HTMLElement[] {
    // A bot's words are Markdown. The user's own, the app's notices and relay notes (as on the desktop) stay as written.
    const words = (text: string) => textEl(text, line.role === "bot", line.state === "streaming", line.role === "user");
    if (!line.renders?.length && !line.cards?.length) return [words(line.text)];
    const parts = placeRenders(line);
    return parts.map((part, index) => {
      // Only the last part of a line can still be half written.
      if ("text" in part) return index === parts.length - 1 ? words(part.text) : textEl(part.text, line.role === "bot", false, line.role === "user");
      if ("card" in part) return cardOf ? cardOf(part.card) : textEl(part.card.name, false, false);
      // A kept chat with no connection: a place holder (chart documents are never kept), not a card that would wait.
      if (away && !this.kept.has(`${chatKey}/${part.ref.id}`)) {
        const place = document.createElement("div");
        place.className = "render-card";
        this.note(place, WORDS.away, null);
        return place;
      }
      // Already on screen: only its place (dom.ts keeps the card that is there; a second one would be watched for nothing).
      if (!shown.has(part.ref.id)) return this.card(`${chatKey}/${part.ref.id}`, part.ref, read);
      const place = document.createElement("div");
      place.dataset.render = part.ref.id;
      return place;
    });
  }

  private card(key: string, ref: RenderRef, read: ReadRender): HTMLElement {
    const card = document.createElement("div");
    card.className = "render-card loading";
    card.dataset.render = ref.id;
    card.setAttribute("aria-busy", "true");
    card.style.minHeight = `${ref.height ?? DEFAULT_HEIGHT}px`;
    const load = () => { this.waiting.push({ card, key, ref, read }); };
    const observer = this.watcher();
    if (!observer) { load(); queueMicrotask(() => this.pump()); } // once the card is in the page
    else {
      this.near.set(card, load);
      observer.observe(card);
    }
    return card;
  }

  private watcher(): IntersectionObserver | null {
    if (this.observer !== undefined) return this.observer;
    if (typeof IntersectionObserver === "undefined") return this.observer = null;
    this.observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        this.observer!.unobserve(entry.target);
        const load = this.near.get(entry.target);
        this.near.delete(entry.target);
        load?.();
      }
      this.pump();
    }, { root: this.scroller(), rootMargin: NEAR });
    return this.observer;
  }

  /**
   * Fills waiting cards while there is room: the one nearest to the chat's visible part next (one already read, or being
   * read, takes no room). A card no longer in the page is dropped unread.
   */
  private pump(): void {
    this.waiting = this.waiting.filter((wanted) => wanted.card.isConnected);
    for (;;) {
      const view = this.scroller()?.getBoundingClientRect();
      const away = ({ card }: Wanted) => {
        if (!view) return 0;
        const at = card.getBoundingClientRect();
        return Math.max(0, at.top - view.bottom, view.top - at.bottom);
      };
      let next: Wanted | undefined;
      for (const wanted of this.waiting) {
        if (!this.kept.has(wanted.key) && !this.reading.has(wanted.key) && (this.out.get(hostOf(wanted.key)) ?? 0) >= AT_ONCE) continue;
        if (!next || away(wanted) < away(next)) next = wanted;
      }
      if (!next) return;
      this.waiting.splice(this.waiting.indexOf(next), 1);
      void this.load(next);
    }
  }

  private async load(wanted: Wanted): Promise<void> {
    const { card, key, ref, read } = wanted;
    let loaded = this.kept.get(key) ?? null;
    if (loaded) await null; // a card is put in the page in the same turn it is made: show it once it is there
    else {
      let out = this.reading.get(key);
      if (!out) {
        const host = hostOf(key);
        this.out.set(host, (this.out.get(host) ?? 0) + 1);
        out = this.ask(ref.id, read).then((answer): Loaded | null => answer.ok ? { html: answer.result.html }
          : answer.error.code === "too_large" || answer.error.code === "not_found" ? { gone: true } : null, () => null)
          .then((answer) => {
            // Kept before the next card is picked, so another one of this chart does not read it again.
            if (answer) this.keep(key, answer);
            this.reading.delete(key);
            this.out.set(host, this.out.get(host)! - 1);
            this.pump();
            return answer;
          });
        this.reading.set(key, out);
      }
      loaded = await out;
    }
    card.classList.remove("loading");
    card.removeAttribute("aria-busy");
    if (loaded && "html" in loaded) this.show(card, ref, loaded.html);
    else this.note(card, loaded ? WORDS.computer : WORDS.failed, loaded ? null : () => { card.replaceChildren(); card.classList.add("loading"); this.waiting.push(wanted); this.pump(); });
  }

  private async ask(id: string, read: ReadRender): ReturnType<ReadRender> {
    for (let tries = 1; ; tries++) {
      const answer = await read(id);
      if (answer.ok || answer.error.code !== "busy" || tries >= BUSY_TRIES) return answer;
      await new Promise((resolve) => setTimeout(resolve, BUSY_WAIT_MS));
    }
  }

  private keep(key: string, loaded: Loaded): void {
    this.kept.delete(key);
    this.kept.set(key, loaded);
    while (this.kept.size > KEEP) this.kept.delete(this.kept.keys().next().value!);
  }

  private show(card: HTMLElement, ref: RenderRef, html: string): void {
    const frame = document.createElement("iframe");
    // Set before the frame is in the page, so it never loads without its sandbox.
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.setAttribute("title", ref.title);
    frame.style.height = `${ref.height ?? DEFAULT_HEIGHT}px`;
    frame.src = "/card.html";
    card.style.minHeight = "";
    card.replaceChildren(frame);
    this.frames.set(frame, html);
    // Frames of lines gone long ago: the oldest go past a few pages' worth (a frame moved in the page loads again and
    // asks again, so it is looked up by its window at each message, never kept by it).
    while (this.frames.size > KEEP * 2) this.frames.delete(this.frames.keys().next().value!);
  }

  private note(card: HTMLElement, text: string, retry: (() => void) | null): void {
    const note = document.createElement("div");
    note.className = "render-note";
    note.setAttribute("role", "note");
    const words = document.createElement("span");
    words.textContent = text;
    note.append(icon(LAPTOP), words);
    if (retry) {
      const button = document.createElement("button");
      button.className = "render-retry";
      button.title = WORDS.retry;
      button.setAttribute("aria-label", WORDS.retry);
      button.append(icon(RETRY));
      button.addEventListener("click", retry);
      note.append(button);
    }
    card.style.minHeight = "";
    card.replaceChildren(note);
  }

  /** Only a chart frame's own messages, from its opaque origin: ready (send the chart), or its height. */
  private onMessage(event: MessageEvent): void {
    if (!event.source || event.origin !== "null") return;
    let frame: HTMLIFrameElement | undefined;
    for (const candidate of this.frames.keys()) if (candidate.contentWindow === event.source) { frame = candidate; break; }
    if (!frame) return;
    const data = event.data as { type?: unknown; height?: unknown } | null;
    if (data?.type === "botling-card-ready") frame.contentWindow!.postMessage({ type: "botling-card", html: themedChart(this.frames.get(frame)!, this.theme()) }, "*");
    else if (data?.type === "botling-html-height" && Number.isSafeInteger(data.height) && (data.height as number) >= 0) {
      const height = `${Math.max(1, Math.min(data.height as number, MAX_HEIGHT))}px`;
      const style = frame.style;
      if (style.height !== height) this.onResize(() => { style.height = height; });
    }
  }
}

/** `math`: words shown as written still have the user's formulas typeset. */
function textEl(text: string, formatted: boolean, streaming: boolean, math = false): HTMLElement {
  const el = document.createElement("div");
  el.className = formatted ? "text md" : "text";
  el.append(...(formatted ? markdown(text, streaming) : typed(text, math)));
  return el;
}
