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
  if (old.hasAttribute("data-render")) return;
  for (const { name } of [...old.attributes]) if (!next.hasAttribute(name)) old.removeAttribute(name);
  for (const { name, value } of [...next.attributes]) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  const have = [...old.childNodes];
  const want = [...next.childNodes];
  const used = new Set<Node>();
  let at = old.firstChild;
  for (const node of want) {
    const render = node instanceof Element ? node.getAttribute("data-render") : null;
    const hit = have.find((child) => !used.has(child) && child.nodeName === node.nodeName
      && (child instanceof Element ? child.getAttribute("data-render") : null) === render);
    const kept = hit ?? node;
    used.add(kept);
    if (kept === at) at = kept.nextSibling;
    else old.insertBefore(kept, at);
    if (hit) morph(hit, node);
  }
  for (const child of have) if (!used.has(child)) old.removeChild(child);
}
