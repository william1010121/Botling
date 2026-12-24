// The chat's offline HTML attachments and their component template.
import { z } from "zod";

export const HTML_RENDER_TOOL = "html_render";
/** html_render's sentence on ticket charts. Added at the end, so a Codex thread started without it still resumes (codex-head.ts). */
export const HTML_RENDER_CHART = " With app_tickets, the evolution chart of a research ticket with two or more steps is such a card: draw or redraw " +
  "it when the conclusion changes or tickets are merged, pin it to the ticket, and make each node a <button> calling botling.openStep(\"T-04\").";
export const HTML_PREVIEW_TOOL = "html_preview";
export const HTML_VISUAL_TOOLS = [HTML_RENDER_TOOL, HTML_PREVIEW_TOOL] as const;
export type HtmlVisualTool = typeof HTML_VISUAL_TOOLS[number];
export const isHtmlVisualTool = (name: string): name is HtmlVisualTool =>
  name === HTML_RENDER_TOOL || name === HTML_PREVIEW_TOOL;
/** html_preview's viewport. In chat the frame is as wide as the reply's text column, not this. */
export const HTML_PREVIEW_WIDTH = 728;
/** About the widest text column a chart gets in chat (a board note; the narrowest is a phone's, about 360px). */
export const HTML_COLUMN_WIDEST = 1000;
export const HTML_RESERVED_HEIGHT_MIN = 80;
export const HTML_RESERVED_HEIGHT_MAX = 2000;
export const HTML_RENDER_COMPONENT = "botling-html-render";
/** A finished chat document: author markup, embedded assets and Botling's own head. Data files are not in it. */
export const CHAT_HTML_DOCUMENT_LIMIT = 2 * 1024 * 1024;
// One part in base64 plus its RPC headers must fit a 256 KiB frame; a longer document crosses in parts (`chat.htmlRender`).
export const HTML_PART_BYTES = 128 * 1024;
export const HTML_PARTS_LIMIT = Math.ceil(CHAT_HTML_DOCUMENT_LIMIT / HTML_PART_BYTES);
const HTML_PART_BASE64_LIMIT = 4 * Math.ceil(HTML_PART_BYTES / 3);
/** Data files one page takes. */
export const HTML_DATA_FILES_LIMIT = 16;
/** A data file's name inside the page (`botling.text(name)`): no control characters and nothing an attribute would escape. */
export const HTML_DATA_NAME = /^[\p{L}\p{N} ._()+@,=-]{1,128}$/u;
/**
 * Where the chat page fetches a card's data file from its own origin (`chat.htmlData`; CHAT_CSP allows this one path). The
 * values go in the query: a name like `..` would be folded away in a path.
 */
export const HTML_DATA_PATH = "/html-data";

/** The start of a document's list of data files; a document that holds it cannot be shown where the files are not. */
export const DATA_MANIFEST = '<script type="application/json" data-botling-files>';
export const htmlDataUrl = (botId: string, messageId: string, renderId: string, name: string) =>
  `${HTML_DATA_PATH.slice(1)}?${new URLSearchParams({ bot: botId, message: messageId, render: renderId, name })}`;
export function htmlDataTarget(url: URL): { botId: string; messageId: string; renderId: string; name: string } | null {
  const [botId, messageId, renderId, name] = ["bot", "message", "render", "name"].map(key => url.searchParams.get(key));
  return url.pathname === HTML_DATA_PATH && botId && messageId && renderId && name ? { botId, messageId, renderId, name } : null;
}
/** A card read that may work if asked again (the core was busy or away), unlike an answer that there is nothing to show. */
export class TransientRead extends Error {}
/** Wire error codes that will be the same next time; any other failure of a card read is worth asking again. */
const DEFINITE_ERRORS = new Set(["bad_request", "unsupported_version", "forbidden", "not_found", "conflict"]);
export const isPassingError = (code: string | undefined) => code === undefined || !DEFINITE_ERRORS.has(code);
export const HTML_MAX_HEIGHT = 4096;
export const HTML_RENDERS_PER_LINE = 8;
export const HTML_INPUT_LIMIT = 48 * 1024;
export const HTML_FILE_PATH_LIMIT = 4096;
export const HTML_TITLE_LIMIT = 120;
export const HTML_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const HTML_RENDER_ID = /^[a-f0-9]{64}$/;

export const HtmlRenderRef = z.strictObject({
  id: z.string().regex(HTML_RENDER_ID),
  title: z.string().min(1).max(HTML_TITLE_LIMIT),
  height: z.number().int().min(HTML_RESERVED_HEIGHT_MIN).max(HTML_RESERVED_HEIGHT_MAX).optional(),
});
export type HtmlRenderRef = z.infer<typeof HtmlRenderRef>;

/** What a document too long for one frame is made of; every part of it carries the same three. */
export interface HtmlSplit { parts: number; bytes: number; sha256: string }
export function isHtmlSplit(value: unknown): value is HtmlSplit {
  const split = value as HtmlSplit | null;
  return !!split && typeof split === "object" && Object.keys(split).length === 3
    && Number.isInteger(split.bytes) && split.bytes > HTML_PART_BYTES && split.bytes <= CHAT_HTML_DOCUMENT_LIMIT
    && split.parts === Math.ceil(split.bytes / HTML_PART_BYTES)
    && typeof split.sha256 === "string" && HTML_RENDER_ID.test(split.sha256);
}

/**
 * A card shown from a successful html_preview, only while its turn runs (core/bot/html-drafts.ts). `slot` names the card on the
 * page, so a new version or html_render's attachment (`adoptedBy`) takes its place.
 */
export const HtmlDraftView = HtmlRenderRef.extend({ slot: z.string().min(1).max(16), adoptedBy: z.string().regex(HTML_RENDER_ID).optional() });
export type HtmlDraftView = z.infer<typeof HtmlDraftView>;
/** Attached drafts plus the ones still being checked. */
export const HTML_DRAFTS_LIMIT = 2 * HTML_RENDERS_PER_LINE;

/** Fetch directives (CSP3's `-elem`/`-attr` forms too): each source must be one of OFFLINE_SOURCES. */
const FETCH_DIRECTIVE = /^[a-z]+(?:-[a-z]+)*-src(?:-(?:elem|attr))?$/;
const OFFLINE_SOURCES = new Set(["'none'", "'unsafe-inline'", "data:"]);
/** Non-fetch directives the policy may name, each only as `'none'`. Any other directive refuses the policy. */
const NONE_ONLY = new Set(["default-src", "base-uri", "form-action"]);
/** The trusted document head: only its charset and viewport `<meta>` may come before the policy (no refresh, no other `http-equiv`). */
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
 * The card accepts a size-bounded UTF-8 document whose head starts with an offline policy, optionally preceded by
 * charset and viewport `<meta>` tags. This places the policy before any author markup.
 */
export function offlineDocument(bytes: Uint8Array): string | null {
  if (!bytes.length || bytes.length > CHAT_HTML_DOCUMENT_LIMIT) return null;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
  const head = HEAD_POLICY.exec(text);
  return head && offlinePolicy(head[1]!) ? text : null;
}

/** One answer's base64: a whole small document, or one part of a long one. */
export function isChatHtmlBase64(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= HTML_PART_BASE64_LIMIT
    && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

/**
 * The card (a component template; the chat wraps it with the `ccb` runtime, whose listener answers only its parent). Built with
 * the DOM only. `ccb.data` supplies the title, base64 document and whether Esc should close the enlarged view. A long document
 * does not fit the card page's own size cap: `ccb.data.later` asks the chat page for it (`want-document` → `ccbDocument`).
 */
// Insert the close shortcut inside enlarged documents, including saved documents without a keyboard listener.
const escapeScript = "<script>addEventListener('keydown',event=>{if(event.key==='Escape'&&!event.isComposing)"
  + "parent.postMessage({type:'botling-html-escape'},'*')},true)</script>";
const escapeScriptLiteral = JSON.stringify(escapeScript).replace(/<\//g, "<\\/");
const TEMPLATE = [
  "<style>",
  // The generic component page defaults to dark. Match the chat before compositing a transparent chart.
  ":root{color-scheme:light dark}body{color:CanvasText}",
  ".hr-frame{display:block;width:100%;height:0;border:0;margin:0;background:transparent}",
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
  "  const warning = (words) => {",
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
  "    p.title = words;",
  "    const name = document.createElement('span');",
  "    name.className = 'hr-title';",
  "    name.textContent = words;",
  "    p.append(svg, name);",
  "    return p;",
  "  };",
  "  const note = () => {",
  "    const words = '無法載入這個視覺內容';",
  "    box.replaceChildren(warning(title ? title + '：' + words : words));",
  "  };",
  "  const show = (encoded) => {",
  "  let html = null;",
  "  if (typeof encoded === 'string' && encoded) {",
  "    try {",
  "      const bin = atob(encoded);",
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
  // The data files changed (a card the ticket pane pins): the page reads them again, and an old read error goes.
  "    if (event.source === parent && event.data?.ccbChanged === true) {",
  "      for (const note of box.querySelectorAll('.hr-note')) note.remove();",
  "      frame.contentWindow?.postMessage({ type: 'botling-data-changed' }, '*');",
  "      return;",
  "    }",
  // The chat page's answer about a data file, passed down; a file it cannot read is also said above the page.
  "    const answer = event.source === parent ? event.data?.ccbFile : null;",
  "    if (answer) {",
  "      const error = typeof answer.error === 'string' ? answer.error : undefined;",
  "      if (error && ![...box.querySelectorAll('.hr-note')].some((note) => note.title === error)) box.prepend(warning(error));",
  "      frame.contentWindow?.postMessage({ type: 'botling-data', id: answer.id, blob: answer.blob, error }, '*');",
  "      return;",
  "    }",
  "    if (!frame.contentWindow || event.source !== frame.contentWindow || event.origin !== 'null') return;",
  "    const message = event.data;",
  "    if (message?.type === 'botling-data-request' && typeof message.id === 'number' && typeof message.name === 'string') {",
  "      parent.postMessage({ ccb: 'want-data', id: message.id, name: message.name }, '*');",
  "      return;",
  "    }",
  // botling.openStep in the page: passed on only while the user's own click or key press in this card is fresh. The sandboxed
  // page cannot fake that; a press in the page also activates this frame, one elsewhere in the chat does not.
  "    if (message?.type === 'botling-open-step') {",
  "      if (typeof message.step === 'string' && navigator.userActivation?.isActive) parent.postMessage({ ccb: 'open-step', step: message.step.slice(0, 32) }, '*');",
  "      return;",
  "    }",
  "    if (message?.type === 'botling-html-failed') {",
  "      parent.postMessage({ ccb: 'html-failed' }, '*');",
  "      return;",
  "    }",
  "    if (data.expanded && message?.type === 'botling-html-escape') {",
  "      parent.postMessage({ ccb: 'html-render-escape' }, '*');",
  "      return;",
  "    }",
  "    if (!message || message.type !== 'botling-html-height') return;",
  "    const height = message.height;",
  "    if (!Number.isSafeInteger(height) || height < 0) return;",
  "    frame.style.height = Math.max(1, Math.min(height, MAX)) + 'px';",
  "  });",
  // Give the sandboxed child's queued height message time to cross the frame boundary.
  // A fallback shown on the next paint can displace the loading skeleton before the measured height arrives.
  "  frame.addEventListener('load', () => {",
  "    if (frame.style.height) return;",
  "    setTimeout(() => { if (!frame.style.height) frame.style.height = '160px'; }, 250);",
  "  }, { once: true });",
  "  if (data.expanded) {",
  "    const head = new RegExp(" + JSON.stringify(HEAD_POLICY.source) + ").exec(html);",
  "    if (head) html = html.slice(0, head[0].length) + " + escapeScriptLiteral + " + html.slice(head[0].length);",
  "  }",
  "  frame.srcdoc = html;",
  "  box.replaceChildren(frame);",
  "  };",
  "  if (!data.later) { show(data.html); return; }",
  "  let shown = false;",
  "  window.addEventListener('message', (event) => {",
  "    if (shown || event.source !== parent || typeof event.data?.ccbDocument !== 'string') return;",
  "    shown = true;",
  "    show(event.data.ccbDocument);",
  "  });",
  "  parent.postMessage({ ccb: 'want-document' }, '*');",
  "})();",
  "</script>",
].join("\n");

/** The card as the chat's component list carries it: pin-only, so the composer's / menu never offers it. */
export const HTML_RENDER_INFO = {
  template: TEMPLATE, version: 1, updated: false, sizes: ["4x2"], icon: null, title: "HTML", pinOnly: true,
};
