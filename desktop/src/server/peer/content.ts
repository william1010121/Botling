// `peer.content.read` on the satellite (design P, docs/remote-server-ssh.md "`peer` requests", card R17): bytes of one
// file inside an allowed folder, for the primary's previews. The answer (`PeerReadResult`, base64) is larger than one
// frame at the largest read and goes as `res.part`s (protocol/frame.ts `encodeResFrames`).
//
// The file is read through one opened descriptor that was checked (CS-17); its path is never checked and then opened
// again:
//
//   1. the request: a folder id, a relative path (no empty, "." or ".." part, no NUL, at most 4 096 bytes), no name
//      `app_read` protects (`protectedPath`, core/app-tools/read.ts) on the way, offset and length ≤ 256 KiB;
//   2. the root: opened O_DIRECTORY | O_NOFOLLOW, `fstat` dev:ino equal to what setup recorded in `satellite.json`
//      (`SatelliteFolder.root`), and its descriptor's path (`/proc/self/fd/<fd>`) still the folder's recorded real path;
//   3. the file: opened *through the root descriptor* (`/proc/self/fd/<root fd>/<path>`, Linux's openat), O_NOFOLLOW
//      (a symlink as the last part is refused) and O_NONBLOCK (a FIFO does not block the open), `fstat` a regular file
//      with one link, and its descriptor's real path inside the root with no protected name on it. O_NOFOLLOW covers
//      only the last part: a symlinked folder on the way is caught by this real-path check. Both descriptor paths are
//      compared as bytes, never as decoded strings (a name that is not UTF-8 decodes to U+FFFD);
//   4. the folder is still allowed, with the same root, when the bytes are read (`satellite.json` read again, CS-02);
//      then at most `length` bytes from `offset` are read from that descriptor.
//
// Satellites are Linux only. Without `/proc/self/fd` (the Mac, or a Linux without /proc) step 2 cannot read the root
// descriptor's path and every read is refused (fail closed); nothing falls back to a path check.
//
// `serve-file.ts` (S1) answers HTTP `Request`s with streamed `Response`s; none of it fits a bounded base64 read, so only
// `protectedPath` is shared with the local `app_read`.
import { constants } from "node:fs";
import { open, readlink, type FileHandle } from "node:fs/promises";
import { ContractError } from "../../contract";
import { PEER_READ_MAX_BYTES, PeerFolderId, PeerRelativePath, type PeerReadResult } from "../../contract/peer";
import { protectedPath } from "../../core/app-tools/read";
import type { SatelliteFolder } from "./config";
import type { PeerHandler, PeerHost } from "./dispatch";

/** Where Linux names this process's open descriptors. */
const PROC_SELF_FD = "/proc/self/fd";
const ROOT_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY;

export interface ContentReadOptions {
  /** Where this process's descriptors are named; tests point it at a missing folder to show the read fails closed. */
  procFd?: string;
  /**
   * Test seam, awaited after the root is checked (`"root"`) and after the file is checked (`"file"`): a test changes
   * the folders there and expects a refusal (CS-02).
   */
  step?: (at: "root" | "file") => Promise<void> | void;
}

const refused = (code: "bad_request" | "forbidden" | "not_found", why: string) => new ContractError(code, `peer.content.read refused: ${why}`);

/**
 * The path below `root` that `real` names, or null when it is not below it. Compared as bytes: a name that is not
 * UTF-8 would read as U+FFFD in a string, so `/a/\xff` and a recorded `/a/\u{fffd}` would compare equal.
 */
function below(root: Buffer, real: Buffer): string | null {
  const prefix = Buffer.concat([root, Buffer.from("/")]);
  return real.length > prefix.length && real.subarray(0, prefix.length).equals(prefix) ? real.subarray(prefix.length).toString("utf8") : null;
}

const sameRoot = (a: SatelliteFolder, b: SatelliteFolder) =>
  a.path === b.path && a.root !== undefined && b.root !== undefined && a.root.dev === b.root.dev && a.root.ino === b.root.ino;

/**
 * The most reads this satellite runs at once (R18 review). The primary frees a cancelled preview's slot at once while the
 * read it already asked still runs here to its end, so a preview opened and cancelled in a loop is bounded here, not by
 * the primary's 4 slots: one more read is refused (`conflict`) until one ends.
 */
export const PEER_READS_RUNNING_MAX = 16;

/** The `peer.content.read` handler (`PEER_HANDLERS`). */
export function contentReadHandler(host: PeerHost, options: ContentReadOptions = {}): PeerHandler<"peer.content.read"> {
  let running = 0;
  const procFd = options.procFd ?? PROC_SELF_FD;
  /** The path the kernel holds for an open descriptor, as bytes; throws (refused) when it cannot be read. */
  const descriptorPath = async (fd: number): Promise<Buffer> => {
    try {
      return await readlink(`${procFd}/${fd}`, { encoding: "buffer" });
    } catch {
      throw refused("forbidden", "this satellite cannot see where an open file is (no /proc/self/fd)");
    }
  };
  const allowedFolder = (id: string): SatelliteFolder | undefined => host.config()?.folders.find((folder) => folder.id === id);

  const readOne: PeerHandler<"peer.content.read"> = async (cmd) => {
    // 1. The request, checked here as well as by the command schema.
    if (!PeerFolderId.safeParse(cmd.folder).success) throw refused("bad_request", "not a folder id");
    if (!PeerRelativePath.safeParse(cmd.path).success) throw refused("bad_request", "not a relative path inside the folder");
    if (!Number.isSafeInteger(cmd.offset) || cmd.offset < 0) throw refused("bad_request", "not an offset");
    if (!Number.isSafeInteger(cmd.length) || cmd.length < 1 || cmd.length > PEER_READ_MAX_BYTES) throw refused("bad_request", `a length of 1 to ${PEER_READ_MAX_BYTES} bytes`);
    if (protectedPath(cmd.path)) throw refused("forbidden", "a protected name");
    const folder = allowedFolder(cmd.folder);
    if (!folder) throw refused("not_found", "no such allowed folder");
    const recorded = folder.root;
    if (!recorded) throw refused("forbidden", "the folder's root was not recorded at setup (run setup again)");

    // 2. The root, by descriptor.
    let root: FileHandle;
    try {
      root = await open(folder.path, ROOT_FLAGS);
    } catch {
      throw refused("forbidden", "the folder cannot be opened");
    }
    try {
      const rootStat = await root.stat({ bigint: true });
      if (!rootStat.isDirectory() || String(rootStat.dev) !== recorded.dev || String(rootStat.ino) !== recorded.ino) {
        throw refused("forbidden", "the folder is not the one checked at setup");
      }
      const rootPath = Buffer.from(folder.path, "utf8");
      if (!(await descriptorPath(root.fd)).equals(rootPath)) throw refused("forbidden", "the folder is no longer at its recorded path");
      await options.step?.("root");

      // 3. The file, opened through the root descriptor.
      let file: FileHandle;
      try {
        file = await open(`${procFd}/${root.fd}/${cmd.path}`, FILE_FLAGS);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ELOOP") throw refused("forbidden", "a symlink");
        if (code === "ENOENT" || code === "ENOTDIR") throw refused("not_found", "no such file");
        throw refused("forbidden", "the file cannot be opened");
      }
      try {
        const stat = await file.stat({ bigint: true });
        if (!stat.isFile()) throw refused("forbidden", "not a regular file");
        if (stat.nlink !== 1n) throw refused("forbidden", "a file with more than one link");
        const inner = below(rootPath, await descriptorPath(file.fd));
        if (inner === null) throw refused("forbidden", "outside the folder");
        if (protectedPath(inner)) throw refused("forbidden", "a protected name");
        await options.step?.("file");

        // 4. Still allowed, with the same root, where the bytes are read (CS-02).
        const now = allowedFolder(cmd.folder);
        if (!now || !sameRoot(now, folder)) throw refused("forbidden", "the folder is no longer allowed");
        const size = Number(stat.size);
        const buffer = Buffer.alloc(Math.max(0, Math.min(cmd.length, PEER_READ_MAX_BYTES, size - cmd.offset)));
        let read = 0;
        while (read < buffer.length) {
          const { bytesRead } = await file.read(buffer, read, buffer.length - read, cmd.offset + read);
          if (bytesRead === 0) break;
          read += bytesRead;
        }
        return { data: buffer.subarray(0, read).toString("base64"), size } satisfies PeerReadResult;
      } finally {
        await file.close();
      }
    } finally {
      await root.close();
    }
  };

  return async (cmd, context) => {
    if (running >= PEER_READS_RUNNING_MAX) throw new ContractError("conflict", "peer.content.read refused: too many reads are running on this satellite");
    running += 1;
    try {
      return await readOne(cmd, context);
    } finally {
      running -= 1;
    }
  };
}
