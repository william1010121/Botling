// Remote v1 page (docs/remote-v1.md): updating what is on screen without rebuilding it, so the scroll, a text
// selection, an open fold, the focused field and a chart's frame survive an update.

/**
 * Makes `parent`'s children these nodes, keeping each child that already looks the same (with its listeners; what tells
 * two rows apart must be in their attributes). A node with `data-wrap` is kept by that name and filled the same way.
 */
export function sync(parent: Node, nodes: Node[]): void {
  const old = new Set<Node>(parent.childNodes);
  let at = parent.firstChild;
  for (const node of nodes) {
    let keep: Node | null = null;
    const wrap = node instanceof Element ? node.getAttribute("data-wrap") : null;
    if (old.has(node)) keep = node;
    else {
      for (const child of old) {
        if (wrap ? child instanceof Element && child.getAttribute("data-wrap") === wrap : child.isEqualNode(node)) { keep = child; break; }
      }
      if (keep && wrap) sync(keep, [...node.childNodes]);
    }
    const next = keep ?? node;
    old.delete(next);
    if (next === at) at = next.nextSibling;
    else parent.insertBefore(next, at);
  }
  for (const child of old) parent.removeChild(child);
}

/**
 * Makes `old` look like `next` in place: the same elements and text nodes stay where they can (text that only grew is
 * appended to). A chart's card (`data-render`) is left as it is: its frame must not load again.
 */
export function morph(old: Node, next: Node): void {
  if (old instanceof Text) {
    const text = next.textContent ?? "";
    if (old.data === text) return;
    if (text.startsWith(old.data)) old.appendData(text.slice(old.data.length));
    else old.data = text;
    return;
  }
  if (!(old instanceof Element) || !(next instanceof Element)) return;
  if (old.hasAttribute("data-render") || old.hasAttribute("data-own")) return;
  for (const { name } of [...old.attributes]) if (!next.hasAttribute(name)) old.removeAttribute(name);
  for (const { name, value } of [...next.attributes]) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  // The old children by name (and chart), in order: each new child takes the first one left (one pass, however many).
  const kind = (node: Node) => `${node.nodeName} ${node instanceof Element ? node.getAttribute("data-render") ?? node.getAttribute("data-own") ?? "" : ""}`;
  const spare = new Map<string, ChildNode[]>();
  for (const child of old.childNodes) {
    const list = spare.get(kind(child));
    if (list) list.push(child);
    else spare.set(kind(child), [child]);
  }
  let at = old.firstChild;
  for (const node of [...next.childNodes]) {
    const hit = spare.get(kind(node))?.shift();
    const kept = hit ?? node;
    if (kept === at) at = kept.nextSibling;
    else old.insertBefore(kept, at);
    if (hit) morph(hit, node);
  }
  for (const list of spare.values()) for (const child of list) old.removeChild(child);
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** A 24 × 24 line icon of one path; its label is for tooltips and tests, the icon itself is hidden from readers. */
export function svg(path: string, label: string): SVGSVGElement {
  const el = document.createElementNS(SVG_NS, "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("aria-hidden", "true");
  el.classList.add("icon");
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", path);
  el.append(p);
  el.dataset.label = label;
  return el;
}

export type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string | boolean | ((event: Event) => void)> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (typeof value === "function") el.addEventListener(name.slice(2), value);
    else if (value === true) el.setAttribute(name, "");
    else if (value !== false) el.setAttribute(name, value);
  }
  for (const child of children) if (child !== null && child !== undefined && child !== false) el.append(child);
  return el;
}
