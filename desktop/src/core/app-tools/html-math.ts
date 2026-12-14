// TeX in html_render cards, with the chat's delimiters (src/main/markdown-math.ts): `$…$` and `\(…\)` inline,
// `$$…$$` and `\[…\]` display, `\$` a plain dollar. Single dollars follow Pandoc's rule, made stricter in
// closingDollar, so prices are left alone.
// Only text nodes are read, never attributes, code, scripts, styles, SVG or existing MathML. KaTeX writes MathML
// alone: Chromium draws it natively, so the offline card needs no KaTeX stylesheet or fonts within its 128 KiB.
import katex from "katex";
import { defaultTreeAdapter, parseFragment } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";

type Node = DefaultTreeAdapterTypes.ChildNode;
type Parent = DefaultTreeAdapterTypes.ParentNode;
type Piece = string | { tex: string; display: boolean };

const verbatim = new Set(["script", "style", "code", "pre", "kbd", "samp", "textarea", "title", "svg", "math", "template", "noscript", "xmp"]);

/**
 * The index of the `$` that closes an inline formula opened at `open`, or -1. The chat's rule, made stricter so a
 * price before a formula stays text ("$5 到 $10。$x$"): a formula holds no unescaped `$`, so the first one decides,
 * and the closing `$` is not followed by an ASCII letter or digit (Pandoc already refuses a digit).
 */
function closingDollar(src: string, open: number): number {
  const first = src[open + 1];
  if (first === undefined || /\s/.test(first)) return -1;
  for (let at = src.indexOf("$", open + 2); at !== -1; at = src.indexOf("$", at + 1)) {
    const before = src[at - 1], after = src[at + 1] ?? "";
    if (before === "\\") continue;
    return !/\s/.test(before) && !/[0-9A-Za-z]/.test(after) ? at : -1;
  }
  return -1;
}

function split(src: string): Piece[] | null {
  const out: Piece[] = [];
  let text = "", found = false;
  const take = (tex: string, display: boolean) => {
    if (text) out.push(text);
    text = "";
    found = true;
    out.push({ tex, display });
  };
  for (let i = 0; i < src.length;) {
    const c = src[i], n = src[i + 1];
    if (c === "\\" && n === "$") { text += "$"; found = true; i += 2; continue; }
    if (c === "\\" && (n === "(" || n === "[")) {
      const close = src.indexOf(n === "[" ? "\\]" : "\\)", i + 2);
      if (close !== -1 && src.slice(i + 2, close).trim()) { take(src.slice(i + 2, close), n === "["); i = close + 2; continue; }
    } else if (c === "$" && n === "$") {
      const close = src.indexOf("$$", i + 2);
      if (close !== -1 && src.slice(i + 2, close).trim()) { take(src.slice(i + 2, close), true); i = close + 2; continue; }
    } else if (c === "$") {
      const close = closingDollar(src, i);
      if (close !== -1) { take(src.slice(i + 1, close), false); i = close + 1; continue; }
    }
    text += c;
    i++;
  }
  if (text) out.push(text);
  return found ? out : null;
}

const mathml = (tex: string, display: boolean) => katex.renderToString(tex, {
  displayMode: display, output: "mathml", throwOnError: false, strict: "ignore", trust: false,
});

// Chromium's MathML Core ignores every mathvariant but "normal", so \mathcal{F} would draw as F and \mathbb{R} as R.
// KaTeX's letters take the Unicode math alphanumerics instead: [A, a, 0, Greek] starts, by variant.
const styled: Record<string, readonly (number | undefined)[]> = {
  "bold": [0x1D400, 0x1D41A, 0x1D7CE, 0x1D6A8], "italic": [0x1D434, 0x1D44E, undefined, 0x1D6E2],
  "bold-italic": [0x1D468, 0x1D482, undefined, 0x1D71C], "script": [0x1D49C, 0x1D4B6], "bold-script": [0x1D4D0, 0x1D4EA],
  "fraktur": [0x1D504, 0x1D51E], "bold-fraktur": [0x1D56C, 0x1D586], "double-struck": [0x1D538, 0x1D552, 0x1D7D8],
  "sans-serif": [0x1D5A0, 0x1D5BA, 0x1D7E2], "bold-sans-serif": [0x1D5D4, 0x1D5EE, 0x1D7EC, 0x1D756],
  "sans-serif-italic": [0x1D608, 0x1D622], "sans-serif-bold-italic": [0x1D63C, 0x1D656, undefined, 0x1D790],
  "monospace": [0x1D670, 0x1D68A, 0x1D7F6],
};
// Letters Unicode had already encoded in Letterlike Symbols leave reserved holes in the block above.
const holes = new Map([..."ℎℬℰℱℋℐℒℳℛℯℊℴℭℌℑℜℨℂℍℕℙℚℝℤ"].map((char, i) => [
  ["italic h", "script B", "script E", "script F", "script H", "script I", "script L", "script M", "script R", "script e",
    "script g", "script o", "fraktur C", "fraktur H", "fraktur I", "fraktur R", "fraktur Z", "double-struck C",
    "double-struck H", "double-struck N", "double-struck P", "double-struck Q", "double-struck R", "double-struck Z"][i], char]));

function letter(char: string, variant: string): string {
  const starts = styled[variant], code = char.codePointAt(0)!;
  const at = (start: number | undefined, index: number) => start === undefined ? char : String.fromCodePoint(start + index);
  if (!starts) return char;
  if (/[A-Za-z]/.test(char)) return holes.get(`${variant} ${char}`) ?? at(starts[char < "a" ? 0 : 1], code - (char < "a" ? 65 : 97));
  if (/[0-9]/.test(char)) return at(starts[2], code - 48);
  // Greek capitals U+0391–U+03A9 (U+03A2's slot holds ϴ) and small letters U+03B1–U+03C9.
  if (code >= 0x391 && code <= 0x3A9 && code !== 0x3A2) return at(starts[3], code - 0x391);
  if (code >= 0x3B1 && code <= 0x3C9) return at(starts[3], 26 + code - 0x3B1);
  return char;
}

function variants(node: DefaultTreeAdapterTypes.ChildNode): void {
  if (!defaultTreeAdapter.isElementNode(node)) return;
  const attr = node.attrs.find(({ name }) => name === "mathvariant");
  if (attr && Object.hasOwn(styled, attr.value)) {
    for (const child of node.childNodes) {
      if (defaultTreeAdapter.isTextNode(child)) child.value = [...child.value].map(char => letter(char, attr.value)).join("");
    }
    node.attrs = node.attrs.filter(other => other !== attr);
  }
  node.childNodes.forEach(variants);
}

function formula(tex: string, display: boolean): Node[] {
  const nodes = parseFragment(mathml(tex, display)).childNodes;
  nodes.forEach(variants);
  return nodes;
}

/** Typeset the formulas in the text of an already sanitized document, in place. */
export function typesetMath(parent: Parent): void {
  for (const node of [...parent.childNodes] as Node[]) {
    if (defaultTreeAdapter.isTextNode(node)) {
      const pieces = split(node.value);
      if (!pieces) continue;
      for (const piece of pieces) {
        const nodes = typeof piece === "string" ? [defaultTreeAdapter.createTextNode(piece)]
          : formula(piece.tex, piece.display);
        for (const child of [...nodes]) defaultTreeAdapter.insertBefore(parent, child, node);
      }
      defaultTreeAdapter.detachNode(node);
    } else if (defaultTreeAdapter.isElementNode(node) && !verbatim.has(node.tagName.toLowerCase())) {
      typesetMath(node);
    }
  }
}
