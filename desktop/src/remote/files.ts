// Remote v1 (docs/remote-v1.md): `file.read`, a piece of a file a bot's own line links. The device names the bot, the
// line and the link's hash, never a path: the path comes from the line's text as botlingd holds it now. Given only when
// the bot is in the device's scope, the line is one `chat.read` would show and the bot's own (not the user's, not a
// relayed one), and the file the path really leads to is a regular file, not on the desktop's protected list
// (server/content/files.ts), of an allowed type by its name and by its first bytes. Every piece re-reads the device and
// opens the file anew; one that changed since the first piece stops the read.
import { createHash } from "node:crypto";
import { constants, realpathSync, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import type { BotView, MessageView } from "../contract";
import { isProtectedPath, pathOfFileRef } from "../server/content/files";
import { inScope, type DeviceRecord, type DeviceStore } from "./devices";
import { fileKind, fileLinks, linkHash, type FileKind } from "./file-links";
import { MAX_FILE_BYTES, MAX_LINE_CHARS, MAX_READ_LINES, type FilePiece, type RemoteError } from "./wire";

/** A line's link looked up is not read from botlingd again for this long (the device is checked every time). */
const FOUND_MS = 10_000;
/** The first bytes a file's type is told by. */
const HEAD_BYTES = 512;

export type FileReadArgs = { botId: string; messageId: string; link: string; offset: number; length: number; version?: string; before?: string };
export type FileReadResult = { ok: true; result: FilePiece } | { ok: false; error: RemoteError };

export interface FileHost {
  devices: Pick<DeviceStore, "current">;
  /** The bots this device may see now. */
  bots(device: DeviceRecord): Promise<BotView[]>;
  messages(botId: string): Promise<MessageView[]>;
  /** A line further back than those, among the ones just before line `before` (older.ts). */
  older(botId: string, messageId: string, before: string): Promise<MessageView | undefined>;
  /** botlingd's data folder: nothing of it is read (but what the 2.x import copied). */
  serverData: string;
  now?: () => number;
  /** Test hook: runs between opening a file and reading its piece. */
  beforeRead?: () => void | Promise<void>;
}

const fail = (code: RemoteError["code"], message: string): FileReadResult => ({ ok: false, error: { code, message } });
const gone = () => fail("not_found", "That file is not there any more.");
const refused = () => fail("forbidden", "That file cannot be read from a device.");

/** One form for a path on the data volume and through the firmlink. */
const plain = (path: string) => path.replace(/^\/System\/Volumes\/Data(?=\/)/, "");

const HEIC = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]);

/** The media type the first bytes and the name agree on, or null. SVG and HEIC are only ever bytes to save. */
export function sniff(name: string, head: Buffer): string | null {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const ascii = (from: number, to: number) => head.toString("latin1", from, to);
  const starts = (...bytes: number[]) => bytes.every((byte, i) => head[i] === byte);
  const box = ascii(4, 8), brand = ascii(8, 12);
  switch (ext) {
    case "pdf": return ascii(0, 5) === "%PDF-" ? "application/pdf" : null;
    case "png": return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) ? "image/png" : null;
    case "jpg": case "jpeg": return starts(0xff, 0xd8, 0xff) ? "image/jpeg" : null;
    case "gif": return ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a" ? "image/gif" : null;
    case "webp": return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP" ? "image/webp" : null;
    case "mp4": case "m4v": return box === "ftyp" && !HEIC.has(brand) && !brand.startsWith("avi") ? "video/mp4" : null;
    // QuickTime may start with another atom than `ftyp`.
    case "mov": return (box === "ftyp" && !HEIC.has(brand)) || ["moov", "mdat", "wide", "free", "skip"].includes(box) ? "video/quicktime" : null;
    case "webm": return starts(0x1a, 0x45, 0xdf, 0xa3) ? "video/webm" : null;
    case "heic": return box === "ftyp" && HEIC.has(brand) ? "application/octet-stream" : null;
    case "svg": return /^\uFEFF?\s*<(\?xml|svg|!--|!doctype svg)/i.test(head.toString("utf8")) ? "application/octet-stream" : null;
    default: return null;
  }
}

/** Which file this is: another size, time or inode is another version. */
const versionOf = (stat: BigIntStats) => createHash("sha256").update(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`).digest("base64url").slice(0, 16);

export class FileReads {
  /** Devices with a read under way: one at a time each, so a device cannot pile reads up on the host. */
  private readonly busy = new Set<string>();
  /** Links looked up, by device, bot, line and link. */
  private readonly found = new Map<string, { at: number; bot: BotView; url: string }>();

  constructor(private readonly host: FileHost) {}

  async read(device: DeviceRecord, args: FileReadArgs): Promise<FileReadResult> {
    if (this.busy.has(device.id)) return fail("busy", "Another file is being read.");
    this.busy.add(device.id);
    try { return await this.piece(device, args); } finally { this.busy.delete(device.id); }
  }

  private async piece(device: DeviceRecord, args: FileReadArgs): Promise<FileReadResult> {
    const now = (this.host.now ?? Date.now)();
    const key = `${device.id}\u0000${args.botId}\u0000${args.messageId}\u0000${args.link}`;
    let seen = this.found.get(key);
    if (!seen || now - seen.at >= FOUND_MS) {
      this.found.delete(key);
      const bot = (await this.host.bots(device)).find((item) => item.id === args.botId);
      if (!bot) return fail("not_found", "No such bot on this host.");
      const line = (await this.host.messages(args.botId)).filter((message) => message.role !== "divider").slice(-MAX_READ_LINES).find((message) => message.id === args.messageId)
        ?? (args.before === undefined ? undefined : await this.host.older(args.botId, args.messageId, args.before));
      const url = line?.role === "bot" ? fileLinks(line.text.slice(0, MAX_LINE_CHARS)).find((item) => linkHash(item) === args.link) : undefined;
      if (url === undefined) return fail("not_found", "That file is not linked in the chat.");
      seen = { at: now, bot, url };
      this.found.set(key, seen);
      while (this.found.size > 200) this.found.delete(this.found.keys().next().value!);
    }
    const answer = await this.fromDisk(seen.url, args);
    // The device may have been revoked, or its scope changed, while the reads above awaited.
    const current = this.host.devices.current(device.id);
    if (!current) return fail("revoked", "This device is no longer paired with this host.");
    if (!inScope(current, seen.bot)) return fail("not_found", "No such bot on this host.");
    return answer;
  }

  private async fromDisk(url: string, args: FileReadArgs): Promise<FileReadResult> {
    const path = pathOfFileRef(url);
    if (!path) return refused();
    let real: string, dataDir: string;
    try { real = plain(realpathSync.native(path)); } catch { return gone(); }
    try { dataDir = plain(realpathSync.native(this.host.serverData)); } catch { dataDir = this.host.serverData; }
    // The path as written and the file it leads to: a link named `a.pdf` to a key or to Botling's own data is refused.
    if (isProtectedPath(real, { dataDir }) || isProtectedPath(plain(path), { dataDir })) return refused();
    const name = basename(real);
    const kind: FileKind | null = fileKind(name);
    if (!kind) return refused();
    let file;
    // Never through a link put there meanwhile, and a pipe or device is not waited on.
    try { file = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return gone(); }
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile()) return refused();
      if (stat.size > BigInt(MAX_FILE_BYTES)) return fail("too_large", `Over ${MAX_FILE_BYTES / (1024 * 1024)} MB: open it on the computer.`);
      const size = Number(stat.size), version = versionOf(stat);
      if (args.version !== undefined && args.version !== version) return changed();
      const head = Buffer.alloc(Math.min(HEAD_BYTES, size));
      await file.read(head, 0, head.length, 0);
      const type = sniff(name, head);
      if (!type) return refused();
      await this.host.beforeRead?.();
      const data = Buffer.alloc(Math.max(0, Math.min(args.length, size - args.offset)));
      for (let done = 0; done < data.length;) {
        const { bytesRead } = await file.read(data, done, data.length - done, args.offset + done);
        if (!bytesRead) return changed();
        done += bytesRead;
      }
      if (versionOf(await file.stat({ bigint: true })) !== version) return changed();
      return { ok: true, result: { name: name.slice(-200), kind, type, size, version, offset: args.offset, data: data.toString("base64") } };
    } finally {
      await file.close();
    }
  }
}

const changed = () => fail("changed", "The file changed while it was being sent.");
