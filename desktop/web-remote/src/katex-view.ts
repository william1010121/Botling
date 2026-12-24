// The phone page's formula typesetter (math.ts), built as katex.js and loaded when the first formula appears. KaTeX sets
// its sizes through the DOM, which the page's `style-src 'self'` allows; its HTML-string output would be refused.
import katex from "katex";

/** The formula as KaTeX's nodes in place of what `el` holds. Throws on TeX it cannot read, leaving `el` as it was. */
export function draw(el: HTMLElement, tex: string, display: boolean): void {
  // A box of its own: KaTeX empties the box it is given before it reads the TeX.
  const box = el.ownerDocument.createElement("span");
  katex.render(tex, box, { displayMode: display, output: "htmlAndMathml", throwOnError: true, strict: "ignore", trust: false, maxExpand: 1000, maxSize: 50 });
  // A few drawings (\vec, \oiint) say their width in a `style` attribute, which the page's policy refuses: set again
  // from what it says. Only those: braces, arrows and roots are 400em wide and cut to their box by katex.css.
  for (const drawing of box.querySelectorAll<SVGElement>("svg[style]")) drawing.style.width = /(?:^|;)\s*width:\s*([^;]+)/.exec(drawing.getAttribute("style")!)?.[1] ?? "";
  el.replaceChildren(...box.childNodes);
}
