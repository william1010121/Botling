const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Swift's `String.count`: characters, not UTF-16 units. */
const characterCount = (text: string) => { let n = 0; for (const _ of segmenter.segment(text)) n++; return n; };
/** Swift's `String(text.prefix(n))`. */
function characterPrefix(text: string, n: number): string {
  if (text.length <= n) return text;
  let out = "";
  let count = 0;
  for (const { segment } of segmenter.segment(text)) {
    if (count++ >= n) break;
    out += segment;
  }
  return out;
}

const firstLine = (text: string) => text.split(/\r?\n|\r/).map((line) => line.trim()).find(Boolean) ?? "";

/** `text`'s first line cut to a chip's 14 characters (`Pins.short`). */
export function short(text: string): string {
  const line = firstLine(text);
  if (characterCount(line) <= 14) return line;
  return `${characterPrefix(line, 13).trim()}…`;
}
