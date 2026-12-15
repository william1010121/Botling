// CSS as text for the Markdown report's frame (report-md-frame.ts): the chat's own Markdown rules picked from its
// stylesheets, the app's tokens following the frame's light or dark, and a card's own styles scoped to its shadow root.
// No CSSOM: the tab's tests run without one, and the cards' CSS is the worker's (any text; a bad rule only looks wrong).

type Block = { prelude: string; body: string | null };

/** The index after the string that starts at `at` (a quote), or the text's end. */
function skipString(css: string, at: number) {
  const quote = css[at];
  let index = at + 1;
  while (index < css.length && css[index] !== quote && css[index] !== "\n") index += css[index] === "\\" ? 2 : 1;
  return index + 1;
}

/** The text without comments (quoted strings kept as they are). */
export function stripComments(css: string) {
  let out = "", at = 0, index = 0;
  while (index < css.length) {
    const char = css[index];
    if (char === "\"" || char === "'") index = skipString(css, index);
    else if (char === "\\") index += 2;
    else if (char === "/" && css[index + 1] === "*") {
      const end = css.indexOf("*/", index + 2);
      out += css.slice(at, index) + " ";
      index = at = end < 0 ? css.length : end + 2;
    } else index++;
  }
  return out + css.slice(at);
}

/** The top-level rules and statements of comment-free CSS (a block's body is its text between the braces). */
export function cssBlocks(css: string): Block[] {
  const blocks: Block[] = [];
  let start = 0, index = 0;
  while (index < css.length) {
    const char = css[index];
    if (char === "\"" || char === "'") { index = skipString(css, index); continue; }
    if (char === "\\") { index += 2; continue; }
    if (char === ";") {
      const prelude = css.slice(start, index).trim();
      if (prelude) blocks.push({ prelude, body: null });
      start = ++index;
      continue;
    }
    if (char === "}") { start = ++index; continue; }
    if (char !== "{") { index++; continue; }
    let depth = 1, end = index + 1;
    while (end < css.length && depth > 0) {
      const inner = css[end];
      if (inner === "\"" || inner === "'") { end = skipString(css, end); continue; }
      if (inner === "\\") { end += 2; continue; }
      if (inner === "{") depth++;
      else if (inner === "}") depth--;
      end++;
    }
    blocks.push({ prelude: css.slice(start, index).trim(), body: css.slice(index + 1, Math.max(index + 1, end - 1)) });
    start = index = end;
  }
  return blocks;
}

const GROUPING = /^@(?:media|supports|container|layer)\b/i;
const splitSelectors = (prelude: string) => {
  const parts: string[] = [];
  let depth = 0, part = "";
  for (const char of prelude) {
    if (char === "(") depth++;
    else if (char === ")") depth--;
    if (char === "," && depth === 0) { parts.push(part.trim()); part = ""; } else part += char;
  }
  return [...parts, part.trim()].filter(Boolean);
};

/**
 * The rules of the chat's stylesheets that style what Markdown draws (every selector of the rule starts with one of
 * `prefixes`), with the `@media` blocks around them. A change to the chat's Markdown look reaches the report with it.
 */
export function pickRules(sources: readonly string[], prefixes: readonly string[]) {
  const take = (css: string): string => cssBlocks(css).map(({ prelude, body }) => {
    if (body === null) return "";
    if (GROUPING.test(prelude)) {
      const inner = take(body);
      return inner ? `${prelude}{${inner}}` : "";
    }
    if (prelude.startsWith("@")) return "";
    const selectors = splitSelectors(prelude);
    const ours = selectors.length > 0 && selectors.every(selector => prefixes.some(prefix => selector === prefix
      || selector.startsWith(prefix) && /[\s.:#[>+~]/.test(selector[prefix.length]!)));
    return ours ? `${prelude}{${body}}` : "";
  }).join("");
  return sources.map(source => take(stripComments(source))).join("");
}

/** One declaration of a rule `selector` in `css` (the first rule with exactly that selector), or null. */
export function declarationOf(css: string, selector: string, property: string) {
  const body = cssBlocks(stripComments(css)).find(block => block.prelude === selector && block.body !== null)?.body;
  const match = body ? new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(body) : null;
  return match ? match[1]!.trim() : null;
}

/**
 * The app's tokens (Web/src/tokens.css) for a frame no script can mark: the light set, which the app keys on
 * `:root[data-theme="light"]`, applies by `prefers-color-scheme`, which a frame takes from its iframe element's
 * color-scheme (the tab's, from the app's theme).
 */
export function frameTokens(tokens: string) {
  return cssBlocks(stripComments(tokens)).map(({ prelude, body }) => body === null ? ""
    : /^:root\[data-theme=["']?light["']?\]$/.test(prelude.replace(/\s+/g, "")) ? `@media (prefers-color-scheme: light){:root{${body}}}`
      : `${prelude}{${body}}`).join("");
}

const DOCUMENT_ROOT = /(^|[\s>+~,(])(:root|:host-context|:host|html|body)(?![\w-])/gi;

/**
 * A card's CSS inside its shadow root, where its document is a `.card-html` box holding a `.card-body` box: `:root`,
 * `html` and `:host` select the first, `body` the second (`:host(…)` and `:host-context(…)` become invalid selectors,
 * so their rules drop). `@import` is dropped (the frame loads nothing); keyframes, font faces and other at-rules are kept
 * as written. Every `<` is written as the CSS escape `\3c `: the text goes back into a `<style>` of the frame's HTML,
 * where `</style>` (an SVG style's `&lt;` turns into one when read) would end the card's style and its shadow root.
 */
export const scopeCardCss = (css: string) => scopeBlocks(css).replace(/</g, "\\3c ");

function scopeBlocks(css: string): string {
  return cssBlocks(stripComments(css)).map(({ prelude, body }) => {
    if (body === null) return /^@import\b/i.test(prelude) ? "" : prelude + ";";
    if (GROUPING.test(prelude)) return `${prelude}{${scopeBlocks(body)}}`;
    if (prelude.startsWith("@")) return `${prelude}{${body}}`;
    const scoped = prelude.replace(DOCUMENT_ROOT, (_whole, before: string, name: string) =>
      before + (name.toLowerCase() === "body" ? ".card-body" : ".card-html"));
    return `${scoped}{${body}}`;
  }).join("\n");
}
