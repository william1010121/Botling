// M2 step 12 (protocol v1 §9A.9, D40): uploads from a front end. The incremental SHA-256 against node's; the server's
// upload store (put, chunks within the credit, resume from `have`, a chunk out of place, a newer put taking over, the
// hash check, `whenComplete`); the front end's Uploader against that store (resume after a dropped session, > 500 MB
// refused before sending, a refused hash); a session holding a `chat.send` with files until the last chunk, then
// handing it on once; the intent handler and the 2.x core refusing what they must; the page bridge's chips and
// `chat.send` files; the contract's `files`.
import { EventEmitter } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { Command, UPLOAD_LIMIT, type UploadedFile } from "../../src/contract";
import { Sha256 } from "../../src/fe-link";
import { decodeFrame, encodeChunkFrame, encodeFrame, FrameSplitter, packFrame, type Message, type MessageOf } from "../../src/protocol";
import { Uploads, type UploadReply } from "../../src/server/content";
import { Session, type SessionHost } from "../../src/server/session/session";
import { testRoot } from "../botlingd-harness";
import { CoreHarness, MAIN } from "../core-harness";
import { expectSameBytes, sleep, tempDir, until } from "../helpers";
import { harness, outcomeOf, type Harness } from "./server-intents-harness";

const root = testRoot("uploads");
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => { const dir = join(root, `u${++dirs}`); mkdirSync(dir, { recursive: true }); return dir; };
const KiB = 1024;
const hexOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const idOf = (bytes: Uint8Array) => `sha256:${hexOf(bytes)}`;

describe("Sha256 (incremental)", () => {
  it("matches node's SHA-256 for every length around the block edges, fed whole or in odd pieces", () => {
    for (const length of [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 1000, 4096 + 7]) {
      const data = randomBytes(length);
      expect(new Sha256().update(data).hex()).toBe(hexOf(data));
      const pieces = new Sha256();
      for (let at = 0; at < length; at += 13) pieces.update(data.subarray(at, Math.min(length, at + 13)));
      expect(pieces.hex()).toBe(hexOf(data));
    }
  });

  it("a 3 MiB input read 1 MiB at a time; it cannot be digested twice", () => {
    const data = randomBytes(3 * 1024 * KiB + 11);
    const hash = new Sha256();
    for (let at = 0; at < data.length; at += 1024 * KiB) hash.update(data.subarray(at, at + 1024 * KiB));
    expect(hash.hex()).toBe(hexOf(data));
    expect(() => hash.digest()).toThrow(/already/);
  });
});

const put = (req: string, bytes: Uint8Array, extra: Partial<MessageOf<"content.put">> = {}): MessageOf<"content.put"> =>
  ({ t: "content.put", req, id: idOf(bytes), size: bytes.length, type: "application/pdf", name: "a.pdf", ...extra });
const chunk = (req: string, offset: number, bytes: Uint8Array): MessageOf<"content.chunk"> => ({ t: "content.chunk", req, offset, bytes: new Uint8Array(bytes) });

describe("Uploads (the server's store)", () => {
  it("put answers what is here and a window; chunks in order fill it; the last one checks the hash and keeps the file", async () => {
    const dir = newDir();
    const uploads = new Uploads({ dir, window: 64 * KiB });
    const data = randomBytes(200 * KiB);
    expect(await uploads.put("s1", put("r1", data))).toEqual([
      { t: "content.stored", req: "r1", id: idOf(data), have: 0 }, { t: "content.credit", req: "r1", bytes: 64 * KiB },
    ]);
    const replies: UploadReply[] = [];
    for (let at = 0; at < data.length; at += 16 * KiB) replies.push(...await uploads.chunk("s1", chunk("r1", at, data.subarray(at, at + 16 * KiB))));
    // The window is topped up when half used, so the sender never stops; the last chunk answers stored(size).
    expect(replies.filter((r) => r.t === "content.credit").length).toBeGreaterThan(0);
    expect(replies.at(-1)).toEqual({ t: "content.stored", req: "r1", id: idOf(data), have: data.length });
    expect(uploads.complete(idOf(data))?.size).toBe(data.length);
    expectSameBytes(readFileSync(uploads.complete(idOf(data))!.path), data);
    expect(uploads.list()).toEqual([hexOf(data)]);
    // A put of a file already here: stored(size) at once.
    expect(await uploads.put("s2", put("r2", data))).toEqual([{ t: "content.stored", req: "r2", id: idOf(data), have: data.length }]);
  });

  it("a session that ends leaves the part; the next put goes on from it (no restart from 0)", async () => {
    const uploads = new Uploads({ dir: newDir() });
    const data = randomBytes(100 * KiB);
    await uploads.put("s1", put("r1", data));
    await uploads.chunk("s1", chunk("r1", 0, data.subarray(0, 40 * KiB)));
    await uploads.ended("s1");
    // The old req is gone with its session.
    expect(await uploads.chunk("s1", chunk("r1", 40 * KiB, data.subarray(40 * KiB, 50 * KiB)))).toEqual([]);
    const again = await uploads.put("s2", put("r2", data));
    expect(again[0]).toEqual({ t: "content.stored", req: "r2", id: idOf(data), have: 40 * KiB });
    expect((await uploads.chunk("s2", chunk("r2", 40 * KiB, data.subarray(40 * KiB)))).at(-1)).toMatchObject({ t: "content.stored", have: data.length });
    expect(uploads.complete(idOf(data))).not.toBeNull();
  });

  it("a chunk not at `have`, or over the window, is not written: the sender is told where the server is", async () => {
    const uploads = new Uploads({ dir: newDir(), window: 32 * KiB });
    const data = randomBytes(100 * KiB);
    await uploads.put("s1", put("r1", data));
    await uploads.chunk("s1", chunk("r1", 0, data.subarray(0, 8 * KiB)));
    expect(await uploads.chunk("s1", chunk("r1", 16 * KiB, data.subarray(16 * KiB, 24 * KiB)))).toEqual([
      { t: "content.stored", req: "r1", id: idOf(data), have: 8 * KiB }, { t: "content.credit", req: "r1", bytes: 32 * KiB },
    ]);
    expect(await uploads.chunk("s1", chunk("r1", 8 * KiB, data.subarray(8 * KiB, 48 * KiB)))).toMatchObject([{ t: "content.stored", have: 8 * KiB }, { t: "content.credit" }]);
    expect(uploads.have(idOf(data), data.length)).toBe(8 * KiB);
    // Another session's chunks under this req are ignored.
    expect(await uploads.chunk("s9", chunk("r1", 8 * KiB, data.subarray(8 * KiB, 9 * KiB)))).toEqual([]);
  });

  it("a newer put of the same id takes it over: the older req's chunks are refused", async () => {
    const uploads = new Uploads({ dir: newDir() });
    const data = randomBytes(64 * KiB);
    await uploads.put("s1", put("r1", data));
    await uploads.chunk("s1", chunk("r1", 0, data.subarray(0, 10 * KiB)));
    expect((await uploads.put("s2", put("r2", data)))[0]).toMatchObject({ have: 10 * KiB });
    expect(await uploads.chunk("s1", chunk("r1", 10 * KiB, data.subarray(10 * KiB, 20 * KiB)))).toEqual([]);
    expect((await uploads.chunk("s2", chunk("r2", 10 * KiB, data.subarray(10 * KiB)))).at(-1)).toMatchObject({ t: "content.stored", have: data.length });
  });

  it("bytes that do not hash to the id are refused (content.gone changed) and never kept; a waiting command hears it at once", async () => {
    const uploads = new Uploads({ dir: newDir() });
    const data = randomBytes(20 * KiB);
    const id = idOf(data);
    const wrong = new Uint8Array(data);
    wrong[0]! ^= 0xff;
    await uploads.put("s1", put("r1", data));
    const waiting = uploads.whenComplete([id], new Promise(() => undefined), 60_000);
    expect(await uploads.chunk("s1", chunk("r1", 0, wrong))).toEqual([{ t: "content.gone", req: "r1", id, reason: "changed" }]);
    expect(await waiting).toBe("refused");
    expect(uploads.complete(id)).toBeNull();
    expect(uploads.refused(id)).toBe(true);
    expect(uploads.list()).toEqual([]);
    // A new put of the id clears it (the next bytes may be right).
    await uploads.put("s1", put("r2", data));
    expect(uploads.refused(id)).toBe(false);
  });

  it("refuses a malformed id or a size above the limit before writing", async () => {
    const uploads = new Uploads({ dir: newDir() });
    expect(await uploads.put("s1", { t: "content.put", req: "r1", id: "sha256:xyz", size: 10, type: "a/b", name: "x" })).toEqual([{ t: "content.gone", req: "r1", id: "sha256:xyz", reason: "too-large" }]);
    expect(await uploads.put("s1", { t: "content.put", req: "r2", id: `sha256:${"a".repeat(64)}`, size: UPLOAD_LIMIT + 1, type: "a/b", name: "x" })).toMatchObject([{ t: "content.gone", reason: "too-large" }]);
  });

  it("whenComplete: ready once every id is in, closed when the session ends first, idle after the wait without a byte", async () => {
    let now = 1_000;
    const uploads = new Uploads({ dir: newDir(), now: () => now });
    const data = randomBytes(8 * KiB);
    await uploads.put("s1", put("r1", data));
    const ready = uploads.whenComplete([idOf(data)], new Promise(() => undefined), 60_000);
    await uploads.chunk("s1", chunk("r1", 0, data));
    expect(await ready).toBe("ready");
    let close!: () => void;
    const closed = new Promise<void>((resolve) => { close = resolve; });
    const other = `sha256:${"b".repeat(64)}`;
    const waiting = uploads.whenComplete([other], closed, 60_000);
    close();
    expect(await waiting).toBe("closed");
    // Idle is counted from when the command started waiting (or the last byte, if later).
    now += 120_000;
    const idle = new Uploads({ dir: newDir() });
    expect(await idle.whenComplete([other], new Promise(() => undefined), 20)).toBe("idle");
  });
});

// ------------------------------------------------------------------------------------------------
// A session holding a `chat.send` with files.

const TOKEN = "t".repeat(32);
const EPOCH = "0123456789abcdef0123456789abcdef";
const LOCAL = { local: true } as const;
const BOT = "6A0B0000-0000-4000-8000-000000000002";

class FakeSocket extends EventEmitter {
  destroyed = false;
  writableLength = 0;
  readonly writes: Uint8Array[] = [];
  write(bytes: Uint8Array): boolean { this.writes.push(bytes); return true; }
  end(): void { /* the session closes itself */ }
  destroy(): void { this.destroyed = true; }
  frames(): Message[] {
    const splitter = new FrameSplitter();
    const out: Message[] = [];
    for (const bytes of this.writes) {
      const split = splitter.push(bytes);
      if (!split.ok) throw new Error(split.detail);
      for (const frame of split.frames) {
        const decoded = decodeFrame(frame, "server", LOCAL);
        if (!decoded.ok) throw new Error(decoded.detail);
        out.push(decoded.message);
      }
    }
    return out;
  }
  feed(message: Message): void {
    if (message.t === "content.chunk") {
      const encoded = encodeChunkFrame(message, "fe", LOCAL);
      if (!encoded.ok) throw new Error(encoded.detail);
      this.emit("data", Buffer.from(packFrame(encoded.bytes)));
      return;
    }
    const encoded = encodeFrame(message, "fe", LOCAL);
    if (!encoded.ok) throw new Error(encoded.detail);
    this.emit("data", Buffer.from(packFrame(encoded.text)));
  }
}

function openSession(uploads: Uploads, options: { uploadIdleMs?: number } = {}) {
  const received: Array<{ cmd: Command; complete: boolean }> = [];
  const log: string[] = [];
  const host = {
    serverId: "server-1", serverName: "Mac", startedAt: 0, minFeVersion: "3.0.0", token: () => TOKEN,
    hub: { attach: () => ({ close() {}, sub: async () => ({ ok: false, reason: "unknown stream" }), ack() {}, history: () => null }), reader: () => null },
    live: { subscribe: () => ({ close() {}, resync() {} }) },
    runtime: {
      receive: async (body: { cmd: Command }) => {
        const files = body.cmd.type === "chat.send" ? body.cmd.files ?? [] : [];
        received.push({ cmd: body.cmd, complete: files.every((file) => uploads.complete(file.id)) });
        return { status: "result", message: { t: "result" } };
      },
    },
    engine: { run: async () => null }, content: null, uploads,
    shell: { attach() {}, detach() {}, answer() {} },
    nextFor: () => ({}), ensureBotStream: async () => false, log: (text: string) => log.push(text),
  } as unknown as SessionHost;
  const socket = new FakeSocket();
  const session = new Session(socket as never, host, { helloTimeoutMs: 60_000, pingAfterMs: 60_000, deadAfterMs: 120_000, ...options });
  socket.feed({ t: "hello", deviceId: "test", feVersion: "3.0.0", protocol: 1, originEpoch: EPOCH, cursors: {}, outbox: [], want: [], token: TOKEN } as never);
  return { socket, session, received, log };
}

/** A quiet window for a "must not happen" check (nothing may arrive in it); never a wait for something that must. */
const wait = (ms = 15) => sleep(ms);
const framesOf = (socket: FakeSocket, type: string) => socket.frames().filter((f) => f.t === type);
const stored = (socket: FakeSocket, have: number) => framesOf(socket, "content.stored").some((f) => (f as { have?: number }).have === have);
const sendCmd = (socket: FakeSocket, n: number, files: UploadedFile[]) => socket.feed({
  t: "cmd", slot: { origin: "test", originEpoch: EPOCH, target: `bot:${BOT}`, n }, floor: n, inc: "logAAAAAAAAA",
  cmd: { type: "chat.send", botId: BOT, text: "the file", files },
} as never);
const fileOf = (data: Uint8Array, name = "a.pdf"): UploadedFile => ({ id: idOf(data), name, size: data.length, type: "application/pdf" });

describe("a session holds a chat.send with files until their bytes are in", () => {
  it("held at once, handed on once after the last chunk", async () => {
    const uploads = new Uploads({ dir: newDir() });
    const { socket, session, received } = openSession(uploads);
    const data = randomBytes(150 * KiB);
    socket.feed(put("r1", data));
    sendCmd(socket, 1, [fileOf(data)]);
    await until(() => framesOf(socket, "held").length > 0 && stored(socket, 0), { what: "held and stored(0)" });
    expect(framesOf(socket, "held")).toHaveLength(1);
    expect(framesOf(socket, "content.stored").find((f) => (f as { have?: number }).have === 0)).toMatchObject({ req: "r1", have: 0 });
    expect(received).toEqual([]);
    for (let at = 0; at < data.length; at += 50 * KiB) {
      const end = Math.min(data.length, at + 50 * KiB);
      socket.feed(chunk("r1", at, data.subarray(at, end)));
      // The server answers only when it tops up the credit, not per chunk; the chunk is in once the store has it.
      // Only then may the not-yet-complete check run (the last chunk completes the file, so it is waited on below).
      if (end < data.length) await until(() => uploads.have(idOf(data), data.length) === end, { what: `the store to have ${end} bytes` });
      if (end < data.length) { await wait(20); expect(received).toEqual([]); }
    }
    await until(() => received.length > 0, { what: "the command handed on" });
    await wait(20); // quiet window: handed on once, not twice
    expect(received).toHaveLength(1);
    expect(received[0]!.complete).toBe(true);
    await until(() => stored(socket, data.length), { what: "stored(size)" });
    expect(framesOf(socket, "content.stored").at(-1)).toMatchObject({ have: data.length });
    session.close();
  });

  it("files already here: no hold", async () => {
    const uploads = new Uploads({ dir: newDir() });
    const data = randomBytes(10 * KiB);
    await uploads.put("x", put("r0", data));
    await uploads.chunk("x", chunk("r0", 0, data));
    const { socket, session, received } = openSession(uploads);
    sendCmd(socket, 1, [fileOf(data)]);
    await until(() => received.length > 0, { what: "the command handed on" });
    expect(framesOf(socket, "held")).toEqual([]);
    expect(received).toHaveLength(1);
    session.close();
  });

  it("the session ends during the hold: nothing is handed on (the outbox sends it again on the next one)", async () => {
    const uploads = new Uploads({ dir: newDir() });
    const { socket, session, received } = openSession(uploads);
    const data = randomBytes(10 * KiB);
    sendCmd(socket, 1, [fileOf(data)]);
    await until(() => framesOf(socket, "held").length > 0, { what: "held" });
    session.close();
    await wait(50); // quiet window: a closed session hands nothing on
    expect(received).toEqual([]);
  });

  it("no byte for the idle wait, or bytes refused: the handler decides (and refuses)", async () => {
    const uploads = new Uploads({ dir: newDir() });
    const { socket, session, received } = openSession(uploads, { uploadIdleMs: 30 });
    const data = randomBytes(10 * KiB);
    sendCmd(socket, 1, [fileOf(data)]);
    await until(() => received.length > 0, { what: "the idle wait to end and the handler to run" });
    expect(received).toHaveLength(1);
    expect(received[0]!.complete).toBe(false);
    session.close();

    const second = openSession(uploads, { uploadIdleMs: 60_000 });
    const other = randomBytes(10 * KiB);
    second.socket.feed(put("r2", other));
    sendCmd(second.socket, 1, [fileOf(other)]);
    await until(() => framesOf(second.socket, "held").length > 0, { what: "held" });
    const wrong = new Uint8Array(other);
    wrong[5]! ^= 1;
    second.socket.feed(chunk("r2", 0, wrong));
    await until(() => framesOf(second.socket, "content.gone").length > 0 && second.received.length > 0, { what: "content.gone and the handler's decision" });
    expect(second.socket.frames().find((f) => f.t === "content.gone")).toMatchObject({ req: "r2", reason: "changed" });
    expect(second.received).toHaveLength(1);
    second.session.close();
  });
});

// ------------------------------------------------------------------------------------------------
// The intent handler and the 2.x core.

describe("chat.send with files: the handler", () => {
  const open: Harness[] = [];
  afterEach(() => { for (const h of open.splice(0)) h.close(); });

  it("applies with the files when they are in (the turn gets their ids and names), refuses when one is missing, refused or of another size", async () => {
    const present = randomBytes(10);
    const store = {
      complete: (id: string) => id === idOf(present) ? { path: "/x", size: present.length } : null,
      refused: (id: string) => id === `sha256:${"c".repeat(64)}`,
    };
    const h = await harness({}, undefined, { uploads: store });
    open.push(h);
    const ok = outcomeOf(await h.send({ type: "chat.send", botId: "B1", text: "", files: [fileOf(present, "talk.mp4")] }));
    expect(ok.kind).toBe("applied");
    await h.settle();
    expect(h.engine.starts[0]).toMatchObject({ send: { files: [{ id: idOf(present), name: "talk.mp4" }] } });
    const missing = outcomeOf(await h.send({ type: "chat.send", botId: "B1", text: "x", files: [{ ...fileOf(present), id: `sha256:${"d".repeat(64)}`, name: "gone.pdf" }] }));
    expect(missing).toMatchObject({ kind: "refused", reason: "invalid", detail: expect.stringMatching(/gone\.pdf did not arrive/) });
    const refused = outcomeOf(await h.send({ type: "chat.send", botId: "B1", text: "x", files: [{ ...fileOf(present), id: `sha256:${"c".repeat(64)}`, name: "bad.pdf" }] }));
    expect(refused).toMatchObject({ kind: "refused", detail: expect.stringMatching(/bad\.pdf was refused: its bytes did not match/) });
    const size = outcomeOf(await h.send({ type: "chat.send", botId: "B1", text: "x", files: [{ ...fileOf(present), size: 99 }] }));
    expect(size).toMatchObject({ kind: "refused", detail: expect.stringMatching(/not the size/) });
  });

  it("refuses files when this server has no upload store", async () => {
    const h = await harness();
    open.push(h);
    const present = randomBytes(10);
    expect(outcomeOf(await h.send({ type: "chat.send", botId: "B1", text: "x", files: [fileOf(present)] }))).toMatchObject({ kind: "refused", reason: "invalid" });
  });
});

describe("the 2.x core keeps chat.send without files", () => {
  const harnesses: CoreHarness[] = [];
  afterEach(async () => { for (const c of harnesses.splice(0)) if (c.child.exitCode === null && c.child.signalCode === null) await c.kill("SIGKILL"); });
  it("refuses a chat.send that names files by hash (only Botling 3's server takes them)", async () => {
    const dir = tempDir("core-files");
    const c = new CoreHarness(dir);
    harnesses.push(c);
    await expect(c.call({ type: "chat.send", botId: MAIN, text: "x", files: [fileOf(randomBytes(4))] })).rejects.toThrow(/Botling 3 server/);
    expect(existsSync(join(dir, "incoming"))).toBe(false);
  });
});

describe("contract: chat.send files", () => {
  it("takes up to 50 files named by sha256, each at most 500 MB, and nothing else", () => {
    const file = fileOf(randomBytes(4));
    expect(Command.safeParse({ type: "chat.send", botId: BOT, text: "x", files: [file] }).success).toBe(true);
    expect(Command.safeParse({ type: "chat.send", botId: BOT, text: "x", files: [] }).success).toBe(false);
    expect(Command.safeParse({ type: "chat.send", botId: BOT, text: "x", files: [{ ...file, id: "md5:abc" }] }).success).toBe(false);
    expect(Command.safeParse({ type: "chat.send", botId: BOT, text: "x", files: [{ ...file, size: UPLOAD_LIMIT + 1 }] }).success).toBe(false);
    expect(Command.safeParse({ type: "chat.send", botId: BOT, text: "x", files: [{ ...file, path: "/etc/passwd" }] }).success).toBe(false);
    expect(Command.safeParse({ type: "chat.send", botId: BOT, text: "x", files: Array.from({ length: 51 }, () => file) }).success).toBe(false);
  });
});

