// The copy of a picture handed to the model when the original is too large for it, or in a type it cannot view. The
// window makes it as the picture is added (main/model-picture.ts: Chromium does the decoding); botlingd finds it by the
// original's bytes when the message is delivered. The original is never changed.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PICTURE_SOURCE_BYTES } from "../contract/clipboard-image";
import { imageMediaType } from "./attachments";
import { replaceFile } from "./durable/atomic";

/** The most a picture may weigh and go as it is: 5 MB as base64, the model API's own limit. */
export const MODEL_PICTURE_BYTES = 3_750_000;
/** A copy nobody has asked for this long is deleted. */
const COPY_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

export type ModelCopy = { mime: "image/jpeg" | "image/png"; data: Buffer };

/** Where the copies are kept, in the data folder the window and botlingd share. */
export const modelPictureFolder = (dataDir: string) => join(dataDir, "model-pictures");
const stem = (folder: string, original: Buffer) => join(folder, createHash("sha256").update(original).digest("hex"));

/** A picture's bytes through one descriptor; null when it is not a plain file of a size worth reading. */
export function readPicture(path: string): Buffer | null {
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    return stat.isFile() && stat.size <= PICTURE_SOURCE_BYTES ? readFileSync(file) : null;
  } finally { closeSync(file); }
}

/** The copy made of these bytes, or null. One that is asked for is as new again (`pruneModelPictures`). */
export function modelPictureCopy(original: Buffer, folder: string): string | null {
  const copy = [".jpg", ".png"].map((extension) => stem(folder, original) + extension).find((path) => existsSync(path)) ?? null;
  if (copy) try { const now = new Date(); utimesSync(copy, now, now); } catch { /* it only ages */ }
  return copy;
}

export function pruneModelPictures(folder: string, now = Date.now()): void {
  let names: string[];
  try { names = readdirSync(folder); } catch { return; }
  for (const name of names) {
    const path = join(folder, name);
    try { if (now - lstatSync(path).mtimeMs > COPY_KEPT_MS) rmSync(path); } catch { /* left for another time */ }
  }
}

export function writeModelPicture(folder: string, original: Buffer, copy: ModelCopy): string {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const target = stem(folder, original) + (copy.mime === "image/png" ? ".png" : ".jpg");
  const staged = `${target}.${randomUUID()}`;
  try {
    writeFileSync(staged, copy.data, { flag: "wx", mode: 0o600 });
    replaceFile(staged, target);
  } finally { rmSync(staged, { force: true }); }
  return target;
}

/**
 * The file to hand the engine for the picture at `path`: its copy when there is one, else the picture itself when the
 * engine takes it; null when the model cannot view it. `anyType`: the engine reads any picture by its path and sizes it
 * itself (`imagePathAnyType`).
 */
export function modelPicture(path: string, folder: string | undefined, anyType: boolean): string | null {
  try {
    const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    let size: number;
    try {
      const stat = fstatSync(file);
      if (!stat.isFile()) return null;
      size = stat.size;
      const copy = folder && size <= PICTURE_SOURCE_BYTES && existsSync(folder) ? modelPictureCopy(readFileSync(file), folder) : null;
      if (copy) return copy;
    } finally { closeSync(file); }
    return anyType || (imageMediaType(path) && size <= MODEL_PICTURE_BYTES) ? path : null;
  } catch {
    return null;
  }
}
