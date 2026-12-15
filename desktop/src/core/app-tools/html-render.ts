// Coordinator HTML attachments live beside the bot's chat log. The log keeps only references so
// streaming updates and history pages stay small. The sidecar carries the message id because the
// daemon can page older lines from its durable log after the core's chat tail has rotated.
import { createHash } from "node:crypto";
import { defaultTreeAdapter, parse, serialize, serializeOuter } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { z } from "zod";
import {
  CHAT_HTML_DOCUMENT_LIMIT, HTML_FILE_PATH_LIMIT, HTML_INPUT_LIMIT, HTML_RENDERS_PER_LINE, HTML_REQUEST_ID, HTML_RESERVED_HEIGHT_MAX, HTML_RESERVED_HEIGHT_MIN,
  HTML_TITLE_LIMIT, HtmlRenderRef, offlinePolicy,
} from "../../contract/html-render";
import { chartKit, htmlFile, inlineStyle, type HtmlWorkspace } from "./html-file";
import { typesetMath } from "./html-math";
import { renderFile } from "./html-render-store";

const inlineHtml = z.string().min(1).max(HTML_INPUT_LIMIT);
const sources = { html: inlineHtml.optional(), file: z.string().min(1).max(HTML_FILE_PATH_LIMIT).optional() };
type Source = { html?: string; file?: string };
const oneSource = ({ html, file }: Source) => (html === undefined) !== (file === undefined);
export const HtmlPreviewArgs = z.strictObject(sources).refine(oneSource);

/** Shown per unknown key at most; the rest are counted. */
const UNKNOWN_KEYS_SHOWN = 5;
/** Characters of one unknown key shown. */
const UNKNOWN_KEY_CHARS = 40;
/** JSON quotes C0 controls; this escapes C1, Unicode line breaks and bidi controls too (as `Delivery` quotes chat lines). */
const UNSAFE = /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** A key the model sent (outside text, L-004): one clean line, capped; bare when plainly an identifier, else JSON-quoted and escaped. */
function keyName(key: string): string {
  if (/^[A-Za-z0-9_$-]{1,40}$/.test(key)) return key;
  const chars = Array.from(key);
  const cut = chars.length > UNKNOWN_KEY_CHARS ? `${chars.slice(0, UNKNOWN_KEY_CHARS).join("")}…` : key;
  return JSON.stringify(cut).replace(UNSAFE, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * The arguments a tool call was refused for. Unknown keys are named (the strict schema still refuses them: agy sent
 * `width` and was told only that it needs html or file); any other failure keeps the tool's own sentence (`fallback`).
 */
export function htmlArgsError(error: z.ZodError, takes: string, fallback: string): string {
  const keys = error.issues.flatMap(issue => issue.code === "unrecognized_keys" ? issue.keys : []);
  if (!keys.length) return fallback;
  const shown = keys.slice(0, UNKNOWN_KEYS_SHOWN).map(keyName).join(", ");
  const more = keys.length > UNKNOWN_KEYS_SHOWN ? ` (+${keys.length - UNKNOWN_KEYS_SHOWN} more)` : "";
  return `unknown argument(s): ${shown}${more}; ${takes}`;
}

export const HtmlRenderArgs = z.strictObject({
  requestId: z.string().regex(HTML_REQUEST_ID),
  ...sources,
  title: z.string().trim().min(1).max(HTML_TITLE_LIMIT),
  height: z.number().int()
    .transform(height => Math.max(HTML_RESERVED_HEIGHT_MIN, Math.min(HTML_RESERVED_HEIGHT_MAX, height))).optional(),
}).refine(oneSource);

// The generated policy and bootstrap run ahead of author markup.
export const HTML_RENDER_CSP = [
  "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
  "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src data:",
].join("; ");
const removed = new Set(["base", "meta", "link", "iframe", "frame", "frameset", "object", "embed", "portal", "fencedframe"]);
type KitOptions = { bundledSkillsRoot?: string; warnings?: string[] };
const kitLink = '<link rel="stylesheet" href="botling-kit.css">';

function sanitize(parent: DefaultTreeAdapterTypes.ParentNode, inline: (node: DefaultTreeAdapterTypes.Element) => void) {
  parent.childNodes = parent.childNodes.filter(node => {
    if (!("tagName" in node)) return true;
    if (node.tagName === "meta") {
      const directive = node.attrs.find(attr => attr.name === "http-equiv")?.value.trim().toLowerCase();
      const content = node.attrs.find(attr => attr.name === "content")?.value;
      if (directive === "content-security-policy" && (!content || !offlinePolicy(content))) {
        throw new Error("The HTML declares a CSP that is not offline.");
      }
    }
    inline(node);
    if (removed.has(node.tagName.toLowerCase())) return false;
    node.attrs = node.attrs.filter(({ name }) => !["ping", "download", "target", "autofocus"].includes(name));
    sanitize(node, inline);
    if ("content" in node) sanitize((node as DefaultTreeAdapterTypes.Template).content, inline);
    return true;
  });
}

const baseStyle = `
/* Defaults for offline HTML attachments. */
:root{
  color-scheme:light dark;
  --bg:#FFFFFF;--fg:#1C1C1F;--fg-2:#5F5F68;--fg-3:#7A7A83;
  --grid:#E3E3E8;--axis:#CFCFD6;--surface:#F5F5F7;--border:#DADADF;--popover:#FFFFFF;
  --c1:#2F6FE0;--c2:#D9730D;--c3:#1E8A55;--c4:#7A4FD6;
  --c5:#D6336C;--c6:#0F8B8D;--c7:#B8860B;--c8:#6B7280;
  --accent:var(--c1);--pos:var(--c3);--neg:#D0342C;--warn:#B26A00;
  --r-sm:6px;--r:10px;--r-lg:12px;--gap:12px;--gutter:4px;
  --font:-apple-system,"PingFang TC","Noto Sans TC","Helvetica Neue",system-ui,sans-serif;
  --mono:ui-monospace,"SF Mono",Menlo,monospace;
}
@media (prefers-color-scheme: dark){
  :root{
    --bg:#1B1B1F;--fg:#EDEDF0;--fg-2:#A0A0A8;--fg-3:#8E8E96;
    --grid:#2E2E35;--axis:#3A3A42;--surface:#232328;--border:#303037;--popover:#2C2C33;
    --c1:#4C8DFF;--c2:#F2A64A;--c3:#4CC38A;--c4:#B18CFF;
    --c5:#FF7AA2;--c6:#3CC4C6;--c7:#E3C34A;--c8:#9CA3AF;
    --neg:#FF8A80;--warn:var(--c2);
  }
}
html{scrollbar-width:none;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;text-size-adjust:100%}
html::-webkit-scrollbar{display:none}
body{margin:0;display:flow-root;font:14.5px var(--font);color:var(--fg)}
/* The chat frame is as wide as the reply's text column: no browser inset beside the chart (a figure's 40px). */
figure{margin-inline:0}
svg,img,canvas{max-width:100%}
svg text{font-variant-numeric:tabular-nums}
/* TeX is typeset to native MathML (html-math.ts), a little larger like the chat's formulas. */
math{font-size:1.08em}
pre,code,kbd,samp{font-family:var(--mono)}
:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.bt-title{margin:0;font-size:16px;font-weight:650;line-height:1.35}
.bt-sub{margin:3px 0 0;font-size:13px;line-height:1.4;color:var(--fg-2)}
`;

const bootstrap = `
for (const name of ['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','WebTransport','PaymentRequest']) {
  Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
}
addEventListener('DOMContentLoaded', () => {
  const root = document.documentElement;
  const body = document.body;
  if (!body) return;
  let width = innerWidth;
  let viewportHeight = innerHeight;
  let measured;
  let reported;
  let dirty = false;
  let wasAnimating = false;
  let growths = 0;
  const maxFollowupGrowths = 24;
  const measure = () => {
    // Root scrollHeight includes the viewport. Use its box so the embed can also shrink.
    const padding = parseFloat(getComputedStyle(root).paddingBottom);
    const bodyEnd = body.getBoundingClientRect().top + scrollY + body.scrollHeight + padding;
    const height = Math.ceil(Math.max(root.getBoundingClientRect().height, bodyEnd));
    if (height === measured && innerWidth === width && innerHeight === viewportHeight) return;
    // Viewport-relative CSS can grow on its own as the parent applies our last height.
    // Let content changes through, but bound even a resize handler that rewrites the DOM on every acknowledgement.
    const driven = innerWidth === width && innerHeight > viewportHeight && innerHeight === reported && height > measured;
    const animating = document.getAnimations?.().some(animation => animation.playState === 'running');
    // The last animation frame can change layout after the animation is marked finished.
    const changed = mutations.takeRecords().length > 0 || dirty || animating || wasAnimating;
    if (height !== measured) dirty = false;
    wasAnimating = animating;
    const feedback = driven && (!changed || growths > maxFollowupGrowths);
    // Send the measurement that reaches the cap before suppressing further acknowledgements.
    if (driven && !feedback) growths++;
    width = innerWidth;
    viewportHeight = innerHeight;
    measured = height;
    if (feedback || height === reported) return;
    reported = height;
    parent.postMessage({ type: 'botling-html-height', height }, '*');
  };
  // Offscreen iframes can defer resize and paint callbacks while their scripts keep running.
  const contentChanged = () => { dirty = true; measure(); };
  const mutations = new MutationObserver(contentChanged);
  mutations.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  document.addEventListener('load', contentChanged, true);
  addEventListener('load', contentChanged, { once: true });
  document.fonts?.addEventListener('loadingdone', contentChanged);
  // :checked changes layout without mutating markup. Offscreen resize callbacks may be deferred.
  document.addEventListener('change', event => {
    if (event.target instanceof HTMLInputElement && event.target.type === 'radio') contentChanged();
  }, true);
  const observer = new ResizeObserver(measure);
  observer.observe(root);
  observer.observe(body);
  addEventListener('resize', measure);
  measure();
}, { once: true });
`;

export function renderDocument(source: string | Source, workspace?: HtmlWorkspace, kit: KitOptions = {}): string {
  const input: Source = typeof source === "string" ? { html: source } : source;
  const local = input.file === undefined ? undefined : htmlFile(input.file, workspace);
  const html = local?.html ?? input.html ?? "";
  if (!html.trim() || Buffer.byteLength(JSON.stringify(html)) - 2 > HTML_INPUT_LIMIT) {
    throw new Error("Supply self-contained HTML or SVG within 48 KiB of JSON-escaped UTF-8.");
  }
  const document = parse(html, { scriptingEnabled: true });
  // Charge the authored source above and the final snapshot below. Bound expansion even with repeated links.
  let css: string | null | undefined;
  let remaining = CHAT_HTML_DOCUMENT_LIMIT;
  const nearMiss = `warning: Write the kit link exactly as ${kitLink}. A link that only names botling-kit.css was removed.`;
  sanitize(document, node => {
    if (node.tagName !== "link" || node.attrs.length !== 2 ||
        !node.attrs.some(a => a.name === "rel" && a.value === "stylesheet") ||
        !node.attrs.some(a => a.name === "href" && a.value === "botling-kit.css")) {
      // The name is reserved for the bundled kit: a near miss is never resolved beside the author's file.
      if (node.tagName === "link" && node.attrs.some(a => a.name === "href" && /(^|\/)botling-kit\.css$/i.test(a.value.trim()))) {
        if (!kit.warnings?.includes(nearMiss)) kit.warnings?.push(nearMiss);
        return;
      }
      local?.inline(node);
      return;
    }
    if (css === undefined) {
      css = chartKit(kit.bundledSkillsRoot);
      if (!css) kit.warnings?.push("warning: Bundled botling-kit.css unavailable. Removed the stylesheet link.");
    }
    if (!css) return;
    remaining -= Buffer.byteLength(css);
    if (remaining < 0) throw new Error("The generated HTML document exceeds 128 KiB.");
    node.attrs = [];
    inlineStyle(node, css);
  });
  // After the author markup is checked: KaTeX's own MathML is trusted (trust: false) and is not sanitized again.
  typesetMath(document);
  const root = document.childNodes.find(defaultTreeAdapter.isElementNode)!;
  const [head, body] = root.childNodes.filter(defaultTreeAdapter.isElementNode);
  // Inline classic scripts lose defer. Run them after the rest of the DOM in their original order.
  if (body && local) for (const script of local.deferred) {
    defaultTreeAdapter.detachNode(script);
    defaultTreeAdapter.appendChild(body, script);
  }
  const markup = '<!doctype html><html><head><meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">\n'
    + `<meta http-equiv="Content-Security-Policy" content="${HTML_RENDER_CSP}">\n`
    + `<style>${baseStyle}</style>\n`
    + `<script>${bootstrap}</script>${head ? serialize(head) : ""}</head>`
    + `${body ? serializeOuter(body) : "<body></body>"}</html>`;
  if (Buffer.byteLength(markup) > CHAT_HTML_DOCUMENT_LIMIT) throw new Error("The generated HTML document exceeds 128 KiB.");
  return markup;
}

export function attachHtmlRender(directory: string, messageId: string, refs: readonly HtmlRenderRef[], input: unknown,
  workspace?: HtmlWorkspace, kit?: KitOptions): HtmlRenderRef {
  const args = HtmlRenderArgs.safeParse(input);
  if (!args.success) throw new Error(htmlArgsError(args.error,
    "html_render takes only requestId, title, height and html (inline HTML) or file (absolute local path), exactly one.",
    "html_render requires a valid requestId, title, and exactly one of html (inline HTML) or file (absolute local path). " +
    "Height, if supplied, must be an integer in CSS pixels."));
  const { requestId, title, height } = args.data;
  const id = createHash("sha256").update(JSON.stringify([messageId, requestId])).digest("hex");
  const previous = refs.find(ref => ref.id === id);
  if (!previous && refs.length >= HTML_RENDERS_PER_LINE) throw new Error("This reply already has eight HTML attachments.");
  const document = renderDocument(args.data, workspace, kit);
  const file = renderFile(directory, id);
  if (previous) {
    if (previous.title !== title || previous.height !== height || file.read()?.html !== document) throw new Error("Reuse requestId only for the same HTML attachment.");
    return previous;
  }
  file.write({ messageId, html: document });
  return { id, title, ...(height === undefined ? {} : { height }) };
}

export { readHtmlRender } from "./html-render-store";
