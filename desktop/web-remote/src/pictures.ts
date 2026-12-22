// Remote v1 page (docs/remote-v1.md): the pictures of this device's messages not taken yet, and their uploads. A picture
// belongs to a chat; it is in that composer's tray until a message names it (`Unconfirmed.pictures`), and back in the
// tray if that message is taken back or refused, so it is never dropped on its own. Uploads go one at a time per host,
// those a message waits for first; a dropped line is tried again (1 s, doubling to 16 s, and at once on `wake`), a
// refusal marks the picture `failed` until it is tapped.
import type { CallError } from "./client";
import { IndexedPictureDisk, type PictureDisk, type PictureRecord } from "./picture-store";
import { prepare as shrink, type Prepared } from "./shrink";
import { CHUNK_FIRST, transient, upload, type Caller } from "./upload";

/** Most pictures one message carries (botlingd's limit). */
export const MAX_PICTURES = 4;
const RETRY_MS = 1_000;
const RETRY_MAX_MS = 16_000;

export interface PictureState { received: number; done: boolean; error: CallError | null }

export interface PicturesDeps {
  disk?: PictureDisk;
  prepare?: (file: Blob) => Promise<Prepared>;
  now?: () => number;
  /** The host's connection while it may be uploaded to (live, and it takes pictures); null otherwise. */
  target(hostId: string): Caller | null;
  /** The ids a message waits for, oldest message first. */
  wanted(hostId: string): string[];
  /** Something to draw changed (a new picture, progress, done, failed). */
  changed(): void;
  /** A picture is whole on the host, or cannot go: messages waiting for it may move. */
  settled(hostId: string, botId: string): void;
}

/** What tells one picture's name from another's (the host puts the date and time in front of it). */
export const stemOf = (name: string): string => /photo-[0-9a-f]{8}/.exec(name)?.[0] ?? name;

export class Pictures {
  private readonly records = new Map<string, PictureRecord>();
  private readonly states = new Map<string, PictureState>();
  private readonly running = new Set<string>();
  private readonly retries = new Map<string, { timer: ReturnType<typeof setTimeout> | null; fails: number }>();
  private readonly chunks = new Map<string, number>();
  private readonly preparing = new Map<string, number>();
  private readonly disk: PictureDisk;
  /** Thumbnails of pictures already sent, by name, so their lines still show them while this page is open. */
  private readonly seen = new Map<string, string>();
  /** Pictures this browser did not (or not yet) store: a reload would lose them. */
  private readonly unstored = new Set<string>();
  /** Until the stored ones were read, a picture not found is not yet missing. */
  loaded = false;
  readonly ready: Promise<void>;

  constructor(private readonly deps: PicturesDeps) {
    this.disk = deps.disk ?? new IndexedPictureDisk();
    this.ready = this.disk.all().catch(() => [] as PictureRecord[]).then((stored) => {
      for (const record of stored) if (!this.records.has(record.id)) this.records.set(record.id, record);
      this.loaded = true;
      if (stored.length) this.deps.changed();
    });
  }

  /** Reads from storage those of these not held in memory: chosen in another tab of this browser. */
  async reread(ids: readonly string[]): Promise<void> {
    if (ids.every((id) => this.records.has(id))) return;
    const stored = await this.disk.all().catch(() => [] as PictureRecord[]);
    for (const record of stored) if (ids.includes(record.id) && !this.records.has(record.id)) this.records.set(record.id, record);
  }

  /** A reload now would lose a picture: one still being made small, or one only in memory. */
  get unsaved(): boolean { return this.preparing.size > 0 || this.unstored.size > 0; }

  /** Drops what belongs to no pairing. */
  keepOnly(hostIds: ReadonlySet<string>): void {
    for (const record of [...this.records.values()]) if (!hostIds.has(record.hostId)) this.remove(record.id);
  }

  get(id: string): PictureRecord | undefined { return this.records.get(id); }

  state(id: string): PictureState { return this.states.get(id) ?? { received: 0, done: false, error: null }; }

  /** A chat's pictures, oldest first (the caller leaves out those a message holds). */
  of(hostId: string, botId: string): PictureRecord[] {
    return [...this.records.values()].filter((record) => record.hostId === hostId && record.botId === botId).sort((a, b) => a.at - b.at);
  }

  /** Pictures still being made small for this chat. */
  busy(hostId: string, botId: string): number { return this.preparing.get(`${hostId}/${botId}`) ?? 0; }

  /** Shrinks and keeps these files (the first `room` of them), then uploads; answers why each unusable one was. */
  async add(hostId: string, botId: string, files: readonly Blob[], room: number): Promise<Array<"unreadable" | "too_large">> {
    const key = `${hostId}/${botId}`;
    const take = files.slice(0, Math.max(0, room));
    if (!take.length) return [];
    this.preparing.set(key, (this.preparing.get(key) ?? 0) + take.length);
    this.deps.changed();
    const refused: Array<"unreadable" | "too_large"> = [];
    const at = (this.deps.now ?? Date.now)();
    await this.ready;
    for (const [index, file] of take.entries()) {
      try {
        const made = await (this.deps.prepare ?? shrink)(file);
        // Removed (the host) while it was being made.
        if (!this.preparing.has(key)) return refused;
        const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
        const record: PictureRecord = { ...made, id, hostId, botId, size: made.data.byteLength, name: `photo-${id.slice(0, 8)}.${made.mime === "image/png" ? "png" : "jpg"}`, at: at + index };
        this.records.set(id, record);
        this.unstored.add(id);
        if (await this.disk.put(record).catch(() => false)) this.unstored.delete(id);
      } catch (error) {
        refused.push((error as { why?: string }).why === "too_large" ? "too_large" : "unreadable");
      } finally {
        const left = (this.preparing.get(key) ?? 1) - 1;
        if (left > 0) this.preparing.set(key, left); else this.preparing.delete(key);
        this.deps.changed();
      }
    }
    void this.pump(hostId);
    return refused;
  }

  /** The thumbnail of a picture by the name the host's chat line gives it, while this page knows it. */
  thumbOf(name: string): string | undefined {
    const stem = stemOf(name);
    return this.seen.get(stem) ?? [...this.records.values()].find((record) => stemOf(record.name) === stem)?.thumb;
  }

  /** The host took the message these went with: gone from storage, their thumbnails kept in memory. */
  sent(ids: readonly string[]): void {
    for (const id of ids) {
      const record = this.records.get(id);
      if (record) this.seen.set(stemOf(record.name), record.thumb);
      this.remove(id);
    }
  }

  remove(id: string): void {
    if (!this.records.delete(id)) return;
    this.states.delete(id);
    this.unstored.delete(id);
    void this.disk.remove(id).catch(() => undefined);
    this.deps.changed();
  }

  removeHost(hostId: string): void {
    const retry = this.retries.get(hostId);
    if (retry?.timer) clearTimeout(retry.timer);
    this.retries.delete(hostId);
    for (const key of [...this.preparing.keys()]) if (key.startsWith(`${hostId}/`)) this.preparing.delete(key);
    void this.ready.then(() => { for (const record of [...this.records.values()]) if (record.hostId === hostId) this.remove(record.id); });
  }

  /** The host does not have these after all (or a failed one was tapped): from the start of what it says it has. */
  retry(ids: readonly string[]): void {
    const hosts = new Set<string>();
    for (const id of ids) {
      this.states.delete(id);
      const record = this.records.get(id);
      if (record) hosts.add(record.hostId);
    }
    this.deps.changed();
    for (const hostId of hosts) this.wake(hostId);
  }

  /** The connection is back: go on at once. */
  wake(hostId: string): void {
    const retry = this.retries.get(hostId);
    if (retry?.timer) clearTimeout(retry.timer);
    this.retries.delete(hostId);
    void this.pump(hostId);
  }

  private next(hostId: string): PictureRecord | undefined {
    const open = (record: PictureRecord | undefined): record is PictureRecord => {
      if (!record || record.hostId !== hostId) return false;
      const state = this.states.get(record.id);
      return !state?.done && !state?.error;
    };
    return this.deps.wanted(hostId).map((id) => this.records.get(id)).find(open)
      ?? [...this.records.values()].sort((a, b) => a.at - b.at).find(open);
  }

  private async pump(hostId: string): Promise<void> {
    if (this.running.has(hostId) || this.retries.get(hostId)?.timer) return;
    this.running.add(hostId);
    try {
      await this.ready;
      for (let record = this.next(hostId); record; record = this.next(hostId)) {
        const conn = this.deps.target(hostId);
        if (!conn) return;
        const id = record.id;
        const set = (state: PictureState) => { this.states.set(id, state); this.deps.changed(); };
        const result = await upload(conn, record, {
          chunk: this.chunks.get(hostId) ?? CHUNK_FIRST,
          wanted: () => this.records.has(id),
          onProgress: (received) => { if (this.records.has(id)) set({ received, done: false, error: null }); },
          ...(this.deps.now ? { now: this.deps.now } : {}),
        });
        this.chunks.set(hostId, result.chunk);
        if (!this.records.has(id)) continue;
        if (result.error && transient(result.error)) {
          // Not live: `wake` goes on. Live: the line or the host was busy, again a little later.
          if (this.deps.target(hostId)) this.later(hostId);
          return;
        }
        this.retries.delete(hostId);
        set(result.error ? { received: 0, done: false, error: result.error } : { received: record.size, done: true, error: null });
        this.deps.settled(hostId, record.botId);
      }
    } finally {
      this.running.delete(hostId);
    }
  }

  private later(hostId: string): void {
    const retry = this.retries.get(hostId) ?? { timer: null, fails: 0 };
    this.retries.set(hostId, retry);
    if (retry.timer) return;
    retry.timer = setTimeout(() => { retry.timer = null; void this.pump(hostId); }, Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** retry.fails++));
  }
}
