// Snapshot the local inputs before Chromium sees the document. Never give the frame a file URL or a filesystem bridge.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { defaultTreeAdapter, type DefaultTreeAdapterTypes } from "parse5";
import { CHAT_HTML_DOCUMENT_LIMIT, HTML_INPUT_LIMIT } from "../../contract/html-render";
import { PREVIEW_TYPES } from "../../contract/preview-policy";
import { protectedPath } from "./read";

type Element = DefaultTreeAdapterTypes.Element;
/**
 * Where a local HTML file may come from: the working folder (the worktree, else the project), and inside the project its
 * `artifacts` folder and any of `shared` (folders under the project's hidden .bot that this caller may read too: a worker's
 * research-ticket cards, `.bot/tickets`), though those sit in hidden or other folders.
 */
export type HtmlWorkspace = { project: string; artifacts: string; worktree?: string; shared?: readonly string[] };
class FileError extends Error {}
const unavailable = () => new FileError("Local HTML file or asset unavailable. Use regular files inside this bot's workspace without links.");
const tooLarge = () => new FileError("HTML source exceeds 48 KiB or its offline snapshot exceeds 128 KiB.");
const below = (root: string, path: string) => {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
};

// Take authority from the caller, never from the sidecar storage directory or a supplied file's parent.
function locate(file: string, workspace: HtmlWorkspace) {
  if (!isAbsolute(file) || file.split(sep).includes("..") || !/\.(?:html?|svg)$/i.test(file)) {
    throw new FileError("file must be an absolute .html, .htm or .svg path without '..'.");
  }
  const { project, artifacts, worktree, shared = [] } = workspace;
  const working = worktree ?? project;
  for (const folder of new Set([working, project])) {
    if (!folder || !isAbsolute(folder)) continue;
    const canonical = realpathSync.native(folder);
    const root = below(folder, file) ? folder : canonical;
    if (!below(root, file) || !lstatSync(folder).isDirectory()) continue;
    const rel = relative(root, file);
    // The project's own folder this file is in, if any: the rest of the path is checked from there.
    const base = folder === project ? [artifacts, ...shared].find(dir => below(project, dir) && below(dir, join(project, rel))) : undefined;
    if (folder !== working && !base) continue;
    const local = base ? relative(base, join(project, rel)) : rel;
    if (protectedPath(local)) continue;
    if (local.split(sep).some(part => part.startsWith("."))) continue;
    return join(canonical, rel);
  }
  throw unavailable();
}

// Compare the whole canonical name before and after open, including every parent. The extra byte detects growth.
function read(path: string, limit: number) {
  if (realpathSync.native(path) !== path) throw unavailable();
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) throw unavailable();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const verify = () => {
      const opened = fstatSync(fd, { bigint: true });
      const current = lstatSync(path, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino ||
          current.dev !== opened.dev || current.ino !== opened.ino || realpathSync.native(path) !== path) throw unavailable();
      if (opened.size > limit) throw tooLarge();
      return Number(opened.size);
    };
    const size = verify();
    const buffer = Buffer.alloc(size + 1);
    let count = 0;
    while (count < buffer.length) {
      const n = readSync(fd, buffer, count, buffer.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count !== size || verify() !== size) throw unavailable();
    return buffer.subarray(0, count);
  } finally { closeSync(fd); }
}

function utf8(bytes: Buffer) {
  if (bytes.includes(0)) throw unavailable();
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function localPath(base: string, from: string, ref: string) {
  const name = ref.trim().split(/[?#]/, 1)[0];
  if (!name || /^(?:[a-z][\w+.-]*:|[/\\])/i.test(name)) return null;
  const decoded = decodeURIComponent(name);
  const path = resolve(dirname(from), decoded);
  if (isAbsolute(decoded) || decoded.includes("\\") || !below(base, path) || protectedPath(relative(base, path)) ||
      relative(base, path).split(sep).some(part => part.startsWith("."))) throw unavailable();
  return path;
}

// Filesystem errors may include attacker-controlled path text. Return only our own messages.
function checked<T>(action: () => T): T {
  try { return action(); }
  catch (error) { throw error instanceof FileError ? error : unavailable(); }
}

/** The host supplies the same packaged or development root as /chart. Never resolve this alias beside the author's HTML. */
export function chartKit(root?: string): string | null {
  if (!root || !isAbsolute(root)) return null;
  try {
    const anchor = realpathSync.native(dirname(dirname(root)));
    const path = join(anchor, "common-skills", "bundled", "chart", "assets", "kit.css");
    const css = utf8(read(path, CHAT_HTML_DOCUMENT_LIMIT));
    return css.trim() ? css : null;
  } catch { return null; } // The caller drops the link and reports the unavailable kit.
}

export function inlineStyle(node: Element, css: string) {
  node.nodeName = node.tagName = "style";
  defaultTreeAdapter.insertText(node, css.replace(/<\/style/gi, "<\\/style"));
}

export function htmlFile(file: string, workspace?: HtmlWorkspace) {
  if (!workspace) throw unavailable();
  const path = checked(() => locate(file, workspace));
  const base = dirname(path);
  const html = checked(() => utf8(read(path, HTML_INPUT_LIMIT)));
  // Bound synchronous I/O and repeated references before serialization (including recursive CSS imports).
  let remaining = CHAT_HTML_DOCUMENT_LIMIT;
  let references = 0;
  const asset = (target: string) => {
    if (++references > 256) throw new FileError("Too many local HTML assets (maximum 256 references).");
    const bytes = read(target, remaining);
    remaining -= bytes.length;
    return bytes;
  };
  function image(from: string, ref: string) {
    const target = localPath(base, from, ref);
    if (!target) return ref;
    const ext = extname(target).slice(1).toLowerCase();
    if (!Object.hasOwn(PREVIEW_TYPES, ext) || !PREVIEW_TYPES[ext].startsWith("image/")) throw unavailable();
    const hash = ref.indexOf("#");
    return `data:${PREVIEW_TYPES[ext]};base64,${asset(target).toString("base64")}` + (hash < 0 ? "" : encodeURI(ref.slice(hash)));
  }
  function stylesheet(target: string, depth = 0): string {
    if (!/\.css$/i.test(target) || depth > 8) throw unavailable();
    return css(utf8(asset(target)), target, depth);
  }
  function css(text: string, from = path, depth = 0): string {
    // Ignore comments and quoted strings. Resolve each URL against the stylesheet that contains it.
    // Consume unfinished strings through EOF, even a dangling escape. Otherwise every escaped
    // quote in malformed CSS restarts the scan of the remaining suffix on the core thread.
    const refs = /\/\*.*?(?:\*\/|$)|"(?:\\.|[^"\\])*(?:"|\\?$)|'(?:\\.|[^'\\])*(?:'|\\?$)|@import\s+([^\s;{}][^;{}]*)(?:;|(?=[{}]|$))|url\(\s*(?:"([^"]*)"|'([^']*)'|([^'"()\s]+))\s*\)/gis;
    return text.replace(refs, (match, imported, double, single, bare) => {
      if (imported) {
        const parts = /^(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^'")\s]+))\)?(.*)$/is.exec(imported);
        if (!parts || !match.endsWith(";")) return match;
        const media = parts[4].trim();
        const target = localPath(base, from, parts[1] ?? parts[2] ?? parts[3]);
        if (!target) return match;
        const nested = stylesheet(target, depth + 1);
        return media ? `@media ${media}{${nested}}` : nested;
      }
      const ref = double ?? single ?? bare;
      if (!ref) return match;
      const data = image(from, ref);
      return data === ref ? match : `url("${data}")`;
    });
  }
  const deferred: Element[] = [];
  function inline(node: Element) {
    const attr = (name: string) => node.attrs.find(a => a.name === name);
    const tag = node.tagName;
    const style = attr("style");
    if (style) style.value = css(style.value);
    if (tag === "style") {
      for (const child of node.childNodes) if (defaultTreeAdapter.isTextNode(child)) child.value = css(child.value).replace(/<\/style/gi, "<\\/style");
    }
    if (tag === "img" || tag === "image" || tag === "input" && attr("type")?.value.toLowerCase() === "image") {
      const src = attr(tag === "image" ? "href" : "src");
      if (src) src.value = image(path, src.value);
    }
    if (tag === "img" || tag === "source") {
      const set = attr("srcset");
      if (set && !/data:/i.test(set.value)) set.value = set.value.replace(/(^|,)\s*([^,\s]+)/g, (_, prefix, url) => prefix + image(path, url));
    }
    const link = tag === "link" && attr("rel")?.value.toLowerCase().split(/\s+/).includes("stylesheet");
    if (!link && tag !== "script") return;
    const source = attr(link ? "href" : "src");
    const target = source && localPath(base, path, source.value);
    if (!target) return;
    node.childNodes = [];
    node.attrs = node.attrs.filter(a => a !== source);
    if (link) {
      inlineStyle(node, stylesheet(target));
    } else {
      if (!/\.m?js$/i.test(target)) throw unavailable();
      defaultTreeAdapter.insertText(node, utf8(asset(target)).replace(/<\/script/gi, "<\\/script"));
      if (attr("defer") && attr("type")?.value !== "module") {
        let root = node.parentNode;
        while (root && "parentNode" in root) root = root.parentNode;
        if (root?.nodeName === "#document") deferred.push(node);
      }
    }
  }
  return { html, inline: (node: Element) => checked(() => inline(node)), deferred };
}
