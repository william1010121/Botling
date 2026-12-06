import { defaultTreeAdapter as tree, parse, parseFragment, serializeOuter } from 'parse5'
import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import { z } from 'zod'
import { byteBudget } from '../host/input.ts'

export const htmlLimit = 48 * 1024
export const documentLimit = 256 * 1024
export const maxHeight = 4096
export const htmlInput = z.string().min(1).max(htmlLimit).refine((html) => byteBudget(html, htmlLimit))
export const renderCsp = [
  "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
  "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src data:",
].join('; ')

const removed = new Set([
  'base', 'meta', 'link', 'iframe', 'frame', 'frameset', 'object', 'embed', 'portal', 'fencedframe',
])

function sanitize(parent: Tree.ParentNode) {
  parent.childNodes = parent.childNodes.filter((node) => {
    if (!('tagName' in node)) return true
    if (removed.has(node.tagName.toLowerCase())) return false
    node.attrs = node.attrs.filter(({ name }) => !['ping', 'download', 'target', 'autofocus'].includes(name))
    sanitize(node)
    if ('content' in node) sanitize((node as Tree.Template).content)
    return true
  })
}

// Run ahead of author scripts. WebRTC is outside the HTTP request interception layer.
const bootstrap = `
for (const name of ['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','WebTransport','PaymentRequest']) {
  Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
}
addEventListener('DOMContentLoaded', () => {
  const body = document.body;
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
`

export function renderDocument(input: string) {
  const document = parse(htmlInput.parse(input), { scriptingEnabled: true })
  sanitize(document)
  const root = document.childNodes.find(tree.isElementNode)!
  const head = root.childNodes.find(tree.isElementNode)!
  const trusted = parseFragment(head, `<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${renderCsp}">
<style>:root{color-scheme:light dark}body{margin:0;display:flow-root;font:14px system-ui,sans-serif}
svg,img,canvas{max-width:100%}</style>
<script>${bootstrap}</script>`)
  head.childNodes.unshift(...trusted.childNodes)
  const markup = '<!doctype html>' + serializeOuter(root)
  if (Buffer.byteLength(markup) > documentLimit) throw new Error('HTML document too large')
  return markup
}
