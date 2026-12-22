// What the user typed, on the Remote v1 page: kept as written but for `code` and **bold** (a bot's reply is Markdown,
// markdown.ts). Built from text nodes and elements; the text is never parsed as HTML.

/** A code span (`…`, on one line) or bold (**…**, starting and ending with a non-space, on one line). */
const INLINE = /`([^`\n]+)`|\*\*(\S|\S[^\n]*?\S)\*\*/g;

/** Code spans first: `**x**` inside backticks stays literal. Lines keep their breaks through the CSS's pre-wrap. */
export function typed(text: string): Node[] {
  const out: Node[] = [];
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > at) out.push(document.createTextNode(text.slice(at, index)));
    const el = document.createElement(match[1] !== undefined ? "code" : "strong");
    el.textContent = match[1] ?? match[2] ?? "";
    out.push(el);
    at = index + match[0].length;
  }
  if (at < text.length) out.push(document.createTextNode(text.slice(at)));
  return out;
}
