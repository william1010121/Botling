import MarkdownIt from "markdown-it";

// The marker is saved in the reply itself. Its range is derived from Markdown on every view,
// so archived and streamed replies share placement without rewriting component offsets.
const markerLine = /^<render[ \t]+id[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)')[ \t]*\/>[ \t]*$/;
const parser = new MarkdownIt();
parser.block.ruler.before("paragraph", "html_render_marker", (state, line, _endLine, silent) => {
  if (state.sCount[line] - state.blkIndent >= 4) return false;
  const start = state.bMarks[line] + state.tShift[line];
  const match = markerLine.exec(state.src.slice(start, state.eMarks[line]));
  if (!match) return false;
  if (silent) return true;
  if (state.parentType === "blockquote") return false;
  const token = state.push("html_render_marker", "", 0);
  token.map = [line, line + 1];
  token.content = match[1] ?? match[2];
  state.line = line + 1;
  return true;
}, { alt: ["paragraph", "reference", "blockquote", "list"] });

export function htmlRenderMarkers(text: string): { at: number; end: number; id: string }[] {
  if (!text.includes("<render")) return [];
  const offsets = [0];
  for (const newline of text.matchAll(/\r\n|[\n\r]/g)) offsets.push(newline.index + newline[0].length);
  return parser.parse(text, {}).flatMap(token => {
    if (token.type !== "html_render_marker" || !token.map) return [];
    const [start, end] = token.map;
    return [{ at: offsets[start], end: offsets[end] ?? text.length, id: token.content }];
  });
}
