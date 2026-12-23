// Remote v1 (docs/remote-v1.md): the local files a bot's line links, as both sides read them. The page names a file by
// the hash of its link; the host finds that link in the line again and takes the path from there, never from the device.
// No imports: the page bundles this.

/** The longest link destination or title read. */
export const URL_MAX = 2048;
const SPACE = /\s/;

/** `(url)` or `(<url with spaces> "title")` at `at`: the address and where it ends. */
export function destination(text: string, at: number): { url: string; end: number } | null {
  if (text[at] !== "(") return null;
  let i = at + 1;
  // A tab or a carriage return too: the page reads them as spaces and line ends before it parses (markdown.ts).
  const space = () => { while (i < at + URL_MAX && (text[i] === " " || text[i] === "\n" || text[i] === "\t" || text[i] === "\r")) i++; };
  space();
  let url = "";
  if (text[i] === "<") {
    const from = ++i;
    while (i < from + URL_MAX && i < text.length && text[i] !== ">" && text[i] !== "\n") i++;
    if (text[i] !== ">") return null;
    url = text.slice(from, i++);
  } else {
    const from = i;
    for (let depth = 0; i < text.length && i < from + URL_MAX && !SPACE.test(text[i]!); i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")" && depth-- === 0) break;
    }
    url = text.slice(from, i);
  }
  space();
  const quote = text[i];
  if (quote === '"' || quote === "'") {
    const from = ++i;
    while (i < from + URL_MAX && i < text.length && text[i] !== quote) i++;
    if (text[i] !== quote) return null;
    i++;
    space();
  }
  return text[i] === ")" ? { url, end: i + 1 } : null;
}

/** A link to a file on the host: a `file://` URL, or an absolute path. */
export const isFileLink = (url: string): boolean => /^file:/i.test(url) || (url.startsWith("/") && !url.startsWith("//"));

export type FileKind = "pdf" | "image" | "video" | "file";
const KINDS: Record<string, FileKind> = {
  pdf: "pdf", png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image",
  mp4: "video", m4v: "video", mov: "video", webm: "video", svg: "file", heic: "file",
};

/** The kind a file's name says (`file`: download only, never shown); null: not one a device may read. */
export function fileKind(name: string): FileKind | null {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return name.includes(".") && Object.hasOwn(KINDS, ext) ? KINDS[ext]! : null;
}

/** A table writes a bar in a cell as `\|`: the file's name has the bar alone. */
const bars = (url: string) => url.replace(/\\\|/g, "|");

/**
 * A link's name in a line (16 hex digits; two FNV-1a passes): tells a line's links apart, nothing more. The same for the
 * link as the host reads it and as the page draws it (a table's `\|` as `|`, a tab as four spaces).
 */
export function linkHash(link: string): string {
  const url = bars(link).replace(/\t/g, "    ");
  let a = 0x811c9dc5, b = 0x050c5d1f;
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x01000193) ^ (b >>> 15);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

/** A line's words without its code (fenced blocks and `spans`): a link written there is not a link. */
function withoutCode(text: string): string {
  const out: string[] = [];
  let fence = "";
  for (const row of text.split(/\r\n?|\n|\u2028|\u2029/)) {
    const mark = /^[ \t>]*(`{3,}|~{3,})(.*)$/.exec(row);
    if (fence) { if (mark && mark[1]!.startsWith(fence) && !mark[2]!.trim()) fence = ""; continue; }
    if (mark && !(mark[1]![0] === "`" && mark[2]!.includes("`"))) { fence = mark[1]!; continue; }
    out.push(row);
  }
  const rest = out.join("\n");
  // Backtick runs pair with the next run of the same length; an unpaired one is just words.
  const runs = [...rest.matchAll(/`+/g)];
  const next = new Array<number>(runs.length).fill(-1);
  const last = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    next[i] = last.get(runs[i]![0].length) ?? -1;
    last.set(runs[i]![0].length, i);
  }
  let kept = "", from = 0;
  for (let i = 0; i < runs.length; i++) {
    const end = next[i]!;
    if (end < 0) continue;
    kept += `${rest.slice(from, runs[i]!.index)} `;
    from = runs[end]!.index + runs[end]![0].length;
    i = end;
  }
  return kept + rest.slice(from);
}

/** The file links and pictures of a line, as written, in order. */
export function fileLinks(text: string): string[] {
  const words = withoutCode(text);
  const out: string[] = [];
  for (let at = words.indexOf("]("); at >= 0; at = words.indexOf("](", at + 1)) {
    const to = destination(words, at + 1);
    if (to && isFileLink(to.url)) out.push(bars(to.url));
  }
  return out;
}
