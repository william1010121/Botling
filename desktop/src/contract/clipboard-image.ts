// A large file with no path on disk (a pasted picture, a file the page made) goes to the core as a
// staged temporary file: its bytes do not fit one protocol frame.
import { z } from "zod";
import { FILE_DATA_LIMIT } from "./editor-card";

export const MAX_CLIPBOARD_IMAGE_BYTES = FILE_DATA_LIMIT / 4 * 3;
/** A picture over this is not read to be made smaller, pasted or on disk. */
export const PICTURE_SOURCE_BYTES = 200_000_000;

/** Shown when the running background service predates staged files. */
export const OLD_SERVICE_MESSAGE = "Botling's background service is still an older version and cannot take this file directly. "
  + "Save it on your computer and add it with the + button, or press Restart in the sidebar and try again.";

const NAME_BYTES = 200;
const utf8 = (text: string) => new TextEncoder().encode(text).length;

export const ClipboardImageName = z.string()
  .regex(/^(?![.\s])[^/\\:*?"<>|\p{Cc}]+$/u)
  .refine(name => utf8(name) <= NAME_BYTES);

/** A file's own name made to pass `ClipboardImageName`, keeping its extension. */
export function stagedName(name: string): string {
  const clean = name.replace(/[/\\:*?"<>|\p{Cc}]/gu, "_").replace(/^[.\s]+/u, "");
  const extension = /\.[^.]{1,16}$/u.exec(clean)?.[0] ?? "";
  const stem = Array.from(clean.slice(0, clean.length - extension.length).slice(0, NAME_BYTES));
  while (stem.length && utf8(stem.join("") + extension) > NAME_BYTES) stem.pop();
  return stem.join("") + extension || "file";
}

export const ClipboardImageBytes = z.instanceof(ArrayBuffer)
  .refine(bytes => bytes.byteLength > 0 && bytes.byteLength <= MAX_CLIPBOARD_IMAGE_BYTES);
