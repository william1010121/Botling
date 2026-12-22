// The pictures a phone sends with `chat.send` (`uploads: [{uploadId, name}]`). The host agent writes each one as the file
// `<botlingd data>/remote-uploads/<uploadId>` (folder 0700, file 0600); a command only ever names the id, never a path.
// A file is checked when the send's intent commits and again when its turn takes it. Nothing is removed when a send
// ends (the turn copies the file after the commit, and a retried send must still find it): only by age.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { ContractError, UPLOAD_ID, UPLOADS_LIMIT, type UploadRef } from "../../contract";

export const UPLOAD_BYTES_LIMIT = 2 * 1024 * 1024;
export const UPLOAD_AGE_MS = 24 * 60 * 60 * 1000;

export const phoneUploadsFolder = (dataDir: string): string => join(dataDir, "remote-uploads");

const refused = (why: string) => new ContractError("bad_request", `${why}; nothing was sent.`);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);

/** The extension the file's first bytes call for, or null (neither JPEG nor PNG). */
function pictureExtension(head: Buffer): ".jpg" | ".png" | null {
  if (head.subarray(0, PNG.length).equals(PNG)) return ".png";
  if (head.subarray(0, JPEG.length).equals(JPEG)) return ".jpg";
  return null;
}

/** The name the attachment keeps: short enough for a file name, ending as its content says. */
function pictureName(name: string, extension: ".jpg" | ".png"): string {
  const given = extname(name);
  const fits = extension === ".png" ? /^\.png$/i : /^\.jpe?g$/i;
  // No leading dots, spaces or control characters: `safeName` would strip them later, and the extension's dot with them.
  const stem = [...name.slice(0, name.length - given.length).replace(/^[\s.\p{Cc}]+/u, "")].slice(0, 50).join("");
  return `${stem || "picture"}${fits.test(given) ? given : extension}`;
}

/** Each upload as the file to attach; throws when any one of them is missing or not allowed. */
export function resolveUploads(folder: string, uploads: readonly UploadRef[]): Array<{ path: string; name: string }> {
  if (uploads.length > UPLOADS_LIMIT) throw refused(`At most ${UPLOADS_LIMIT} pictures can go with one message`);
  return uploads.map(({ uploadId, name }) => {
    if (!UPLOAD_ID.test(uploadId)) throw refused("A picture's upload id is not valid");
    const path = join(folder, uploadId);
    let fd: number;
    try {
      if (!lstatSync(folder).isDirectory()) throw new Error("not a folder");
      // O_NOFOLLOW: a symlink is refused; O_NONBLOCK: a FIFO does not hold the server.
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      throw refused("A picture was not uploaded or is no longer there");
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw refused("A picture's upload is not a file");
      if (stat.size > UPLOAD_BYTES_LIMIT) throw refused("A picture is larger than 2 MB");
      const head = Buffer.alloc(PNG.length);
      const extension = pictureExtension(head.subarray(0, readSync(fd, head, 0, head.length, 0)));
      if (!extension) throw refused("Only JPEG or PNG pictures can be sent");
      return { path, name: pictureName(name, extension) };
    } finally {
      closeSync(fd);
    }
  });
}

/** Makes the folder and removes what is older than a day in it (sent or abandoned alike). */
export function sweepUploads(folder: string, now = Date.now()): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!lstatSync(folder).isDirectory()) return;
  for (const entry of readdirSync(folder)) {
    const path = join(folder, entry);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && now - stat.mtimeMs > UPLOAD_AGE_MS) rmSync(path, { recursive: true, force: true });
  }
}
