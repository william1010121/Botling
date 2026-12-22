// Remote v1 (docs/remote-v1.md): the pictures a device uploads, in pieces, before it sends them with `chat.send`.
// A finished one is `<botlingd data>/remote-uploads/<file id>` (folder 0700, file 0600), where botlingd takes it from
// (server/intents/phone-uploads.ts); one still coming is `.part-<owner>` beside it, so the final rename stays on one disk
// and botlingd's daily sweep removes both kinds by age. What is coming, and whose it is, is `<agent state>/uploads/
// <owner>.json`, so a part goes on after an agent restart. `owner` is a hash of the device and the device's own upload
// id, so a device reaches only its own; the file id is the content's hash and the owner, so it commits to the bytes (the
// action print covers it, action.ts) and a device never names a file.
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  rmSync, statfsSync, utimesSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { replaceFile } from "../core/durable/atomic";
import { stateFile, type StateFile } from "../core/state-file";
import { MAX_UPLOAD_BYTES, type RemoteError, type UploadState } from "./wire";

/** Pictures not sent yet that one device may have on the host: their bytes and their number. */
export const WAITING_BYTES_PER_DEVICE = 20 * 1024 * 1024;
export const WAITING_FILES_PER_DEVICE = 40;
/** Nothing new is taken with less than this free on the disk. */
export const MIN_FREE_BYTES = 500 * 1024 * 1024;
const AGE_MS = 24 * 60 * 60_000;

const MetaShape = z.object({
  deviceId: z.string(), botId: z.string(), size: z.number(), sha256: z.string(), mime: z.enum(["image/jpeg", "image/png"]),
  at: z.number(), sent: z.literal(true).optional(),
});
type Meta = z.infer<typeof MetaShape>;
export interface Upload { botId: string; size: number; sha256: string; mime: "image/jpeg" | "image/png" }

export type UploadResult = { ok: true; result: UploadState } | { ok: false; error: RemoteError };
const fail = (code: RemoteError["code"], message: string): UploadResult => ({ ok: false, error: { code, message } });

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);

export interface UploadsOptions {
  /** botlingd's data folder, and the agent's own state folder. */
  serverData: string;
  stateDir: string;
  now?: () => number;
  /** Free bytes where the pictures go (tests). */
  freeBytes?: () => number;
}

export class Uploads {
  private readonly files: string;
  private readonly metas: string;
  private readonly now: () => number;

  constructor(private readonly options: UploadsOptions) {
    this.files = join(options.serverData, "remote-uploads");
    this.metas = join(options.stateDir, "uploads");
    this.now = options.now ?? Date.now;
  }

  /** Starts or goes on with a picture; the answer says how much of it is already here. */
  begin(deviceId: string, uploadId: string, upload: Upload): UploadResult {
    this.folders();
    this.sweep();
    const owner = ownerOf(deviceId, uploadId);
    const meta = this.meta(owner);
    if (meta && meta.botId === upload.botId && meta.size === upload.size && meta.sha256 === upload.sha256 && meta.mime === upload.mime) {
      if (this.whole(owner, meta)) return state(meta.size, true);
      return state(Math.min(this.sizeOf(this.part(owner)) ?? 0, meta.size), false);
    }
    if (meta) this.drop(owner, meta);
    let bytes = upload.size, count = 1;
    for (const other of this.owners()) {
      const held = this.meta(other);
      if (held?.deviceId !== deviceId || held.sent) continue;
      bytes += held.size;
      count++;
    }
    if (bytes > WAITING_BYTES_PER_DEVICE || count > WAITING_FILES_PER_DEVICE) return fail("quota", "Too many pictures are waiting on the computer; send them or try again tomorrow.");
    const free = this.options.freeBytes ?? (() => { const fs = statfsSync(this.files); return fs.bavail * fs.bsize; });
    if (free() - upload.size < MIN_FREE_BYTES) return fail("quota", "The computer's disk is nearly full.");
    this.save(owner, { ...upload, deviceId, at: this.now() });
    return state(0, false);
  }

  /** The bot an upload of this device is for (null: none begun), for the caller's scope check. */
  botOf(deviceId: string, uploadId: string): string | null {
    return this.meta(ownerOf(deviceId, uploadId))?.botId ?? null;
  }

  /**
   * One piece. A piece already here changes nothing, one past what is here is not written (the answer says where to go
   * on from), and the last one checks the whole: size, sha256 and the type its first bytes say, then renames it in place.
   */
  chunk(deviceId: string, uploadId: string, offset: number, data: string): UploadResult {
    this.folders();
    const owner = ownerOf(deviceId, uploadId);
    const meta = this.meta(owner);
    if (!meta) return fail("upload_missing", "That upload is not on the computer; begin it again.");
    if (this.whole(owner, meta)) return state(meta.size, true);
    const part = this.part(owner);
    const have = this.sizeOf(part) ?? 0;
    const bytes = Buffer.from(data, "base64");
    if (offset > have) return state(have, false);
    const fresh = bytes.subarray(have - offset);
    if (have + fresh.length > meta.size) {
      rmSync(part, { force: true });
      return fail("bad_request", "The picture is larger than it was said to be; send it again.");
    }
    if (fresh.length) {
      const fd = openSync(part, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        if (!fstatSync(fd).isFile()) return fail("internal", "The picture could not be written.");
        for (let done = 0; done < fresh.length;) done += writeSync(fd, fresh, done, fresh.length - done, have + done);
      } finally {
        closeSync(fd);
      }
    }
    const received = have + fresh.length;
    if (received < meta.size) return state(received, false);
    return this.finish(owner, meta);
  }

  /** The file a send names (this device's, for this bot, whole), kept a day longer; null: not here. */
  file(deviceId: string, botId: string, uploadId: string): string | null {
    const owner = ownerOf(deviceId, uploadId);
    const meta = this.meta(owner);
    if (!meta || meta.deviceId !== deviceId || meta.botId !== botId || !this.whole(owner, meta)) return null;
    return fileId(owner, meta);
  }

  /** These went with a message: they no longer count as waiting (botlingd still reads them, so they stay a day). */
  sent(deviceId: string, uploadIds: readonly string[]): void {
    for (const uploadId of uploadIds) {
      const owner = ownerOf(deviceId, uploadId);
      const meta = this.meta(owner);
      if (meta) this.save(owner, { ...meta, sent: true });
    }
  }

  private finish(owner: string, meta: Meta): UploadResult {
    const part = this.part(owner);
    const whole = readFileSync(part);
    const magic = meta.mime === "image/png" ? PNG : JPEG;
    if (whole.length !== meta.size || whole.length > MAX_UPLOAD_BYTES || createHash("sha256").update(whole).digest("hex") !== meta.sha256 || !whole.subarray(0, magic.length).equals(magic)) {
      rmSync(part, { force: true });
      return fail("bad_request", "The picture did not arrive whole, or is not a JPEG or PNG; send it again.");
    }
    chmodSync(part, 0o600);
    replaceFile(part, join(this.files, fileId(owner, meta)));
    return state(meta.size, true);
  }

  /** The finished file is there (a plain file of the right size); its age starts again. */
  private whole(owner: string, meta: Meta): boolean {
    const path = join(this.files, fileId(owner, meta));
    if (this.sizeOf(path) !== meta.size) return false;
    const now = new Date(this.now());
    utimesSync(path, now, now);
    return true;
  }

  private sizeOf(path: string): number | null {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat?.isFile() ? stat.size : null;
  }

  private folders(): void {
    for (const folder of [this.files, this.metas]) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!lstatSync(folder).isDirectory()) throw new Error("the upload folder is not a folder");
    }
  }

  private part(owner: string): string { return join(this.files, `.part-${owner}`); }

  private owners(): string[] {
    try { return readdirSync(this.metas).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)); } catch { return []; }
  }

  private meta(owner: string): Meta | null { return this.metaFile(owner).read(); }

  private save(owner: string, meta: Meta): void { this.metaFile(owner).write(meta); }

  private metaFile(owner: string): StateFile<Meta | null> {
    return stateFile<Meta | null>({ path: join(this.metas, `${owner}.json`), schema: MetaShape, fallback: () => null, onCorrupt: "fallback" });
  }

  private drop(owner: string, meta: Meta): void {
    rmSync(this.part(owner), { force: true });
    rmSync(join(this.files, fileId(owner, meta)), { force: true });
    rmSync(join(this.metas, `${owner}.json`), { force: true });
  }

  /** Forgets what nothing touched for a day (botlingd removes files by the same age). */
  private sweep(): void {
    for (const owner of this.owners()) {
      const meta = this.meta(owner);
      if (!meta) { rmSync(join(this.metas, `${owner}.json`), { force: true }); continue; }
      const touched = Math.max(meta.at, ...[this.part(owner), join(this.files, fileId(owner, meta))].map((path) => lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0));
      if (this.now() - touched > AGE_MS) this.drop(owner, meta);
    }
  }
}

const state = (received: number, done: boolean): UploadResult => ({ ok: true, result: { received, done } });
const ownerOf = (deviceId: string, uploadId: string): string => createHash("sha256").update(`${deviceId}\0${uploadId}`).digest("base64url").slice(0, 20);
/** 43 + 1 + 20 = 64 characters of `[A-Za-z0-9_-]`, botlingd's upload id. */
const fileId = (owner: string, meta: Meta): string => `${Buffer.from(meta.sha256, "hex").toString("base64url")}-${owner}`;
