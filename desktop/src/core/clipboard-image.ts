// The window and local core share the incoming folder. Only fresh private clipboard
// directories beneath that folder can be used as sources for a clipboard attachment.
import { constants, lstatSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ClipboardImageName, MAX_CLIPBOARD_IMAGE_BYTES } from "../contract/clipboard-image";
import { ContractError } from "../contract";
import { ignore } from "./error-text";

const PREFIX = "clipboard-";
const directoryName = /^clipboard-[A-Za-z0-9]{6}$/;

function incomingRoot(dir: string): string {
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid clipboard attachment directory.");
  return realpathSync.native(dir);
}

export async function withStagedClipboardImage<T>(
  dir: string, name: string, bytes: ArrayBuffer, authorized: () => boolean, attach: (path: string) => Promise<T>,
): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!authorized()) throw new Error("The chat is no longer available.");
  const folder = await mkdtemp(join(incomingRoot(dir), PREFIX));
  const path = join(folder, name);
  let created = false;
  try {
    if (!authorized()) throw new Error("The chat is no longer available.");
    const file = await open(path, "wx", 0o600);
    created = true;
    try {
      if (!authorized()) throw new Error("The chat is no longer available.");
      const opened = await file.stat();
      const entry = lstatSync(path);
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) throw new Error("Invalid clipboard attachment file.");
      if (!authorized()) throw new Error("The chat is no longer available.");
      await file.writeFile(new Uint8Array(bytes));
    } finally { await file.close(); }
    if (!authorized()) throw new Error("The chat is no longer available.");
    return await attach(path);
  } finally {
    if (created) await rm(path, { force: true }).catch(error => ignore("clipboard attachment cleanup", error));
    await rmdir(folder).catch(error => ignore("clipboard directory cleanup", error));
  }
}

export async function readStagedClipboardImage(dir: string, path: string): Promise<{ name: string; bytes: Buffer }> {
  const invalid = () => new ContractError("bad_request", "Invalid or unavailable clipboard image.");
  try {
    const folder = dirname(path), name = basename(path);
    if (!directoryName.test(basename(folder)) || dirname(folder) !== incomingRoot(dir) || !ClipboardImageName.safeParse(name).success) throw invalid();
    if (realpathSync.native(folder) !== folder || (lstatSync(folder).mode & 0o777) !== 0o700) throw invalid();
    const entry = lstatSync(path);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.nlink !== 1) throw invalid();
      if (stat.size <= 0 || stat.size > MAX_CLIPBOARD_IMAGE_BYTES) throw invalid();
      const bytes = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw invalid();
        offset += bytesRead;
      }
      return { name, bytes };
    } finally { await file.close(); }
  } catch {
    throw invalid();
  }
}
