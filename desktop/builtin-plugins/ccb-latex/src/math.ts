import katex from "katex";
import type MarkdownIt from "markdown-it";
import type StateBlock from "markdown-it/lib/rules_block/state_block.mjs";
import type StateInline from "markdown-it/lib/rules_inline/state_inline.mjs";
import { escapeHTML } from "../../../../Web/src/util";
import { closingDollar, formulas } from "./delimiters";

export { closingDollar };

/** LaTeX in messages (the delimiters are delimiters.ts). `\$` is a plain dollar sign. Code is never touched. */
export function renderMath(tex: string, display: boolean): string {
  const html = katex.renderToString(tex, {
    displayMode: display,
    throwOnError: false,
    output: "htmlAndMathml",
    strict: "ignore",
    trust: false,
  });
  return display ? `<div class="math-display">${html}</div>` : `<span class="math-inline">${html}</span>`;
}

function inlineMath(state: StateInline, silent: boolean): boolean {
  const found = formulas(state.src)(state.pos);
  if (!found) return false;
  if (!silent) {
    const token = state.push(found.display ? "math_display" : "math_inline", "", 0);
    token.content = found.tex;
  }
  state.pos = found.end;
  return true;
}

/** A `$$` or `\[` that starts a line, to its closing pair (same line or later). */
function blockMath(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const lineStart = state.bMarks[startLine] + state.tShift[startLine];
  const lineEnd = state.eMarks[startLine];
  const first = state.src.slice(lineStart, lineEnd);
  const opener = first.startsWith("$$") ? "$$" : first.startsWith("\\[") ? "\\[" : null;
  if (!opener) return false;
  const closer = opener === "$$" ? "$$" : "\\]";

  let content = "";
  let line = startLine;
  const rest = first.slice(2);
  const sameLine = rest.indexOf(closer);
  if (sameLine !== -1) {
    if (rest.slice(sameLine + 2).trim() !== "") return false; // text after it: leave to inline
    content = rest.slice(0, sameLine);
  } else {
    const parts = [rest];
    let found = false;
    for (line = startLine + 1; line < endLine; line++) {
      const text = state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
      const at = text.indexOf(closer);
      if (at !== -1) {
        parts.push(text.slice(0, at));
        found = true;
        break;
      }
      parts.push(text);
    }
    if (!found) return false;
    content = parts.join("\n");
  }
  if (silent) return true;
  const token = state.push("math_display", "", 0);
  token.block = true;
  token.content = content;
  token.map = [startLine, line + 1];
  state.line = line + 1;
  return true;
}

export function mathPlugin(md: MarkdownIt): void {
  // Before `escape`, which would otherwise turn `\(` into `(`.
  md.inline.ruler.before("escape", "math_inline", inlineMath);
  md.block.ruler.before("fence", "math_block", blockMath, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.renderer.rules.math_inline = (tokens, index) => renderMath(tokens[index].content, false);
  md.renderer.rules.math_display = (tokens, index) => renderMath(tokens[index].content, true);
}

/**
 * Your own messages are plain text, not markdown, but their formulas are still typeset.
 * Everything else is escaped and line breaks are kept.
 */
export function renderPlainWithMath(text: string): string {
  let html = "";
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === "\\" && text[i + 1] === "$") {
      html += "$";
      i += 2;
      continue;
    }
    if (char === "\\" && (text[i + 1] === "(" || text[i + 1] === "[")) {
      const display = text[i + 1] === "[";
      const close = text.indexOf(display ? "\\]" : "\\)", i + 2);
      if (close !== -1 && text.slice(i + 2, close).trim() !== "") {
        html += renderMath(text.slice(i + 2, close), display);
        i = close + 2;
        continue;
      }
    }
    if (char === "$" && text[i + 1] === "$") {
      const close = text.indexOf("$$", i + 2);
      if (close !== -1 && text.slice(i + 2, close).trim() !== "") {
        html += renderMath(text.slice(i + 2, close), true);
        i = close + 2;
        continue;
      }
    }
    if (char === "$") {
      const close = closingDollar(text, i);
      if (close !== -1) {
        html += renderMath(text.slice(i + 1, close), false);
        i = close + 1;
        continue;
      }
    }
    html += escapeHTML(char);
    i += 1;
  }
  return html.replace(/\n/g, "<br>");
}
