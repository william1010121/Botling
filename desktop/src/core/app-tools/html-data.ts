// html_preview's and html_render's `data`: local files the page reads by name while it is shown. Nothing of them goes into the
// document (user decision 2026-12-24): the document only lists the names, and the chat page fetches a file when the page asks.
// Any local path and file type, links followed; only the app's credential and key names are refused (`protectedPath`), checked
// on the path as given and on the file it resolves to, when it is attached and at every open.
import { createHash } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { DATA_MANIFEST, HTML_DATA_FILES_LIMIT, HTML_DATA_NAME, HTML_FILE_PATH_LIMIT } from "../../contract/html-render";
import { protectedPath } from "./read";

export const HtmlDataArgs = z.array(z.strictObject({
  file: z.string().min(1).max(HTML_FILE_PATH_LIMIT),
  name: z.string().regex(HTML_DATA_NAME).optional(),
  copy: z.boolean().optional(),
})).min(1).max(HTML_DATA_FILES_LIMIT);
export type HtmlData = z.infer<typeof HtmlDataArgs>;

/** One data file of a page. `copy`: html_render keeps the file as it is then, instead of reading the original at each open. */
export const HtmlDataFile = z.object({ name: z.string(), file: z.string(), copy: z.literal(true).optional() });
export type HtmlDataFile = z.infer<typeof HtmlDataFile>;

/** The real file behind `path`, when it may be read as data now. Throws otherwise. */
export function dataPath(path: string): string {
  const refused = () => new Error("credential and key files cannot be used as data");
  if (protectedPath(path)) throw refused();
  const target = realpathSync.native(path);
  if (protectedPath(target)) throw refused();
  if (!statSync(target).isFile()) throw new Error("not a regular file");
  accessSync(target, constants.R_OK);
  return target;
}

/** A filesystem error carries the path; only its code goes on. */
export function dataError(index: number, name: string, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException).code;
  return new Error(`data[${index}] (${name}): ${code ? `cannot read the file (${code})` : (error as Error).message}.`);
}

/** The files as the page names them, each checked. */
export function dataFiles(data: HtmlData): HtmlDataFile[] {
  const names = new Set<string>();
  return data.map(({ file, name: given, copy }, index) => {
    const name = given ?? basename(file);
    if (!HTML_DATA_NAME.test(name)) throw new Error(`data[${index}]: the file name cannot be used in the page; give it a name.`);
    if (names.has(name)) throw new Error(`data[${index}]: two data files are named "${name}"; give one another name.`);
    names.add(name);
    if (!isAbsolute(file)) throw new Error(`data[${index}] (${name}): file must be an absolute path.`);
    try { dataPath(file); }
    catch (error) { throw dataError(index, name, error); }
    return { name, file, ...(copy ? { copy } : {}) };
  });
}

/**
 * The document's list of data files: their names, and a digest of which files they are, so that one template given other data
 * is another document. No path goes into the page.
 */
export function dataManifest(files: readonly HtmlDataFile[]): string {
  const key = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 16);
  return `${DATA_MANIFEST}${JSON.stringify({ names: files.map(each => each.name), key }).replace(/</g, "\\u003c")}</script>\n`;
}

/**
 * The page's side, run ahead of its own scripts: `await botling.text(name)`, `json(name)` and `blob(name)`. Each file is asked
 * of the card once, when first read, until the card says the data changed (a card the ticket pane pins): the next read then
 * asks again, and what the page gave `botling.onchange(fn)` is called. A page with no data gets no file reader.
 */
export const DATA_BOOTSTRAP = `
{
  const manifest = document.querySelector('script[data-botling-files]');
  const files = Object.freeze(JSON.parse(manifest.textContent).names);
  manifest.remove();
  const waiting = new Map();
  const blobs = new Map();
  const changed = [];
  let next = 0;
  addEventListener('message', event => {
    if (event.source !== parent) return;
    if (event.data?.type === 'botling-data-changed') {
      blobs.clear();
      for (const call of changed) call();
      return;
    }
    if (event.data?.type !== 'botling-data') return;
    const request = waiting.get(event.data.id);
    if (!request) return;
    waiting.delete(event.data.id);
    if (event.data.blob instanceof Blob) request.resolve(event.data.blob);
    else request.reject(new Error(event.data.error || 'The data file cannot be read.'));
  });
  const blob = async name => {
    if (!files.includes(name)) throw new Error('No data file named ' + name + '. This page has: ' + files.join(', '));
    let kept = blobs.get(name);
    if (!kept) {
      kept = new Promise((resolve, reject) => {
        const id = ++next;
        waiting.set(id, { resolve, reject });
        parent.postMessage({ type: 'botling-data-request', id, name }, '*');
      });
      blobs.set(name, kept);
    }
    return kept;
  };
  const text = async name => {
    const bytes = new Uint8Array(await (await blob(name)).arrayBuffer());
    const binary = () => new Error(name + ' is not UTF-8 text; read it with botling.blob(name).');
    if (bytes.includes(0)) throw binary();
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw binary(); }
  };
  const json = async name => JSON.parse(await text(name));
  // Reads still out, for html_preview to wait for; one counts until what the page does with it next has run.
  const reading = new Set();
  const tracked = read => name => {
    const one = read(name);
    reading.add(one);
    return one.finally(() => setTimeout(() => reading.delete(one)));
  };
  Object.defineProperty(window, 'botlingReading', { value: () => reading.size });
  const onchange = call => { if (typeof call === 'function') changed.push(call); };
  Object.defineProperty(window, 'botling', { configurable: true,
    value: Object.freeze({ ...window.botling, files, text: tracked(text), json: tracked(json), blob: tracked(blob), onchange }) });
}
`;
