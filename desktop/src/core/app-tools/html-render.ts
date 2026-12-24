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
import { DATA_BOOTSTRAP, dataFiles, dataManifest, HtmlDataArgs, type HtmlData } from "./html-data";
import { htmlFile, tooLargeMessage, type HtmlWorkspace } from "./html-file";
import { HTML_RENDER_BASE_STYLE as baseStyle } from "../../contract/html-render-style";
import { typesetMath } from "./html-math";
import { renderFile, writeHtmlRender, type PendingCopy } from "./html-render-store";

const inlineHtml = z.string().min(1).max(HTML_INPUT_LIMIT);
const sources = { html: inlineHtml.optional(), file: z.string().min(1).max(HTML_FILE_PATH_LIMIT).optional(), data: HtmlDataArgs.optional() };
type Source = { html?: string; file?: string; data?: HtmlData };
const oneSource = (...given: unknown[]) => given.filter(value => value !== undefined).length === 1;
export const HtmlPreviewArgs = z.strictObject(sources).refine(({ html, file }) => oneSource(html, file));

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
  preview: z.string().min(1).max(64).optional(),
  title: z.string().trim().min(1).max(HTML_TITLE_LIMIT),
  height: z.number().int()
    .transform(height => Math.max(HTML_RESERVED_HEIGHT_MIN, Math.min(HTML_RESERVED_HEIGHT_MAX, height))).optional(),
}).refine(({ preview, html, file }) => oneSource(preview, html, file))
  .refine(({ preview, data }) => preview === undefined || data === undefined);

/** A preview of the current turn, as html_render attaches it by code (html-drafts.ts holds them). */
export type KeptPreview = { document: string; height: number; file?: string; data?: HtmlData };

// The generated policy and bootstrap run ahead of author markup.
export const HTML_RENDER_CSP = [
  "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
  "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src data:",
].join("; ");
const removed = new Set(["base", "meta", "link", "iframe", "frame", "frameset", "object", "embed", "portal", "fencedframe"]);
type RenderOptions = { warnings?: string[] };
// The chart kit was removed on 2026-12-17. Bots and memories may still link it: drop that link, never resolve the name.
const oldKit = /(^|\/)botling-kit\.css$/i;
const oldKitWarning = "warning: botling-kit.css no longer exists; the link was removed.";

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


const bootstrap = `
for (const name of ['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','WebTransport','PaymentRequest']) {
  Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
}
// botling.openStep("T-04"): a ticket's pinned chart asks for that step's small report. Only from a trusted click or key press;
// the card around this page checks the press was in it, and only a card pinned to a ticket is answered (Web/src/component-frames.ts).
{
  const openStep = step => {
    const event = window.event;
    if (event?.isTrusted && (event.type === 'click' || event.type === 'keydown') && typeof step === 'string') {
      parent.postMessage({ type: 'botling-open-step', step }, '*');
    }
  };
  Object.defineProperty(window, 'botling', { configurable: true, value: Object.freeze({ openStep }) });
}
// A page that throws is told to the card: a copy pinned outside the chat leaves it out.
// In a block: the card's own scripts share the top-level scope, and may use the name.
{
const failed = () => parent.postMessage({ type: 'botling-html-failed' }, '*');
addEventListener('error', event => { if (event.error != null) failed(); });
addEventListener('unhandledrejection', failed);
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

export function renderDocument(source: string | Source, workspace?: HtmlWorkspace, options: RenderOptions = {}): string {
  const input: Source = typeof source === "string" ? { html: source } : source;
  const data = input.data ? dataManifest(dataFiles(input.data)) : "";
  const local = input.file === undefined ? undefined : htmlFile(input.file, workspace);
  const html = local?.html ?? input.html ?? "";
  // Only HTML the model typed is held to 48 KiB; a file on disk is bounded by the finished document.
  if (!html.trim() || !local && Buffer.byteLength(JSON.stringify(html)) - 2 > HTML_INPUT_LIMIT) {
    throw new Error("Supply self-contained HTML or SVG: inline html within 48 KiB of JSON-escaped UTF-8, or a longer page as a file.");
  }
  const document = parse(html, { scriptingEnabled: true });
  sanitize(document, node => {
    if (node.tagName === "link" && node.attrs.some(a => a.name === "href" && oldKit.test(a.value.trim()))) {
      if (!options.warnings?.includes(oldKitWarning)) options.warnings?.push(oldKitWarning);
      return;
    }
    local?.inline(node);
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
    + data
    + `<script>${bootstrap}${data ? DATA_BOOTSTRAP : ""}</script>${head ? serialize(head) : ""}</head>`
    + `${body ? serializeOuter(body) : "<body></body>"}</html>`;
  const bytes = Buffer.byteLength(markup);
  if (bytes > CHAT_HTML_DOCUMENT_LIMIT) {
    const parts = local?.parts ?? [{ label: "inline html", bytes: Buffer.byteLength(html) }];
    // What the files do not account for: Botling's own head, markup the parser added, an asset used more than once.
    const rest = bytes - parts.reduce((sum, part) => sum + part.bytes, 0);
    throw new Error(tooLargeMessage([...parts, { label: "page markup, Botling's own head and repeated assets", bytes: Math.max(0, rest) }, { label: "total", bytes }]));
  }
  return markup;
}

export function attachHtmlRender(directory: string, messageId: string, refs: readonly HtmlRenderRef[], input: unknown,
  workspace?: HtmlWorkspace, options?: RenderOptions & { preview?: (code: string) => KeptPreview | undefined; copying?: PendingCopy[] }): HtmlRenderRef {
  const args = HtmlRenderArgs.safeParse(input);
  if (!args.success) throw new Error(htmlArgsError(args.error,
    "html_render takes only requestId, title, height, preview (a code from html_preview), html (inline HTML) or file (absolute local path), exactly one, and data ([{file, name}]).",
    "html_render requires a valid requestId, title, and exactly one of preview (a code from html_preview), html (inline HTML) or file (absolute local path). " +
    "A preview code already holds its data. Height, if supplied, must be an integer in CSS pixels."));
  const { requestId, title } = args.data;
  const kept = args.data.preview === undefined ? undefined : options?.preview?.(args.data.preview);
  if (args.data.preview !== undefined && !kept) {
    throw new Error("Unknown or expired preview code: it lasts only for the reply turn whose html_preview returned it. Pass html or file instead, or preview again.");
  }
  const height = args.data.height ?? kept?.height;
  const id = createHash("sha256").update(JSON.stringify([messageId, requestId])).digest("hex");
  const previous = refs.find(ref => ref.id === id);
  if (!previous && refs.length >= HTML_RENDERS_PER_LINE) throw new Error("This reply already has eight HTML attachments.");
  const document = kept?.document ?? renderDocument(args.data, workspace, options);
  // Checked again here: a preview's code may attach files that have changed since.
  const source = kept ? kept.data : args.data.data;
  const data = source && dataFiles(source);
  if (previous) {
    const saved = renderFile(directory, id).read();
    if (previous.title !== title || previous.height !== height || saved?.html !== document) {
      throw new Error("Reuse requestId only for the same HTML attachment.");
    }
    return previous;
  }
  writeHtmlRender(directory, id, { messageId, html: document, ...(data ? { data } : {}) }, options?.copying);
  return { id, title, ...(height === undefined ? {} : { height }) };
}

export { readHtmlRender } from "./html-render-store";
