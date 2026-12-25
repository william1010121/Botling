// The phone page's formula typesetter (math.ts), built as katex.js and loaded when the first formula appears. KaTeX sets
// its sizes through the DOM, which the page's `style-src 'self'` allows; its HTML-string output would be refused.
import katex from "katex";

/** Longer than this (characters) a formula keeps a phone busy for seconds, again at every redraw of a reply coming in. */
const LONG = 10_000;
/**
 * The most elements one inside another a typeset formula may have. Chrome's tab crashes laying out some 128 roots or
 * fractions inside each other (from about 760 elements deep); half of that, as other phones' limits are not measured.
 * A root is about 6 deep and a fraction 7, so what people write stays far below.
 */
const DEEP = 400;

function tooDeep(root: Element): boolean {
  const open: Array<[Element, number]> = [[root, 1]];
  for (let next = open.pop(); next; next = open.pop()) {
    if (next[1] > DEEP) return true;
    for (const child of next[0].children) open.push([child, next[1] + 1]);
  }
  return false;
}

/** The formula as KaTeX's nodes in place of what `el` holds. Throws on TeX it cannot read or will not (too long, too
 * deep), leaving `el` as it was. */
export function draw(el: HTMLElement, tex: string, display: boolean): void {
  if (tex.length > LONG) throw new Error("formula too long");
  // A box of its own: KaTeX empties the box it is given before it reads the TeX.
  const box = el.ownerDocument.createElement("span");
  katex.render(tex, box, { displayMode: display, output: "htmlAndMathml", throwOnError: true, strict: "ignore", trust: false, maxExpand: 1000, maxSize: 50 });
  // Before it is on the page: laying it out is what crashes.
  if (tooDeep(box)) throw new Error("formula too deep");
  // A few drawings (\vec, \oiint) say their width in a `style` attribute, which the page's policy refuses: set again
  // from what it says. Only those: braces, arrows and roots are 400em wide and cut to their box by katex.css.
  for (const drawing of box.querySelectorAll<SVGElement>("svg[style]")) drawing.style.width = /(?:^|;)\s*width:\s*([^;]+)/.exec(drawing.getAttribute("style")!)?.[1] ?? "";
  el.replaceChildren(...box.childNodes);
}
