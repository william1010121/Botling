// The chat's offline HTML attachments and their component template.
import { z } from "zod";

export const HTML_RENDER_TOOL = "html_render";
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
export const HTML_DOCUMENT_LIMIT = 256 * 1024;
// A single local base64 document plus its RPC headers must fit a 256 KiB frame.
export const CHAT_HTML_DOCUMENT_LIMIT = 128 * 1024;
const CHAT_HTML_BASE64_LIMIT = 4 * Math.ceil(CHAT_HTML_DOCUMENT_LIMIT / 3);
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
  if (!bytes.length || bytes.length > HTML_DOCUMENT_LIMIT) return null;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
  const head = HEAD_POLICY.exec(text);
  return head && offlinePolicy(head[1]!) ? text : null;
}

export function isChatHtmlBase64(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= CHAT_HTML_BASE64_LIMIT
    && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

/**
 * The card (a component template; the chat wraps it with the `ccb` runtime, whose listener answers only its parent). Built with
 * the DOM only. `ccb.data` supplies the title, base64 document and whether Esc should close the enlarged view.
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
  "})();",
  "</script>",
].join("\n");

/** The card as the chat's component list carries it: pin-only, so the composer's / menu never offers it. */
export const HTML_RENDER_INFO = {
  template: TEMPLATE, version: 1, updated: false, sizes: ["4x2"], icon: null, title: "HTML", pinOnly: true,
};
