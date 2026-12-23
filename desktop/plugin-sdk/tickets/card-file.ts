// A worker's live progress card file (`ticket step … --card FILE`, live-card.ts shows it): where it may be (inside the
// project folder, checked by real paths) and how it is read (files.ts `readFile`: one checked descriptor, a size cap).
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { readFile } from "./files";

/**
 * A worker's live progress card (`step … --card FILE`): an HTML file in the project, read whole and shown by the view. As
 * a report, it must fit a 256 KiB frame JSON-escaped, so it is capped at the report's size.
 */
export const LIVE_CARD_LIMIT = 128 * 1024;
const CARD_PATH_MAX = 1024;

// Control characters other than tab and line breaks (store.ts refuses them in text the same way).
// eslint-disable-next-line no-control-regex
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** A card file as stored: relative to the project folder, `/`-separated, never `..`, absolute or holding a control character. */
export const cardPath = z.string().min(1).max(CARD_PATH_MAX)
  .refine(path => !isAbsolute(path) && !path.split("/").some(part => part === ".." || part === "." || part === "") && !controls.test(path));

/** Whether `path` (a real path) is `root` (a real path) or inside it. */
function within(root: string, path: string) {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}

/**
 * The project-relative path of a card file named on the command line (absolute, or relative to the project folder):
 * its folder's real path must be inside the project's (`root`, real). Throws, saying why, for anything else.
 */
export function cardFile(root: string, text: string) {
  if (!text.trim() || text.length > CARD_PATH_MAX || controls.test(text)) throw new Error("--card takes the path of an HTML file in the project.");
  const full = isAbsolute(text) ? text : join(root, text);
  let folder: string;
  try { folder = realpathSync.native(dirname(full)); }
  catch { throw new Error(`--card: ${text} is not there.`); }
  const real = join(folder, basename(full));
  if (!within(root, folder) || real === root) throw new Error("--card takes a file inside the project folder.");
  return cardPath.parse(relative(root, real).split(sep).join("/"));
}

/**
 * A card file's text, through one opened descriptor (readFile: no symlink as the file itself, a regular file, at most
 * LIVE_CARD_LIMIT, the same file the path names); its folder is checked to be inside the project before the open and again
 * after it. Throws, saying why, when it is not there or not a file it may read.
 */
export function readLiveCardFile(root: string, path: string) {
  const full = join(root, cardPath.parse(path));
  const inside = () => {
    let folder: string;
    try { folder = realpathSync.native(dirname(full)); }
    catch { throw new Error("The card's folder is not there."); }
    if (!within(root, folder)) throw new Error("The card file is outside the project folder.");
  };
  const html = readFile(full, LIVE_CARD_LIMIT, inside);
  if (html === null) throw new Error(`The card file ${path} is not there.`);
  return html;
}
