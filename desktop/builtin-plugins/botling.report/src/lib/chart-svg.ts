// Inline chart SVGs written by the report kit (mkplotly.py, vl-convert, matplotlib, …) into a report page.
// The SVG is rebuilt from an allowlist: scripts, foreign content, event handlers, external links, at-rules,
// non-fragment url()s and font families other than the page font are dropped; ids are prefixed so two charts
// never share one, and a <style> block is scoped to its own <svg>.

/** Elements kept as they are (their attributes are still filtered). */
const KEEP = new Set([
  "svg", "g", "defs", "symbol", "use", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "text", "tspan", "textPath", "title", "desc", "clipPath", "mask", "pattern", "marker",
  "linearGradient", "radialGradient", "stop", "style",
]);
/** Elements dropped together with everything inside them. */
const DROP_ALL = new Set([
  "script", "foreignobject", "iframe", "object", "embed", "image", "img", "video", "audio", "canvas",
  "animate", "animatemotion", "animatetransform", "set", "handler", "listener", "metadata", "font", "font-face",
]);
const KEEP_LOWER = new Map([...KEEP].map((name) => [name.toLowerCase(), name]));

const TAG = /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[^\s=/>"']+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
const ATTR = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const PAGE_FONT = /^\s*var\(--(?:sys|mono)\b/i;
const PAINT = new Set(["fill", "stroke", "color", "stop-color", "flood-color", "lighting-color"]);
const SVG_CSS = new Set([
  ...PAINT,
  "opacity", "fill-opacity", "stroke-opacity", "stop-opacity", "fill-rule", "clip-rule", "clip-path", "mask", "filter",
  "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset", "stroke-miterlimit",
  "marker-start", "marker-mid", "marker-end", "paint-order", "vector-effect", "shape-rendering",
  "font-family", "font-size", "font-weight", "font-style", "font-variant", "font-variant-numeric", "text-anchor", "text-decoration",
  "letter-spacing", "word-spacing", "white-space", "dominant-baseline", "alignment-baseline", "baseline-shift",
  "text-shadow", "text-rendering", "pointer-events", "cursor", "display", "visibility", "overflow",
  "transform", "transform-origin", "isolation", "mix-blend-mode", "box-sizing",
]);
type MapPaint = (value: string) => string;

const ENGINE = /^[a-z0-9-]{1,24}$/;

export interface ChartSvg {
  svg: string;
  /** `data-botling-chart` on the root <svg> (the kit's mark), or null for an unmarked file. */
  engine: string | null;
  /** The colours are the shell's CSS variables, so one copy serves light and dark. */
  themed: boolean;
  /** What was removed, for the build's warnings. */
  removed: string[];
}

function escAttr(value: string): string {
  return value.replace(/&(?![a-zA-Z]+;|#\d+;|#x[0-9a-fA-F]+;)/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** Rewrite fragment references (`url(#a)`, `url('#a')`) to the prefixed ids. */
function prefixUrls(value: string, prefix: string): string {
  return value.replace(/url\(\s*(['"]?)#([^'")\s]+)\1\s*\)/gi, (_m, q: string, id: string) => `url(${q}#${prefix}${id}${q})`);
}

/** A CSS value is safe when every url() is a fragment and nothing can run or load. */
function unsafeCss(value: string): boolean {
  // HTML entities are decoded after we rebuild attributes. Reject them and CSS escape/comment syntax
  // before looking at function names, so an encoded URL cannot pass as a paint or cursor.
  if (/[&\\@{}<>]|\/\*|javascript:/i.test(value)) return true;
  const withoutFragments = value.replace(/url\(\s*(['"]?)#[\w:.-]+\1\s*\)/gi, "");
  for (const [, name, open] of withoutFragments.matchAll(/([\w-]+)\s*(\()?/g)) {
    if (open && !/^(?:rgba?|hsla?|color-mix|var|(?:matrix|translate|scale|rotate|skew)[xyz]?)$/i.test(name ?? "")) return true;
  }
  return false;
}

/** Filter declarations: unsafe ones and font families other than the page font go. */
function cleanDecls(css: string, prefix: string, removed: Set<string>, mapPaint?: MapPaint): string {
  const kept: string[] = [];
  for (const raw of css.split(";")) {
    const decl = raw.trim();
    if (!decl) continue;
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const value = decl.slice(colon + 1).trim();
    if (unsafeCss(decl)) { removed.add("unsafe CSS"); continue; }
    if (prop === "font-family" && !PAGE_FONT.test(value)) continue;
    // Plotly's Sankey wrapper writes these defaults into its export.
    if ((prop === "position" && (value === "relative" || value === "absolute")) || (prop === "left" && value === "0px")) continue;
    if (!SVG_CSS.has(prop)) { removed.add(`CSS ${prop}`); continue; }
    const paint = mapPaint && PAINT.has(prop) ? mapPaint(value) : value;
    kept.push(`${prop}:${prefixUrls(paint, prefix)}`);
  }
  return kept.join(";");
}

function skipAtRule(prelude: string, removed: Set<string>): boolean {
  if (!prelude.trimStart().startsWith("@")) return false;
  removed.add("CSS at-rule");
  return true;
}

/** Scan each rule once, skipping whole at-rules and nested blocks. */
function* styleRules(css: string, removed: Set<string>): Generator<[string, string]> {
  if (!css.includes("{")) return;
  const text = css.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
  let start = 0;
  let open = 0;
  let depth = 0;
  let selector = "";
  let nested = false;
  for (const token of text.matchAll(/[{};]/g)) {
    const { index } = token;
    if (token[0] === "{") {
      if (depth === 0) {
        selector = text.slice(start, index).trim();
        open = index + 1;
        nested = false;
      } else {
        nested = true;
      }
      depth++;
    } else if (token[0] === "}" && depth > 0) {
      if (--depth > 0) continue;
      if (!skipAtRule(selector, removed) && !nested) yield [selector, text.slice(open, index)];
      start = index + 1;
    } else if (depth === 0) {
      skipAtRule(text.slice(start, index), removed);
      start = index + 1;
    }
  }
}

/** Scope a <style> block's selectors to this chart's root id. */
function cleanStyle(css: string, prefix: string, rootId: string, removed: Set<string>, mapPaint?: MapPaint): string {
  const out: string[] = [];
  for (const [selector, declarations] of styleRules(css, removed)) {
    const selectors = selector.split(",").map((s) => s.trim()).filter((sel) => {
      if (/^[a-zA-Z0-9_#.*:\s>\-]+$/.test(sel) && !/^[>]/.test(sel)) return true;
      removed.add("unsafe selector");
      return false;
    }).map((sel) => {
      const renamed = sel.replace(/#([A-Za-z_][\w-]*)/g, (_x, id: string) => `#${prefix}${id}`);
      return renamed === `#${rootId}` || renamed.startsWith(`#${rootId} `) || renamed.startsWith(`#${rootId}.`)
        || renamed.startsWith(`#${rootId}:`) || renamed.startsWith(`#${rootId}>`) ? renamed : `#${rootId} ${renamed}`;
    });
    const decls = cleanDecls(declarations, prefix, removed, mapPaint);
    if (selectors.length && decls) out.push(`${selectors.join(",")}{${decls}}`);
  }
  return out.join("\n");
}

/**
 * Rebuild a chart SVG from the allowlist. `prefix` (e.g. `bc1-`) goes before every id and fragment reference;
 * `extraClass` is added to the root (`fg-l` / `fg-d` for a light/dark pair); `label` becomes its aria-label.
 */
export function sanitizeChartSvg(source: string, prefix: string, opts: { extraClass?: string; label?: string; mapPaint?: MapPaint } = {}): ChartSvg {
  const removed = new Set<string>();
  const text = source
    .replace(/^﻿/, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  const out: string[] = [];
  let skip = 0; // depth inside a DROP_ALL element
  let pos = 0;
  let rootSeen = false;
  let rootDone = false;
  const open: string[] = []; // kept elements not closed yet, so the output is always balanced
  let rootId = "";
  let engine: string | null = null;
  let styleOpen = false;
  let styleText = "";
  const pendingStyles: Array<{ at: number; css: string }> = [];

  const pushText = (chunk: string) => {
    if (!chunk) return;
    if (styleOpen) { styleText += chunk; return; }
    if (skip > 0 || !rootSeen || rootDone) return;
    out.push(chunk.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, c: string) => c.replace(/&/g, "&amp;").replace(/</g, "&lt;")).replace(/</g, "&lt;"));
  };

  for (const m of text.matchAll(TAG)) {
    pushText(text.slice(pos, m.index));
    pos = (m.index ?? 0) + m[0].length;
    const closing = m[1] === "/";
    const rawName = m[2] ?? "";
    const lower = rawName.toLowerCase();
    const selfClosing = m[4] === "/";

    if (styleOpen) {
      if (closing && lower === "style") {
        styleOpen = false;
        pendingStyles.push({ at: out.length, css: styleText });
        out.push("");
        out.push("</style>");
        open.pop();
      } else {
        styleText += m[0];
      }
      continue;
    }
    if (DROP_ALL.has(lower)) {
      removed.add(`<${lower}>`);
      if (!selfClosing) skip += closing ? -1 : 1;
      if (skip < 0) skip = 0;
      continue;
    }
    if (skip > 0 || rootDone) continue;
    const name = KEEP_LOWER.get(lower);
    if (!name) { removed.add(`<${lower}>`); continue; }
    if (!rootSeen) {
      if (closing || name !== "svg") continue;
    }
    if (closing) {
      const at = open.lastIndexOf(name);
      if (at < 0) continue;
      while (open.length > at) out.push(`</${open.pop()}>`);
      if (open.length === 0) rootDone = true;
      continue;
    }

    const isRoot = !rootSeen && name === "svg";
    const attrs: string[] = [];
    let classes = "";
    for (const a of (m[3] ?? "").matchAll(ATTR)) {
      const attr = a[1] ?? "";
      const key = attr.toLowerCase();
      const value = a[2] ?? a[3] ?? a[4] ?? "";
      if (key.startsWith("on")) { removed.add("event handler"); continue; }
      if (key === "xml:base") { removed.add("external base"); continue; }
      if (key === "href" || key === "xlink:href") {
        if (!value.trim().startsWith("#")) { removed.add("external link"); continue; }
        attrs.push(`${attr}="#${prefix}${escAttr(value.trim().slice(1))}"`);
        continue;
      }
      if (key === "font-family") { if (PAGE_FONT.test(value)) attrs.push(`font-family="${escAttr(value)}"`); continue; }
      if (key === "style") {
        const css = cleanDecls(value, prefix, removed, opts.mapPaint);
        if (css) attrs.push(`style="${escAttr(css)}"`);
        continue;
      }
      if (/javascript:|data:/i.test(value) || ((SVG_CSS.has(key) || /url\s*\(/i.test(value)) && unsafeCss(value))) { removed.add("unsafe attribute"); continue; }
      if (key === "id") {
        const id = `${prefix}${value}`;
        if (isRoot) rootId = id;
        attrs.push(`id="${escAttr(id)}"`);
        continue;
      }
      if (isRoot && key === "data-botling-chart") {
        if (ENGINE.test(value)) engine = value;
        continue;
      }
      if (isRoot && (key === "class")) { classes = value; continue; }
      if (isRoot && (key === "role" || key === "aria-label" || key === "aria-labelledby" || key === "data-botling-theme")) continue;
      if (key === "aria-labelledby" || key === "aria-describedby") {
        attrs.push(`${attr}="${escAttr(value.split(/\s+/).filter(Boolean).map((v) => prefix + v).join(" "))}"`);
        continue;
      }
      if (!/^[a-zA-Z_:][\w:.-]*$/.test(attr)) continue;
      const paint = opts.mapPaint && PAINT.has(key) ? opts.mapPaint(value) : value;
      attrs.push(`${attr}="${escAttr(prefixUrls(paint, prefix))}"`);
    }
    if (isRoot) {
      rootSeen = true;
      if (!rootId) { rootId = `${prefix}root`; attrs.push(`id="${rootId}"`); }
      const cls = [classes, opts.extraClass].filter(Boolean).join(" ").trim();
      if (cls) attrs.push(`class="${escAttr(cls)}"`);
      attrs.push('role="img"');
      if (opts.label) attrs.push(`aria-label="${escAttr(opts.label)}"`);
      if (engine) attrs.push(`data-botling-chart="${engine}"`);
    }
    if (name === "style") {
      if (selfClosing) continue;
      styleOpen = true;
      styleText = "";
      open.push("style");
      out.push("<style>");
      continue;
    }
    out.push(`<${name}${attrs.length ? " " + attrs.join(" ") : ""}${selfClosing ? "/" : ""}>`);
    if (!selfClosing) open.push(name);
    else if (isRoot) rootDone = true;
  }
  pushText(text.slice(pos));
  if (!rootSeen) throw new Error("not an SVG file (no <svg> root)");
  if (styleOpen) {
    pendingStyles.push({ at: out.length, css: styleText });
    out.push("");
  }
  while (open.length) out.push(`</${open.pop()}>`);
  for (const s of pendingStyles) out[s.at] = cleanStyle(s.css, prefix, rootId, removed, opts.mapPaint);
  let svg = out.join("");
  const themed = /var\(--/.test(svg);
  if (themed) svg = svg.replace(/^<svg\b/, '<svg data-botling-theme="vars"');
  return { svg, engine, themed, removed: [...removed] };
}
