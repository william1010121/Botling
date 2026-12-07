// Core v5's `html_render` attachments (core-v5 visuals/, `PilotMessage.htmlRenders`) in the v3 window's chat, through v3's own
// card slot: each ref becomes one `DisplayView` of the built-in component `HTML_RENDER_COMPONENT`, which the chat draws like
// any library component (a sandboxed `botling-card://page/<token>` frame under COMPONENT_CSP, renderer/chat-frame/
// component-frames.ts). That card is trusted code of this file; it puts the render's document into a nested
// `<iframe sandbox="allow-scripts">` (opaque origin: no access to the card, the chat or the app page, no storage, no
// popups, no top navigation). The document is Core v5's own (`renderDocument`): offline CSP first in its head, WebRTC
// removed, author `<meta>`/`<base>`/frames stripped; this file refuses one whose head does not start with such a policy
// (`offlineDocument`). It inherits the card page's policy too (connect-src 'none'), and the app's `will-frame-navigate`
// refuses any navigation it starts. Its height comes only from that frame's own `botling-html-height` message, bounded to
// 1–4096 px (as the Pilot window's renderer/pilot/html-render.tsx), and its light/dark follows the chat's look.
//
// Documents are read from Core v5 (`GET /api/bots/:project/html-renders/:id`, socket only) before a snapshot or a history page
// is applied, only for the refs that project's own rows name, and kept here by project and id (a bounded LRU; a machine
// switch drops all). A ref whose document is missing, refused or not read yet still shows: its title and a note.
import type { ComponentInfoView, DisplayView } from "../../contract";
import type { PilotHtmlRender } from "../../contract/pilot";

/** The card's name in the chat (never a library folder: the adapter's chat has no library of its own). */
export const HTML_RENDER_COMPONENT = "botling-html-render";
/** Core v5's caps (core-v5 visuals/document.ts `documentLimit`, `maxHeight`; store.ts: 8 per turn). */
export const HTML_DOCUMENT_LIMIT = 256 * 1024;
export const HTML_MAX_HEIGHT = 4096;
const RENDERS_PER_LINE = 8;
const RENDER_ID = /^[a-f0-9]{64}$/;
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** What the window keeps of documents at once (base64 characters); the least recently used go first. */
const KEPT_CHARS = 32 * 1024 * 1024;
const READ_LANES = 4;

export type HtmlRead = (projectId: string, id: string) => Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }>;

/** Whether `id` may name a render in a request path (L-006): 64 lowercase hex, nothing else. */
export function renderIdOk(id: unknown): id is string {
  return typeof id === "string" && RENDER_ID.test(id);
}

export function renderProjectOk(projectId: unknown): projectId is string {
  return typeof projectId === "string" && PROJECT_ID.test(projectId);
}

/** The path Core v5 serves a render at, or null for an id or project that may not form one. */
export function htmlRenderPath(projectId: string, id: string): string | null {
  return renderProjectOk(projectId) && renderIdOk(id) ? `/api/bots/${projectId}/html-renders/${id}` : null;
}

/** Fetch directives (CSP3's `-elem`/`-attr` forms too): each source must be one of OFFLINE_SOURCES. */
const FETCH_DIRECTIVE = /^[a-z]+(?:-[a-z]+)*-src(?:-(?:elem|attr))?$/;
const OFFLINE_SOURCES = new Set(["'none'", "'unsafe-inline'", "data:"]);
/** Non-fetch directives the policy may name, each only as `'none'`. Any other directive refuses the policy. */
const NONE_ONLY = new Set(["default-src", "base-uri", "form-action"]);
/** Core v5's trusted head: only its charset and viewport `<meta>` may come before the policy (no refresh, no other `http-equiv`). */
const HEAD_POLICY = new RegExp("^<!doctype html><html(?:\\s[^>]*)?><head>"
  + "(?:\\s*<meta charset=\"utf-8\">)?(?:\\s*<meta name=\"viewport\" content=\"[^\"<>]*\">)?"
  + "\\s*<meta http-equiv=\"Content-Security-Policy\" content=\"([^\"]*)\">");

/**
 * Whether a Content-Security-Policy keeps a document offline: `default-src 'none'`; `base-uri`/`form-action`, when named, only
 * `'none'`; every fetch directive only `'none'`, `'unsafe-inline'` or `data:` (no scheme, host, `'self'`, nonce, hash, `*` or
 * `'unsafe-eval'`); no other directive. A policy with `&` or `,` is refused whole (an HTML entity such as `&#x3b;` in the
 * attribute would split it differently in the browser; a comma starts a second policy).
 */
export function offlinePolicy(policy: string): boolean {
  if (/[&,]/.test(policy)) return false;
  const directives = new Map<string, string[]>();
  for (const part of policy.split(";")) {
    const [name, ...sources] = part.trim().toLowerCase().split(/\s+/);
    if (!name) continue;
    if (directives.has(name)) return false;
    directives.set(name, sources);
  }
  if (!directives.has("default-src")) return false;
  for (const [name, sources] of directives) {
    if (NONE_ONLY.has(name)) {
      if (sources.length !== 1 || sources[0] !== "'none'") return false;
    } else if (!FETCH_DIRECTIVE.test(name) || !sources.length || sources.some((source) => !OFFLINE_SOURCES.has(source))) return false;
  }
  return true;
}

/**
 * A render document as the card may show it: UTF-8 within Core v5's size cap whose head opens with Core v5's own tags (its
 * charset and viewport `<meta>`, nothing else) up to an offline policy, so no author markup runs before that policy. Else null.
 */
export function offlineDocument(bytes: Buffer): string | null {
  if (!bytes.length || bytes.length > HTML_DOCUMENT_LIMIT) return null;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
  const head = HEAD_POLICY.exec(text);
  return head && offlinePolicy(head[1]!) ? text : null;
}

/** Documents by project and render id, read once (a refused or missing one is not asked for again until a machine switch). */
export class HtmlRenderStore {
  /** `<project>/<id>` → the document as base64, least recently used first. */
  private readonly kept = new Map<string, string>();
  private chars = 0;
  private readonly refused = new Set<string>();
  private readonly reading = new Map<string, Promise<void>>();
  private epoch = 0;

  constructor(private readonly read: HtmlRead | null, private readonly audit: (entry: string) => void = () => undefined,
    private readonly limit = KEPT_CHARS) {}

  /** Another machine went on screen: nothing of the old one is shown, and reads still under way are dropped when they settle. */
  clear(): void {
    this.epoch += 1;
    this.kept.clear();
    this.chars = 0;
    this.refused.clear();
    this.reading.clear();
  }

  /** Reads the documents of `refs` (rows of project `projectId`) that are not kept yet; never throws. */
  async load(projectId: string, refs: Iterable<PilotHtmlRender>): Promise<void> {
    if (!this.read || !renderProjectOk(projectId)) return;
    const wanted = new Set<string>();
    for (const ref of refs) {
      if (!renderIdOk(ref.id)) continue;
      const key = `${projectId}/${ref.id}`;
      if (!this.kept.has(key) && !this.refused.has(key)) wanted.add(ref.id);
    }
    const ids = [...wanted];
    let next = 0;
    const lane = async () => { while (next < ids.length) await this.fetchOne(projectId, ids[next++]!); };
    await Promise.all(Array.from({ length: Math.min(READ_LANES, ids.length) }, lane));
  }

  private fetchOne(projectId: string, id: string): Promise<void> {
    const key = `${projectId}/${id}`;
    const running = this.reading.get(key);
    if (running) return running;
    const epoch = this.epoch;
    const work = (async () => {
      let result: Awaited<ReturnType<HtmlRead>>;
      try { result = await this.read!(projectId, id); } catch { result = { ok: false, status: 503 }; }
      // A machine switch meanwhile (CS-02): this read is the old machine's.
      if (epoch !== this.epoch) return;
      if (!result.ok) {
        // Gone or not this project's (404), or not a path it takes (400): asked again only after a machine switch.
        if (result.status === 404 || result.status === 400 || result.status === 413) this.refused.add(key);
        return;
      }
      const document = offlineDocument(result.bytes);
      if (document === null) {
        this.refused.add(key);
        this.audit(`Core v5 html_render ${id.slice(0, 12)} of ${JSON.stringify(projectId)} refused: not an offline document`);
        return;
      }
      this.keep(key, Buffer.from(document, "utf8").toString("base64"));
    })().finally(() => { if (this.reading.get(key) === work) this.reading.delete(key); });
    this.reading.set(key, work);
    return work;
  }

  private keep(key: string, base64: string): void {
    this.drop(key);
    this.kept.set(key, base64);
    this.chars += base64.length;
    for (const [old, value] of this.kept) {
      if (this.chars <= this.limit || old === key) break;
      this.kept.delete(old);
      this.chars -= value.length;
    }
  }

  private drop(key: string): void {
    const value = this.kept.get(key);
    if (value === undefined) return;
    this.kept.delete(key);
    this.chars -= value.length;
  }

  /** A kept document (base64), now the most recently used; undefined when it is not kept. */
  private take(projectId: string, id: string): string | undefined {
    const key = `${projectId}/${id}`;
    const value = this.kept.get(key);
    if (value === undefined) return undefined;
    this.kept.delete(key);
    this.kept.set(key, value);
    return value;
  }

  /** The cards a line shows for its refs, in order (at most 8): each with its document, or its title and a note. */
  displays(projectId: string, refs: readonly PilotHtmlRender[] | undefined): DisplayView[] {
    return (refs ?? []).slice(0, RENDERS_PER_LINE).map((ref) => {
      const title = typeof ref.title === "string" ? ref.title.slice(0, 120) : "";
      const html = renderProjectOk(projectId) && renderIdOk(ref.id) ? this.take(projectId, ref.id) : undefined;
      return htmlRenderDisplay(title, html);
    });
  }

  /** What a line's cards show, as one string: a line is told again when it changes (a document read, refs moved). */
  signature(projectId: string, refs: readonly PilotHtmlRender[] | undefined): string {
    if (!refs?.length) return "";
    return JSON.stringify(refs.slice(0, RENDERS_PER_LINE).map((ref) => [ref.id, ref.title, this.kept.has(`${projectId}/${ref.id}`)]));
  }
}

export function htmlRenderDisplay(title: string, html: string | undefined): DisplayView {
  return {
    name: HTML_RENDER_COMPONENT, data: JSON.stringify(html === undefined ? { title } : { title, html }), at: null,
    command: null, folder: null, detail: null, card: null, status: null, error: null, ranAt: null, images: null, every: null,
  };
}

/**
 * The card (a component template; the chat wraps it with the `ccb` runtime, whose listener answers only its parent). Built with
 * the DOM only. `ccb.data` is `{title, html?}`: `html` the document as base64 of its UTF-8.
 */
const TEMPLATE = [
  "<style>",
  ".hr-frame{display:block;width:100%;height:160px;border:0;margin:0;background:transparent}",
  ".hr-note{display:flex;align-items:center;gap:6px;margin:0;padding:10px 12px;font-size:12.5px;opacity:.72}",
  ".hr-note svg{flex:none}",
  ".hr-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  "</style>",
  "<div class=\"hr-box\"></div>",
  "<script>",
  "(() => {",
  "  const MAX = " + HTML_MAX_HEIGHT + ";",
  "  const box = document.querySelector('.hr-box');",
  "  const data = (window.ccb && window.ccb.data) || {};",
  "  const title = typeof data.title === 'string' ? data.title.slice(0, 120) : '';",
  "  const note = () => {",
  "    const NS = 'http://www.w3.org/2000/svg';",
  "    const svg = document.createElementNS(NS, 'svg');",
  "    for (const [k, v] of [['viewBox', '0 0 16 16'], ['width', '14'], ['height', '14'], ['aria-hidden', 'true']]) svg.setAttribute(k, v);",
  "    const path = document.createElementNS(NS, 'path');",
  "    for (const [k, v] of [['d', 'M8 2.5l6 11H2l6-11zM8 6.5v3.5M8 12h.01'], ['fill', 'none'], ['stroke', 'currentColor'],",
  "      ['stroke-width', '1.5'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) path.setAttribute(k, v);",
  "    svg.append(path);",
  "    const p = document.createElement('p');",
  "    p.className = 'hr-note';",
  "    p.setAttribute('role', 'note');",
  "    p.title = '無法載入這個視覺內容';",
  "    const name = document.createElement('span');",
  "    name.className = 'hr-title';",
  "    name.textContent = title ? title + '：無法載入這個視覺內容' : '無法載入這個視覺內容';",
  "    p.append(svg, name);",
  "    box.replaceChildren(p);",
  "  };",
  "  let html = null;",
  "  if (typeof data.html === 'string' && data.html) {",
  "    try {",
  "      const bin = atob(data.html);",
  "      const bytes = new Uint8Array(bin.length);",
  "      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);",
  "      html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);",
  "    } catch (error) { html = null; }",
  "  }",
  "  if (!html) { note(); return; }",
  "  const frame = document.createElement('iframe');",
  "  frame.className = 'hr-frame';",
  "  frame.setAttribute('sandbox', 'allow-scripts');",
  "  frame.setAttribute('referrerpolicy', 'no-referrer');",
  "  frame.setAttribute('loading', 'eager');",
  // Named for VoiceOver, not with a title (a hover tooltip over the reply), as the chat's own component frames.
  "  if (title) frame.setAttribute('aria-label', title);",
  "  const look = window.matchMedia('(prefers-color-scheme: dark)');",
  "  const paint = () => { frame.style.colorScheme = look.matches ? 'dark' : 'light'; };",
  "  paint();",
  "  look.addEventListener('change', paint);",
  "  window.addEventListener('message', (event) => {",
  "    if (!frame.contentWindow || event.source !== frame.contentWindow || event.origin !== 'null') return;",
  "    const message = event.data;",
  "    if (!message || message.type !== 'botling-html-height') return;",
  "    const height = message.height;",
  "    if (!Number.isSafeInteger(height) || height < 0) return;",
  "    frame.style.height = Math.max(1, Math.min(height, MAX)) + 'px';",
  "  });",
  "  frame.srcdoc = html;",
  "  box.replaceChildren(frame);",
  "})();",
  "</script>",
].join("\n");

/** The card as the chat's component list carries it: pin-only, so the composer's / menu never offers it. */
export const HTML_RENDER_INFO: ComponentInfoView = {
  template: TEMPLATE, version: 1, updated: false, sizes: ["4x2"], icon: null, title: "HTML", pinOnly: true,
};
