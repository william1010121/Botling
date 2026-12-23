// html_preview's and html_render's `data`: local text files put into the document as inert data, so the model never prints
// them. User decision 2026-12-24: any local path and file type, links followed; only the app's credential and key names are
// refused (`protectedPath`), checked on the path as given and on the file it resolves to.
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { CHAT_HTML_DOCUMENT_LIMIT, HTML_DATA_FILES_LIMIT, HTML_DATA_NAME, HTML_FILE_PATH_LIMIT } from "../../contract/html-render";
import { protectedPath } from "./read";

export const HtmlDataArgs = z.array(z.strictObject({
  file: z.string().min(1).max(HTML_FILE_PATH_LIMIT),
  name: z.string().regex(HTML_DATA_NAME).optional(),
})).min(1).max(HTML_DATA_FILES_LIMIT);
export type HtmlData = z.infer<typeof HtmlDataArgs>;

/** One thing a finished document is made of, for the "too large" message. */
export interface HtmlPart { label: string; bytes: number }
const kib = (bytes: number) => `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
export const tooLargeMessage = (parts: readonly HtmlPart[]) =>
  `The finished HTML document may be at most ${CHAT_HTML_DOCUMENT_LIMIT / 1024 / 1024} MiB, data included. Too large. Parts: `
  + `${parts.map(part => `${part.label} ${kib(part.bytes)}`).join(", ")}. Sample or aggregate the data (or drop assets) and try again; nothing was cut.`;

/** A file that is larger than a whole document may be: its size, without reading it. */
class Oversize extends Error { constructor(readonly bytes: number) { super("oversize"); } }

function readText(path: string): string {
  if (protectedPath(path)) throw new Error("credential and key files cannot be used as data");
  const target = realpathSync.native(path);
  if (protectedPath(target)) throw new Error("credential and key files cannot be used as data");
  // O_NONBLOCK: a FIFO is refused below instead of blocking the app.
  const fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > CHAT_HTML_DOCUMENT_LIMIT) throw new Oversize(stat.size);
    // One byte over shows a file that grew past the limit while it was read.
    const buffer = Buffer.alloc(CHAT_HTML_DOCUMENT_LIMIT + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = readSync(fd, buffer, count, buffer.length - count, null);
      if (!read) break;
      count += read;
    }
    if (count > CHAT_HTML_DOCUMENT_LIMIT) throw new Oversize(count);
    const bytes = buffer.subarray(0, count);
    if (bytes.includes(0)) throw new Error("not a text file");
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes); }
    catch { throw new Error("not UTF-8 text"); }
  } finally { closeSync(fd); }
}

/**
 * Each data file as an inert block: its text as one JSON string in a script the browser does not run. `<` is spelled
 * `\u003c`, so no byte of the file can close the block or open a comment in it.
 */
export function dataBlocks(data: HtmlData): { markup: string; parts: HtmlPart[] } {
  const parts: HtmlPart[] = [];
  const names = new Set<string>();
  let markup = "";
  let oversize = false;
  for (const [index, { file, name: given }] of data.entries()) {
    const name = given ?? basename(file);
    if (!HTML_DATA_NAME.test(name)) throw new Error(`data[${index}]: the file name cannot be used in the page; give it a name.`);
    if (names.has(name)) throw new Error(`data[${index}]: two data files are named "${name}"; give one another name.`);
    names.add(name);
    if (!isAbsolute(file)) throw new Error(`data[${index}] (${name}): file must be an absolute path.`);
    let text: string;
    try { text = readText(file); }
    catch (error) {
      if (error instanceof Oversize) { parts.push({ label: `data ${name}`, bytes: error.bytes }); oversize = true; continue; }
      // A filesystem error carries the path; only its code goes on.
      const code = (error as NodeJS.ErrnoException).code;
      throw new Error(`data[${index}] (${name}): ${code ? `cannot read the file (${code})` : (error as Error).message}.`);
    }
    const json = JSON.stringify(text).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    const block = `<script type="application/json" data-botling-data="${name}">${json}</script>\n`;
    parts.push({ label: `data ${name}`, bytes: Buffer.byteLength(block) });
    markup += block;
    // Many files each near the limit are not all held before the total is refused.
    if (markup.length > CHAT_HTML_DOCUMENT_LIMIT) oversize = true;
    if (oversize) markup = "";
  }
  if (oversize) throw new Error(tooLargeMessage(parts));
  return { markup, parts };
}

/**
 * The page's side, run ahead of its own scripts: `botling.text(name)` and `botling.json(name)` over the blocks above. The
 * blocks leave the document once read. A page with no data gets no `botling` at all.
 */
export const DATA_BOOTSTRAP = `
{
  const blocks = new Map();
  for (const node of document.querySelectorAll('script[data-botling-data]')) {
    blocks.set(node.getAttribute('data-botling-data'), node.textContent);
    node.remove();
  }
  if (blocks.size) {
    const files = Object.freeze([...blocks.keys()]);
    const text = name => {
      if (!blocks.has(name)) throw new Error('No data file named ' + name + '. This page has: ' + files.join(', '));
      return JSON.parse(blocks.get(name));
    };
    Object.defineProperty(window, 'botling', { configurable: true, value: Object.freeze({ files, text, json: name => JSON.parse(text(name)) }) });
  }
}
`;
