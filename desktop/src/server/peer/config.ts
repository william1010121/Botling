// A satellite's own configuration (design P, docs/remote-server-ssh.md "Satellite mode and the `peer` role"): the
// files setup writes into the satellite's data folder.
//
// - `satellite.json`: satellite mode on, the one primary it serves (`primary`, that primary's serverId) and its allowed
//   folders (the list the satellite enforces). Its presence at start is what makes a `botlingd` a satellite.
// - `peer.token`: the token a peer `hello` must carry. Separate from `botlingd.token` (the local token, minted at every
//   start), 0600, written by the same routine (`writeToken`), and a new one on every setup run.
//
// Both are read through one opened descriptor (O_NOFOLLOW, a regular file, a size cap; CS-17): a symlink, a folder or
// a FIFO in their place is refused without blocking. A missing or broken file refuses (L-009): no `peer.token` means
// no peer link, and a `satellite.json` that is there but unreadable stops the start (it never falls back to a primary).
//
// The 4.x switch (`experimentalSatellites`) is not read here: it is a setting of the primary's window, and only setup run
// by that primary (behind its switch, R04/R08) writes `satellite.json`. The satellite's own settings.json has no say;
// the file's presence is the satellite's switch, and removing it (or `peer.token`) closes every peer link at the next
// hello or request.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../../core/durable/atomic";
import { PeerFolder, PeerFolders } from "../../contract/peer";
import { ServerId } from "../../protocol/ids";
import { writeToken } from "../session/paths";

export const SATELLITE_CONFIG_FILE = "satellite.json";
export const PEER_TOKEN_FILE = "peer.token";
/** `satellite.json` holds at most 64 folders of 4 KiB paths: well under this. */
const CONFIG_MAX_BYTES = 1024 * 1024;
/** `writeToken` writes 64 hex digits; a little room for a newline. */
const TOKEN_MAX_BYTES = 256;

/** A decimal `dev` or `ino` (bigint `stat`: an inode number may be above 2^53). */
const StatNumber = z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/);
/** The identity of an allowed folder's root as setup checked it: its `dev` and `ino`. */
export const FolderRoot = z.strictObject({ dev: StatNumber, ino: StatNumber });
export type FolderRoot = z.infer<typeof FolderRoot>;
/**
 * One allowed folder as `satellite.json` holds it: what the primary is told (`PeerFolder`) and the root's identity
 * (`root`, R17). `root` is optional so a `satellite.json` written before R17 still loads, but `peer.content.read`
 * refuses a folder without it (fail closed); setup fills it with `folderRoot(path)` (R08). It is never sent: the
 * welcome carries `PeerFolder` only.
 */
export const SatelliteFolder = z.strictObject({ ...PeerFolder.shape, root: FolderRoot.optional() });
export type SatelliteFolder = z.infer<typeof SatelliteFolder>;

/** The satellite's configuration, as setup writes it. */
export const SatelliteConfig = z.strictObject({
  version: z.literal(1),
  /** The serverId of the one primary this satellite serves: a peer `hello`'s `deviceId` must equal it. */
  primary: ServerId,
  /** The allowed folders this satellite enforces (sent to the primary as `welcome.peer.folders`). */
  // `PeerFolders` (each id once, the list within `PEER_FOLDERS_BYTES`) holds for the list without `root`, which is
  // what the welcome sends; `root` stays in satellite.json.
  folders: z.array(SatelliteFolder).max(64)
    .refine((folders) => new Set(folders.map((folder) => folder.id)).size === folders.length, { message: "each folder id once" })
    .refine((folders) => PeerFolders.safeParse(folders.map(({ id, label, path }) => ({ id, label, path }))).success, { message: "the folder list (without root) is not a welcome's folder list" }),
});
export type SatelliteConfig = z.infer<typeof SatelliteConfig>;

export class SatelliteConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SatelliteConfigError";
  }
}

export function satelliteConfigPath(dataDir: string): string { return join(dataDir, SATELLITE_CONFIG_FILE); }
export function peerTokenPath(dataDir: string): string { return join(dataDir, PEER_TOKEN_FILE); }

/**
 * The text of a file read through one descriptor: opened O_NOFOLLOW | O_NONBLOCK, `fstat` a regular file of at most
 * `max` bytes, then read from that same descriptor. `null` when there is no file; throws when something else is there.
 */
function readOneFile(file: string, max: number): string | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SatelliteConfigError(`${file} cannot be opened (${(error as NodeJS.ErrnoException).code ?? "error"})`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new SatelliteConfigError(`${file} is not a regular file`);
    if (stat.size > max) throw new SatelliteConfigError(`${file} is over ${max} bytes`);
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * The satellite configuration in `dataDir`, or null when this `botlingd` is a primary (no `satellite.json`). A file
 * that is there but not a valid configuration throws: the start stops rather than run as a primary (fail closed).
 */
export function readSatelliteConfig(dataDir: string): SatelliteConfig | null {
  const file = satelliteConfigPath(dataDir);
  const text = readOneFile(file, CONFIG_MAX_BYTES);
  if (text === null) return null;
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new SatelliteConfigError(`${file} is not JSON`); }
  const parsed = SatelliteConfig.safeParse(raw);
  // The issue paths, not the values: the file is named, its contents are not echoed (L-015).
  if (!parsed.success) throw new SatelliteConfigError(`${file} is not a satellite configuration (${parsed.error.issues.map((issue) => issue.path.join(".") || "root").join(", ").slice(0, 200)})`);
  return parsed.data;
}

/**
 * The `peer.token` as it is now, or null (no peer link is opened) when it is missing, not a regular file, readable by
 * anyone but the user (not 0600), or not the 64 hex digits `writeToken` writes.
 */
export function readPeerToken(dataDir: string): string | null {
  const file = peerTokenPath(dataDir);
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > TOKEN_MAX_BYTES || (stat.mode & 0o077) !== 0) return null;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;
    const buffer = Buffer.alloc(stat.size);
    const n = readSync(fd, buffer, 0, buffer.length, 0);
    const token = buffer.subarray(0, n).toString("utf8").trim();
    return /^[0-9a-f]{64}$/.test(token) ? token : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The most bytes `botlingd satellite setup` reads from stdin. */
export const SETUP_INPUT_MAX_BYTES = 1024 * 1024;

/**
 * The satellite configuration `botlingd satellite setup` is given on stdin, as JSON (not yet checked: `setUpSatellite`
 * does). Stops reading at `max` bytes and refuses; refuses text that is not JSON (its contents are not echoed).
 */
export async function readSetupInput(input: AsyncIterable<Uint8Array | string>, max = SETUP_INPUT_MAX_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > max) throw new SatelliteConfigError(`the satellite configuration is over ${max} bytes`);
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new SatelliteConfigError("the satellite configuration on stdin is not JSON");
  }
}

/**
 * One setup run on the satellite: writes `satellite.json` and mints a new `peer.token` (every run, so a token read by
 * an earlier setup stops working). The token is not returned: the primary reads the file over SSH (R03), and nothing
 * here prints, logs or reports it (L-015).
 */
export function setUpSatellite(dataDir: string, config: unknown, options: { home?: string } = {}): SatelliteConfig {
  const parsed = SatelliteConfig.safeParse(config);
  if (!parsed.success) throw new SatelliteConfigError(`not a satellite configuration (${parsed.error.issues.map((issue) => issue.path.join(".") || "root").join(", ").slice(0, 200)})`);
  // R08: each folder is checked here and its root identity is the one read here (never the one the primary sent).
  const written: SatelliteConfig = { ...parsed.data, folders: checkAllowedFolders(dataDir, parsed.data.folders, options.home ?? homedir()) };
  // The shared staged write: a new 0600 file beside it ("wx"), fsync, one same-parent rename, the folder synced.
  writeFileAtomic(satelliteConfigPath(dataDir), `${JSON.stringify(written, null, 2)}\n`, () => undefined);
  writeToken(peerTokenPath(dataDir));
  return written;
}

/** `a` and `b` are the same folder, or one lies inside the other (absolute, normalized paths; "/" holds every path). */
function overlaps(a: string, b: string): boolean {
  if (a === "/" || b === "/") return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** The real path of `path`, or its absolute form when it does not exist (a folder not made yet is still guarded). */
function realOrResolved(path: string): string {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

/**
 * The satellite enforces its own list (R08; the primary's registry makes the same check, R04): every allowed folder
 * must be a folder whose real path is the path given (`folderRoot`, R17, which also gives its root identity), and may
 * not be, hold or lie inside the data folder or `~/.ssh` (each compared as given and as its real path), so neither
 * token is ever readable through `peer.content.read` or a worker's cwd. Throws before anything is written; returns the
 * folders with `root` filled from this machine.
 */
export function checkAllowedFolders(dataDir: string, folders: readonly SatelliteFolder[], home: string): SatelliteFolder[] {
  const guarded = [...new Set([resolve(dataDir), realOrResolved(dataDir), resolve(home, ".ssh"), realOrResolved(join(home, ".ssh")), join(realOrResolved(home), ".ssh")])];
  return folders.map((folder) => {
    const root = folderRoot(folder.path);
    if (root === null) throw new SatelliteConfigError(`the allowed folder "${folder.label}" is not an existing folder given as its real path`);
    if (guarded.some((path) => overlaps(path, folder.path))) {
      throw new SatelliteConfigError(`the allowed folder "${folder.label}" is, holds or lies inside this machine's Botling data folder or ~/.ssh`);
    }
    return { ...folder, root };
  });
}

/**
 * The root identity setup records for an allowed folder (`SatelliteFolder.root`): `path` must be its own real path
 * (`realpathSync.native`) and a directory; null otherwise (setup refuses the folder). Read at setup, compared by
 * `peer.content.read` with the root descriptor it opens (`fstat`), so a folder replaced later is refused.
 */
export function folderRoot(path: string): FolderRoot | null {
  try {
    // As bytes: a real path with a name that is not UTF-8 decodes to U+FFFD and could equal a different `path`.
    if (!realpathSync.native(path, { encoding: "buffer" }).equals(Buffer.from(path, "utf8"))) return null;
    const stat = lstatSync(path, { bigint: true });
    return stat.isDirectory() ? { dev: String(stat.dev), ino: String(stat.ino) } : null;
  } catch {
    return null;
  }
}

/** The installed bundle's `version` (`<package version>+<sha256>`, written by the installer next to `server/`), or null. */
export function readBundleVersion(outDir: string): string | null {
  try {
    const text = readOneFile(join(outDir, "version"), 200);
    return text === null ? null : text.trim();
  } catch {
    return null;
  }
}
