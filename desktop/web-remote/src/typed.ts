// What the user typed, on the Remote v1 page: kept as written but for `code`, **bold** and formulas (a bot's reply is
// Markdown, markdown.ts). Built from text nodes and elements; the text is never parsed as HTML.

import { formulas, type Formula } from "../../builtin-plugins/ccb-latex/src/delimiters";
import { mathNode } from "./math";

/**
 * A fenced block (to its closing fence, or the end), a code span (`…`, on one line), bold (**…**, starting and ending
 * with a non-space, on one line), `\$`, or where a formula may start.
 */
const TOKEN = /^ {0,3}(```|~~~)[^]*?(?:\n {0,3}\1[`~]*[ \t]*$|(?![^]))|`([^`\n]+)`|\*\*(\S|\S[^\n]*?\S)\*\*|\\\$|\\[([]|\$\$?/gm;

/**
 * Code first: `**x**` and `$x$` inside backticks stay literal. Lines keep their breaks through the CSS's pre-wrap.
 * `math: false` for words that are not the user's (a notice, a relayed note), which the Mac leaves as written too.
 */
export function typed(text: string, math = true): Node[] {
  const out: Node[] = [];
  let words = "";
  const flush = () => {
    if (words) out.push(document.createTextNode(words));
    words = "";
  };
  const formulaAt: (start: number) => Formula | null = math ? formulas(text) : () => null;
  const token = new RegExp(TOKEN);
  let at = 0;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    const index = match.index;
    words += text.slice(at, index);
    at = token.lastIndex;
    const [whole, fence, code, bold] = match;
    if (fence !== undefined) words += whole;
    else if (code !== undefined || bold !== undefined) {
      flush();
      const el = document.createElement(code !== undefined ? "code" : "strong");
      if (code !== undefined) el.textContent = code;
      else el.append(...(math ? typed(bold!) : [document.createTextNode(bold!)]));
      out.push(el);
    } else if (whole === "\\$") words += math ? "$" : whole;
    else {
      const found = formulaAt(index);
      if (!found) words += whole;
      else {
        // A formula on its own line takes one of the line breaks around it (pre-wrap would add to its box's).
        if (found.display) words = words.replace(/\n[ \t]*$/, "");
        flush();
        out.push(mathNode(found.tex, found.display, text.slice(index, found.end)));
        at = found.display && text[found.end] === "\n" ? found.end + 1 : found.end;
        token.lastIndex = at;
      }
    }
  }
  words += text.slice(at);
  flush();
  return out;
}
