// @vitest-environment jsdom
// Pictures on the phone page (web-remote/src/app.ts, pictures.ts, upload.ts; jsdom, no window): a message waits in the
// queue until its pictures are up and goes once; they survive a reload; a failed or lost one is shown and never dropped.
import { afterEach, describe, expect, it } from "vitest";
import { RemoteApp, type RemoteChat } from "../../web-remote/src/app";
import type { CallResult, HostConnection, HostConnectionOptions, Pairing } from "../../web-remote/src/client";
import type { PictureDisk, PictureRecord } from "../../web-remote/src/picture-store";
import { MemoryKeyValue, PageStore, type KeyValue } from "../../web-remote/src/store";
import { CHUNK_MAX, CHUNK_MIN, nextChunk, upload } from "../../web-remote/src/upload";
import { until } from "../helpers";

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: 0 };
const chat: RemoteChat = { botId: "B1", more: false, running: null, lines: [] };
const bot = { id: "B1", name: "alpha", role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [] };

type Args = Record<string, unknown>;

/** Answers every call at once; `answer` overrides one op. */
class Host {
  connState = "live" as const;
  calls: Array<{ op: string; args: Args }> = [];
  options!: HostConnectionOptions;
  features = 3;
  answer: (op: string, args: Args) => CallResult | null = () => null;
  start(): void { this.options.onState?.("live"); }
  stop(): void {}
  resume(): void {}
  call<T>(op: string, args: Args = {}): Promise<CallResult<T>> {
    this.calls.push({ op, args });
    const given = this.answer(op, args) ?? (op === "bots.list" ? { ok: true, result: { bots: [bot], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: chat }
        : op === "upload.begin" ? { ok: true, result: { received: 0, done: false } }
          : op === "upload.chunk" ? { ok: true, result: { received: 3, done: true } }
            : op === "chat.send" ? { ok: true, result: { key: args.key, state: "done" } } : { ok: false, error: { code: "not_found", message: "no" } });
    return Promise.resolve(given as CallResult<T>);
  }
  ops(op: string): Args[] { return this.calls.filter((call) => call.op === op).map((call) => call.args); }
}

class Disk implements PictureDisk {
  readonly records = new Map<string, PictureRecord>();
  async all() { return [...this.records.values()]; }
  full = false;
  async put(record: PictureRecord) { if (!this.full) this.records.set(record.id, record); return !this.full; }
  async remove(id: string) { this.records.delete(id); }
}

function mount(kv: KeyValue = new MemoryKeyValue(), disk = new Disk(), setup: (host: Host) => void = () => undefined) {
  const root = document.createElement("div");
  document.body.append(root);
  const host = new Host();
  setup(host);
  const store = new PageStore(kv);
  store.savePairing(pairing);
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true,
    frame: (run) => queueMicrotask(run),
    pictures: { disk, prepare: async () => ({ mime: "image/jpeg", data: new Uint8Array([1, 2, 3]).buffer, thumb: "data:image/jpeg;base64,AQID", sha256: "a".repeat(64) }) },
    connect: (_pairing, options) => { host.options = options; return host as Pick<HostConnection, keyof Host & keyof HostConnection> as HostConnection; },
  });
  app.openChat("B1");
  return { app, root, host, store, disk, kv };
}

function choose(root: HTMLElement): void {
  const input = root.querySelector<HTMLInputElement>(".pick-pictures")!;
  Object.defineProperty(input, "files", { value: [new File(["x"], "a.jpg", { type: "image/jpeg" })], configurable: true });
  input.dispatchEvent(new Event("change"));
}
const thumbs = (root: HTMLElement) => root.querySelectorAll(".composer .shot").length;

afterEach(() => { document.body.replaceChildren(); });

describe("pictures on the phone page", () => {
  it("uploads a chosen picture and sends a picture-only message once", async () => {
    // Once the message is taken, the chat read shows its line: no words, the attachment by name.
    let line: RemoteChat["lines"] = [];
    const { app, root, host, store, disk } = mount(undefined, undefined, (scripted) => {
      scripted.answer = (op, args) => {
        if (op === "chat.read") return { ok: true, result: { ...chat, lines: line } };
        if (op === "chat.send") {
          const [sent] = args.uploads as Array<{ name: string }>;
          line = [{ id: "u1", role: "user", text: "", time: "", state: "done", cut: false, attachments: [{ name: `20261222-173705-${sent!.name}`, kind: "image" }] }];
        }
        return null;
      };
    });
    choose(root);
    await until(() => host.ops("upload.chunk").length === 1);
    expect(thumbs(root)).toBe(1);
    await app.sendMessage();
    await until(() => host.ops("chat.send").length === 1 && store.unconfirmed().length === 0);
    expect(host.ops("chat.send")[0]).toMatchObject({ botId: "B1", text: "", uploads: [{ uploadId: host.ops("upload.begin")[0]!.uploadId }] });
    await until(() => disk.records.size === 0 && thumbs(root) === 0);
    // The host's line shows the thumbnail this page still knows, and the local bubble is gone.
    await until(() => root.querySelector(`[data-line="u1"] img`) !== null && root.querySelector("[data-out]") === null);
  });

  it("keeps a picture and its waiting message over a reload, and sends it once", async () => {
    const kv = new MemoryKeyValue(), disk = new Disk();
    const before = mount(kv, disk, (host) => { host.answer = (op) => op === "upload.begin" ? { ok: false, error: { code: "offline", message: "" } } : null; });
    choose(before.root);
    await until(() => before.host.ops("upload.begin").length >= 1);
    await before.app.sendMessage();
    expect(before.store.unconfirmed()).toHaveLength(1);
    expect(before.host.ops("chat.send")).toHaveLength(0);
    before.app.pause();
    document.body.replaceChildren();

    const after = mount(kv, disk);
    await until(() => after.host.ops("chat.send").length === 1 && after.store.unconfirmed().length === 0);
    expect(after.host.ops("chat.send")[0]!.key).toBeTruthy();
  });

  it("shows a picture that did not upload, sends nothing, and gives it back on cancel", async () => {
    const { app, root, host, store } = mount(undefined, undefined, (scripted) => {
      scripted.answer = (op) => op === "upload.begin" ? { ok: false, error: { code: "quota", message: "Too many pictures." } } : null;
    });
    choose(root);
    await until(() => root.querySelector(".composer .shot.failed") !== null);
    await app.sendMessage();
    await until(() => root.querySelector("[data-out] .shot.failed") !== null);
    expect(host.ops("chat.send")).toHaveLength(0);
    root.querySelector<HTMLButtonElement>(`[data-out] .out-btn[title="Cancel (back to the draft)"]`)!.click();
    await until(() => store.unconfirmed().length === 0 && thumbs(root) === 1);
  });

  it("uploads again when the computer no longer has a picture, then sends under the same key", async () => {
    let lost = true;
    const { app, root, host, store } = mount(undefined, undefined, (scripted) => {
      scripted.answer = (op) => {
        if (op !== "chat.send" || !lost) return null;
        lost = false;
        return { ok: false, error: { code: "upload_missing", message: "gone" } };
      };
    });
    choose(root);
    await until(() => thumbs(root) === 1);
    await app.sendMessage();
    await until(() => host.ops("chat.send").length === 2 && store.unconfirmed().length === 0, { timeout: 15_000 });
    expect(host.ops("chat.send")[1]!.key).toBe(host.ops("chat.send")[0]!.key);
    expect(host.ops("upload.begin").length).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("gives the words back, visibly, when a waiting picture is no longer on the device", async () => {
    const kv = new MemoryKeyValue();
    new PageStore(kv).addUnconfirmed({ key: "k-lost-000001", hostId: "H1", botId: "B1", op: "chat.send", text: "look", at: Date.now(), queued: true, pictures: [{ id: "gone", name: "photo-00000000.jpg" }] });
    const { root, host, store } = mount(kv);
    await until(() => store.unconfirmed().length === 0);
    expect(host.ops("chat.send")).toHaveLength(0);
    expect(store.draft("H1", "B1")).toBe("look");
    await until(() => root.querySelector("[data-out].failed") !== null);
  });

  it("counts a picture a reload would lose as unsaved, and keeps none of a host no longer paired", async () => {
    const disk = new Disk();
    disk.records.set("stale", { id: "stale", hostId: "H0", botId: "B1", name: "photo-00000000.jpg", mime: "image/jpeg", size: 3, sha256: "a".repeat(64), data: new ArrayBuffer(3), thumb: "", at: 1 });
    const { app, root, host } = mount(undefined, disk, (scripted) => {
      scripted.answer = (op) => op === "upload.begin" ? { ok: false, error: { code: "quota", message: "full" } } : null;
    });
    await until(() => disk.records.size === 0);
    choose(root);
    // Being made small: not kept yet.
    expect(app.unsaved).toBe(true);
    await until(() => host.ops("upload.begin").length === 1);
    expect(app.unsaved).toBe(false);
    disk.full = true;
    choose(root);
    await until(() => thumbs(root) === 2 && root.querySelectorAll(".composer .shot img").length === 2);
    expect(app.unsaved).toBe(true);
    app.removeHost("H1");
    await until(() => disk.records.size === 0 && !app.unsaved);
  });

  it("hides the + button for a host that takes no pictures", async () => {
    const { root } = mount(undefined, undefined, (host) => { host.features = 2; });
    expect(root.querySelector<HTMLButtonElement>(".composer .plus")!.hidden).toBe(true);
  });
});

describe("upload pieces", () => {
  it("goes on from what the host has, and sizes pieces by the speed", async () => {
    const sent: Array<[number, number]> = [];
    let received = 40_000;
    const conn = {
      connState: "live",
      call: async <T>(op: string, args: unknown): Promise<CallResult<T>> => {
        if (op === "upload.chunk") {
          const { offset, data } = args as { offset: number; data: string };
          const length = atob(data).length;
          sent.push([offset, length]);
          received = offset + length;
        }
        return { ok: true, result: { received, done: received === 100_000 } as T };
      },
    };
    let now = 0;
    const result = await upload(conn, { id: "upload-id-0001", botId: "B1", size: 100_000, sha256: "a".repeat(64), mime: "image/jpeg", data: new ArrayBuffer(100_000) },
      { chunk: CHUNK_MIN, onProgress: () => undefined, wanted: () => true, now: () => (now += 50), wait: async () => undefined });
    expect(result.error).toBeNull();
    expect(sent[0]).toEqual([40_000, CHUNK_MIN]);
    expect(sent.at(-1)![0] + sent.at(-1)![1]).toBe(100_000);
    expect(nextChunk(16_384, 16_384, 8_000)).toBe(CHUNK_MIN);
    expect(nextChunk(CHUNK_MAX, CHUNK_MAX, 10)).toBe(CHUNK_MAX);
  });
});
