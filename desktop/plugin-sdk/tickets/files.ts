// Reading a file of the ticket store through one opened descriptor (CS-17), apart from store.ts so the card file
// (card-file.ts) reads the same way.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";

export const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;
export const sameFile = (a: Stats, b: Stats | undefined) => a.dev === b?.dev && a.ino === b.ino;

/**
 * A UTF-8 file of at most `limit` bytes, or null when it is not there: opened without following a link as the file
 * itself and without blocking (a FIFO), a regular file that is the one `path` names (dev:ino), not grown while read.
 * `checkParent` throws when the folder is not the one it should be; it runs before the open and again after it.
 */
export function readFile(path: string, limit: number, checkParent: () => void) {
  checkParent();
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (errno(error) === "ENOENT") return null; throw error; }
  try {
    const opened = fstatSync(fd);
    checkParent();
    if (!opened.isFile() || !sameFile(opened, lstatSync(path, { throwIfNoEntry: false }))) {
      throw new Error("Ticket file changed during open, or is not a regular file.");
    }
    if (opened.size > limit) throw new Error("Ticket file exceeds the size limit.");
    // One byte past the size seen at open shows a file that grew while it was read.
    const buffer = Buffer.alloc(opened.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(fd, buffer, used, buffer.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used > opened.size) throw new Error("Ticket file changed during read.");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used));
  } finally { closeSync(fd); }
}
