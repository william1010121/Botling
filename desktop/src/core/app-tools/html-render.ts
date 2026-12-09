// Coordinator HTML attachments live beside the bot's chat log. The log keeps only references so
// streaming updates and history pages stay small. The sidecar carries the message id because the
// daemon can page older lines from its durable log after the core's chat tail has rotated.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { defaultTreeAdapter, parse, serialize, serializeOuter } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { z } from "zod";
import {
  CHAT_HTML_DOCUMENT_LIMIT, HTML_INPUT_LIMIT, HTML_RENDER_ID, HTML_RENDERS_PER_LINE, HTML_REQUEST_ID, HTML_TITLE_LIMIT, HtmlRenderRef,
  offlineDocument, offlinePolicy,
} from "../../contract/html-render";
import { stateFile } from "../state-file";

const StoredDocument = z.strictObject({ messageId: z.string(), html: z.string() }).nullable();
export const HtmlRenderArgs = z.strictObject({
  requestId: z.string().regex(HTML_REQUEST_ID),
  html: z.string().min(1).max(HTML_INPUT_LIMIT),
  title: z.string().trim().min(1).max(HTML_TITLE_LIMIT),
});

// Ported from core-v5/src/visuals/document.ts. The generated policy and bootstrap run ahead of author markup.
const policy = [
  "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
  "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src data:",
].join("; ");
const removed = new Set(["base", "meta", "link", "iframe", "frame", "frameset", "object", "embed", "portal", "fencedframe"]);
function sanitize(parent: DefaultTreeAdapterTypes.ParentNode) {
  parent.childNodes = parent.childNodes.filter(node => {
    if (!("tagName" in node)) return true;
    if (node.tagName === "meta") {
      const directive = node.attrs.find(attr => attr.name === "http-equiv")?.value.trim().toLowerCase();
      const content = node.attrs.find(attr => attr.name === "content")?.value;
      if (directive === "content-security-policy" && (!content || !offlinePolicy(content))) {
        throw new Error("The HTML declares a CSP that is not offline.");
      }
    }
    if (removed.has(node.tagName.toLowerCase())) return false;
    node.attrs = node.attrs.filter(({ name }) => !["ping", "download", "target", "autofocus"].includes(name));
    sanitize(node);
    if ("content" in node) sanitize((node as DefaultTreeAdapterTypes.Template).content);
    return true;
  });
}

const bootstrap = `
for (const name of ['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','WebTransport','PaymentRequest']) {
  Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
}
addEventListener('DOMContentLoaded', () => {
  const body = document.body;
  if (!body) return;
  let last;
  const measure = () => {
    const height = Math.ceil(Math.max(body.getBoundingClientRect().height, body.scrollHeight));
    if (height !== last) {
      last = height;
      parent.postMessage({ type: 'botling-html-height', height }, '*');
    }
  };
  new ResizeObserver(measure).observe(body);
  addEventListener('resize', measure);
  measure();
}, { once: true });
`;

function renderDocument(html: string): string {
  if (!html.trim() || Buffer.byteLength(JSON.stringify(html)) - 2 > HTML_INPUT_LIMIT) {
    throw new Error("Supply self-contained HTML or SVG within 48 KiB of JSON-escaped UTF-8.");
  }
  const document = parse(html, { scriptingEnabled: true });
  sanitize(document);
  const root = document.childNodes.find(defaultTreeAdapter.isElementNode)!;
  const [head, body] = root.childNodes.filter(defaultTreeAdapter.isElementNode);
  const markup = '<!doctype html><html><head><meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">\n'
    + `<meta http-equiv="Content-Security-Policy" content="${policy}">\n`
    + '<style>:root{color-scheme:light dark}body{margin:0;display:flow-root;font:14px system-ui,sans-serif}'
    + 'svg,img,canvas{max-width:100%}</style>\n'
    + `<script>${bootstrap}</script>${head ? serialize(head) : ""}</head>`
    + `${body ? serializeOuter(body) : "<body></body>"}</html>`;
  if (Buffer.byteLength(markup) > CHAT_HTML_DOCUMENT_LIMIT) throw new Error("The generated HTML document exceeds 128 KiB.");
  return markup;
}

function renderFile(directory: string, id: string) {
  if (!HTML_RENDER_ID.test(id) || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("HTML render storage is unavailable.");
  }
  return stateFile({
    path: join(directory, `html-render-${id}.json`), dataDir: directory, schema: StoredDocument,
    maxBytes: 256 + 2 * CHAT_HTML_DOCUMENT_LIMIT, fallback: () => null, onCorrupt: "fallback",
  });
}

export function attachHtmlRender(directory: string, messageId: string, refs: readonly HtmlRenderRef[], input: unknown): HtmlRenderRef {
  const args = HtmlRenderArgs.safeParse(input);
  if (!args.success) throw new Error("html_render requires a requestId, title, and HTML document.");
  const { requestId, title, html } = args.data;
  const id = createHash("sha256").update(JSON.stringify([messageId, requestId])).digest("hex");
  const previous = refs.find(ref => ref.id === id);
  if (!previous && refs.length >= HTML_RENDERS_PER_LINE) throw new Error("This reply already has eight HTML attachments.");
  const document = renderDocument(html);
  const file = renderFile(directory, id);
  if (previous) {
    if (previous.title !== title || file.read()?.html !== document) throw new Error("Reuse requestId only for the same HTML attachment.");
    return previous;
  }
  file.write({ messageId, html: document });
  return { id, title };
}

export function readHtmlRender(directory: string, messageId: string, id: string): string | null {
  if (!HTML_RENDER_ID.test(id)) return null;
  try {
    const saved = renderFile(directory, id).read();
    if (saved?.messageId !== messageId) return null;
    const bytes = Buffer.from(saved.html, "utf8");
    return bytes.length <= CHAT_HTML_DOCUMENT_LIMIT && offlineDocument(bytes) !== null ? bytes.toString("base64") : null;
  } catch { return null; }
}
