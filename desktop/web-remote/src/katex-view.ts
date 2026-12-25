// The phone page's formula typesetter (math.ts), built as katex.js and loaded when the first formula appears. KaTeX sets
// its sizes through the DOM, which the page's `style-src 'self'` allows; its HTML-string output would be refused.
import katex from "katex";

/**
 * The most characters a formula may have, again typeset at every redraw of a reply coming in. At 5,000 the slowest
 * shapes take about 125 ms in headless Chrome on a Mac (M4); at 10,000 about 250 ms, and a phone is slower.
 */
const LONG = 5_000;
/**
 * A definition of the formula's own, wherever those letters are written. What it expands to has no bound that `LONG` or
 * `maxExpand` (which counts calls, not what they produce) gives: 2,100 characters can hold Chrome for 15 s. No telling
 * a `\\` row break apart: `\verb` can take `\` as its delimiter and leave a real `\def` behind it. So a row break with
 * one of these words right after it stays as source too.
 */
const DEFINES = /\\(?:[egx]?def|let|futurelet|(?:new|renew|provide)command)(?![a-zA-Z@])/;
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
 * deep, with definitions), leaving `el` as it was. */
export function draw(el: HTMLElement, tex: string, display: boolean): void {
  if (tex.length > LONG) throw new Error("formula too long");
  if (DEFINES.test(tex)) throw new Error("formula defines macros");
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
