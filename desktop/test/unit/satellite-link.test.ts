// Card R09 (design P): the primary's peer link to a satellite (src/server/satellites/link.ts) and its stored cursor
// (peer-cursors.ts, server.db v21). A real server.db in a temp folder, the link's real Unix-socket dial, and a fake
// satellite on a real socket that speaks through the real codec as a satellite does (R06 answers `sub peer:` with
// bye{closing} until R11 makes the stream, so the stream side is this fake). Each test waits for what it needs (CS-08).
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PEER_READ_MAX_BYTES, PeerReadResult, PeerStatusResult, type Command, type PeerWelcome } from "../../src/contract";
import {
  canonicalJson, decodeWireFrame, encodeResFrames, encodeWireFrame, entryHashInput, FrameSplitter, GENESIS_HASH, packFrame, peerStreamId,
  type Entry, type Message, type MessageOf, type SessionKind,
} from "../../src/protocol";
import { admitHello } from "../../src/server/peer/satellite";
import {
  NO_OFFERS, offersOf, PeerLink, PeerLinkError, SatelliteLinks, sshPeerConnector, type PeerEntrySink, type PeerLinkOptions, type PeerTransport,
} from "../../src/server/satellites/link";
import { SatelliteContentRelay } from "../../src/server/satellites/content-relay";
import { PeerCursorError, PeerCursorStore } from "../../src/server/satellites/peer-cursors";
import { openServerStore, type Db, type ServerStore } from "../../src/server/store";
import { whenEmitted } from "../helpers/wait-d";

const PRIMARY = "srv-11111111-2222-3333-4444-555555555555";
const SATELLITE = "srv-99999999-2222-3333-4444-555555555555";
const STREAM = peerStreamId(PRIMARY);
const PEER: SessionKind = { local: false, peer: { primary: PRIMARY } };
const TOKEN = "T0kenSecret-" + "q".repeat(40);
const LOG_A = "logA-00000001";
const LOG_B = "logB-00000002";
const BUNDLE = `4.0.0+${"a".repeat(64)}`;
const SAT_ID = "sat1";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanups.splice(0).reverse()) await step(); });

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "r09-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A hash-chained peer stream incarnation. */
class Log {
  readonly entries: Entry[] = [];
  constructor(readonly logId: string) {}
  add(n: number): void {
    for (let i = 0; i < n; i += 1) {
      const seq = this.entries.length + 1;
      const content = { stream: STREAM, logId: this.logId, seq, hlc: { ms: seq, c: 0 }, kind: "turn.started", body: { botId: "b1", turnId: `t${seq}`, messageId: `m${seq}` } };
      const prev = seq === 1 ? GENESIS_HASH : this.entries[seq - 2]!.hash;
      this.entries.push({ ...content, hash: sha(entryHashInput(prev, content)) } as Entry);
    }
  }
  prevHash(from: number): string { return from === 1 ? GENESIS_HASH : this.entries[from - 2]!.hash; }
  batch(from: number, to = this.entries.length): MessageOf<"batch"> {
    return { t: "batch", stream: STREAM, logId: this.logId, from, to, prevHash: this.prevHash(from), entries: this.entries.slice(from - 1, to), more: false };
  }
}

const capabilities = (over: Record<string, unknown> = {}) => ({
  engines: [{ engine: "claude", found: true, signedIn: true }, { engine: "codex", found: true, signedIn: false }], contentRead: true, workerStart: 1, approvals: false, ...over,
});
const peerWelcome = (caps: Record<string, unknown> = capabilities()): PeerWelcome =>
  ({ bundle: BUNDLE, folders: [{ id: "work", label: "work", path: "/home/u/work" }], capabilities: caps } as PeerWelcome);
const welcome = (peer: PeerWelcome = peerWelcome()): Message =>
  ({ t: "welcome", serverId: SATELLITE, protocol: { min: 1, max: 1 }, minFeVersion: "3.0.0", rosterDigest: null, servers: [], next: {}, views: {}, peer });

interface Conn {
  readonly socket: Socket;
  readonly got: Message[];
  send(message: Message | object, raw?: boolean): void;
}

/**
 * A satellite on a real Unix socket. By default it welcomes the peer hello, answers `sub` with every entry of the
 * current log after the cursor (from 1 with none), and records every frame it got.
 */
class FakeSatellite extends EventEmitter {
  readonly path: string;
  readonly conns: Conn[] = [];
  readonly hellos: MessageOf<"hello">[] = [];
  log = new Log(LOG_A);
  /** The answer to a hello (a welcome by default). */
  onHello: (hello: MessageOf<"hello">, conn: Conn) => void = (_hello, conn) => conn.send(welcome());
  onSub: (sub: MessageOf<"sub">, conn: Conn) => void = (sub, conn) => {
    const after = sub.cursor && sub.cursor.logId === this.log.logId ? sub.cursor.seq : 0;
    if (this.log.entries.length > after) conn.send(this.log.batch(after + 1));
  };
  onReq: (req: MessageOf<"req">, conn: Conn) => void = () => undefined;
  onAck: (ack: MessageOf<"ack">) => void = () => undefined;
  private readonly server: Server;

  constructor(dir: string) {
    super();
    this.path = join(dir, "sat.sock");
    this.server = createServer((socket) => this.accept(socket));
  }

  listen(): Promise<void> { return new Promise((resolve) => this.server.listen(this.path, resolve)); }
  close(): Promise<void> {
    for (const conn of this.conns) conn.socket.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  frames<T extends Message["t"]>(t: T): Extract<Message, { t: T }>[] {
    return this.conns.flatMap((conn) => conn.got).filter((message): message is Extract<Message, { t: T }> => message.t === t);
  }

  private accept(socket: Socket): void {
    const splitter = new FrameSplitter();
    const conn: Conn = {
      socket, got: [],
      send: (message, raw = false) => {
        if (socket.destroyed) return;
        if (raw) { socket.write(packFrame(JSON.stringify(message))); return; }
        const encoded = encodeWireFrame(message as Message, "server", PEER);
        if (!encoded.ok) throw new Error(`fake satellite cannot send ${(message as Message).t}: ${encoded.detail}`);
        socket.write(packFrame(encoded.text));
      },
    };
    this.conns.push(conn);
    socket.on("error", () => undefined);
    socket.on("close", () => this.emit("progress"));
    socket.on("data", (chunk: Buffer) => {
      const split = splitter.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      if (!split.ok) throw new Error(split.detail);
      for (const frame of split.frames) {
        const decoded = decodeWireFrame(frame, "fe", PEER);
        if (!decoded.ok) throw new Error(`the link sent a frame a satellite refuses: ${decoded.detail}`);
        const message = decoded.message as Message;
        conn.got.push(message);
        if (message.t === "hello") { this.hellos.push(message); this.onHello(message, conn); }
        if (message.t === "sub") this.onSub(message, conn);
        if (message.t === "req") this.onReq(message, conn);
        if (message.t === "ack") this.onAck(message);
        this.emit("progress");
      }
    });
    this.emit("progress");
  }

  until(ready: () => boolean, what: string): Promise<void> { return whenEmitted(this, "progress", ready, { what }); }
}

interface Rig {
  sat: FakeSatellite;
  store: ServerStore;
  reader: Db;
  cursors: PeerCursorStore;
  link: PeerLink;
  logs: string[];
  states: string[];
  reconciled: string[];
  events: EventEmitter;
  applied(): Array<{ logId: string; seq: number; n: number }>;
  make(over?: Partial<PeerLinkOptions>): PeerLink;
}

/** A store, a fake satellite listening, and a link (not started). Sink rows go to `applied`, in the cursor's transaction. */
async function rig(over: Partial<PeerLinkOptions> = {}, dir = tempDir()): Promise<Rig> {
  const sat = new FakeSatellite(dir);
  await sat.listen();
  cleanups.push(() => sat.close());
  const store = await openServerStore(tempDir(), { compaction: false });
  cleanups.push(() => store.close());
  await store.submit((tx) => { tx.exec("CREATE TABLE IF NOT EXISTS applied (satelliteId TEXT, logId TEXT, seq INTEGER)"); });
  const reader = store.openReader();
  cleanups.push(() => reader.close());
  const cursors = new PeerCursorStore({ submit: (command) => store.submit((tx) => command(tx)), now: () => Date.now() });
  const logs: string[] = [];
  const states: string[] = [];
  const reconciled: string[] = [];
  const events = new EventEmitter();
  const sink: PeerEntrySink = {
    apply: (tx, satelliteId, entries) => {
      for (const entry of entries) tx.prepare("INSERT INTO applied (satelliteId, logId, seq) VALUES (?, ?, ?)").run(satelliteId, entry.logId, entry.seq);
    },
    reconcile: (satelliteId, why) => { reconciled.push(`${satelliteId}:${why}`); events.emit("progress"); },
  };
  const make = (more: Partial<PeerLinkOptions> = {}) => {
    const link = new PeerLink({
      satelliteId: SAT_ID, primary: PRIMARY, version: "4.0.0", connect: async () => ({ path: sat.path, token: TOKEN }), cursors, sink, random: () => 0,
      log: (line) => logs.push(line), onStatus: (status) => { states.push(status.state.kind); events.emit("progress"); sat.emit("progress"); },
      ...over, ...more,
    });
    cleanups.push(() => link.stop());
    return link;
  };
  const link = make();
  const applied = () => reader.prepare("SELECT logId, seq, count(*) AS n FROM applied GROUP BY logId, seq ORDER BY logId, seq").all()
    .map((row) => ({ logId: String(row.logId), seq: Number(row.seq), n: Number(row.n) }));
  return { sat, store, reader, cursors, link, logs, states, reconciled, events, applied, make };
}

const seqs = (applied: Array<{ logId: string; seq: number; n: number }>) => applied.map((row) => `${row.logId}#${row.seq}x${row.n}`);

describe("R09: the peer: stream is read from the stored cursor and each entry is written once (CS-11)", () => {
  it("subscribes from null, writes the entries and the cursor, then acks; after a drop it resubscribes from the stored cursor", async () => {
    const r = await rig();
    r.sat.log.add(3);
    r.link.start();
    await r.sat.until(() => r.sat.frames("ack").length === 1, "the first ack");
    expect(r.sat.frames("sub")[0]).toMatchObject({ stream: STREAM, cursor: null });
    expect(r.sat.frames("ack")[0]).toMatchObject({ stream: STREAM, cursor: { logId: LOG_A, seq: 3 } });
    expect(seqs(r.applied())).toEqual([`${LOG_A}#1x1`, `${LOG_A}#2x1`, `${LOG_A}#3x1`]);
    // The satellite adds entries and the connection drops; on the new session it sends everything again (overlap).
    r.sat.log.add(2);
    r.sat.onSub = (_sub, conn) => conn.send(r.sat.log.batch(1));
    r.sat.conns[0]!.socket.destroy();
    await r.sat.until(() => r.sat.frames("ack").length === 2, "the ack on the second session");
    expect(r.sat.conns.length).toBe(2);
    expect(r.sat.conns[1]!.got.find((m) => m.t === "sub")).toMatchObject({ cursor: { logId: LOG_A, seq: 3 } });
    expect(r.sat.frames("ack")[1]).toMatchObject({ cursor: { logId: LOG_A, seq: 5 } });
    expect(seqs(r.applied())).toEqual([1, 2, 3, 4, 5].map((seq) => `${LOG_A}#${seq}x1`));
    // The same batch again on the same session (a replay) changes nothing and is not acked again.
    r.sat.conns[1]!.send(r.sat.log.batch(4));
    r.sat.log.add(1);
    r.sat.conns[1]!.send(r.sat.log.batch(6));
    await r.sat.until(() => r.sat.frames("ack").length === 3, "the ack of entry 6");
    expect(seqs(r.applied())).toEqual([1, 2, 3, 4, 5, 6].map((seq) => `${LOG_A}#${seq}x1`));
    expect(r.sat.conns.length).toBe(2); // the replay was dropped, not a reason to start over
  });

  it("a crash between receiving and writing sends no ack, and the next process reads the entries again (once)", async () => {
    const dir = tempDir();
    const r = await rig({}, dir);
    r.sat.log.add(2);
    let crashes = 0;
    const crashing = r.make({
      satelliteId: SAT_ID,
      sink: { apply: () => { crashes += 1; r.events.emit("progress"); throw new Error("process died inside the write"); } },
    });
    crashing.start();
    await whenEmitted(r.events, "progress", () => crashes >= 1, { what: "the write that fails" });
    await crashing.stop();
    expect(r.sat.frames("ack")).toEqual([]);
    expect(r.applied()).toEqual([]);
    expect(await r.cursors.load(SAT_ID)).toEqual({ cursor: null, retired: [] });
    // The next process: a new link on the same server.db.
    r.link.start();
    await r.sat.until(() => r.sat.frames("ack").length === 1, "the ack after the write");
    expect(r.sat.conns.at(-1)!.got.find((m) => m.t === "sub")).toMatchObject({ cursor: null });
    expect(seqs(r.applied())).toEqual([`${LOG_A}#1x1`, `${LOG_A}#2x1`]);
  });

  it("the ack is sent only once the entries are on disk (read through another connection when the ack arrives)", async () => {
    const r = await rig();
    r.sat.log.add(4);
    const seenAtAck: number[] = [];
    r.sat.onAck = () => { seenAtAck.push(r.applied().length); };
    r.link.start();
    await r.sat.until(() => r.sat.frames("ack").length === 1, "the ack");
    expect(seenAtAck).toEqual([4]);
  });

  it("a batch that skips entries is not written: the link asks again from its cursor", async () => {
    const r = await rig();
    r.sat.log.add(2);
    r.link.start();
    await r.sat.until(() => r.sat.frames("ack").length === 1, "the first ack");
    r.sat.log.add(3);
    r.sat.conns[0]!.send(r.sat.log.batch(5)); // 3 and 4 missing
    await r.sat.until(() => r.sat.frames("sub").length === 2, "the re-sub");
    expect(r.sat.frames("sub")[1]).toMatchObject({ cursor: { logId: LOG_A, seq: 2 } });
    await r.sat.until(() => r.sat.frames("ack").length === 2, "the ack after the re-sub");
    expect(seqs(r.applied())).toEqual([1, 2, 3, 4, 5].map((seq) => `${LOG_A}#${seq}x1`));
  });

  it("a stream whose hashes do not chain stops the link (diverged) instead of writing", async () => {
    const r = await rig();
    r.sat.log.add(2);
    r.link.start();
    await r.sat.until(() => r.sat.frames("ack").length === 1, "the first ack");
    const forged = new Log(LOG_A);
    forged.add(3);
    (forged.entries[1] as { hash: string }).hash = "f".repeat(64);
    r.sat.conns[0]!.send({ ...forged.batch(3), prevHash: "f".repeat(64) });
    await r.link.idle();
    expect(r.link.state).toMatchObject({ kind: "stopped", reason: "diverged" });
    expect(r.applied().length).toBe(2);
  });

  it("review: a batch of another logId with no reset that retires ours stops the link (diverged) instead of a live link that reads nothing", async () => {
    const r = await rig();
    r.sat.log.add(3);
    r.link.start();
    await r.sat.until(() => r.sat.frames("ack").length === 1, "the first ack");
    const other = new Log(LOG_B);
    other.add(2);
    r.sat.conns[0]!.send(other.batch(1));
    await r.link.idle();
    expect(r.link.state).toMatchObject({ kind: "stopped", reason: "diverged" });
    expect(r.sat.frames("ack").length).toBe(1);
    expect(seqs(r.applied())).toEqual([`${LOG_A}#1x1`, `${LOG_A}#2x1`, `${LOG_A}#3x1`]);
    expect(await r.cursors.load(SAT_ID)).toMatchObject({ cursor: { logId: LOG_A, seq: 3 } });
  });

  it("a reset that retires our logId: stored, owner told to reconcile, read again from null; the old logId is never applied again", async () => {
    const r = await rig();
    r.sat.log.add(3);
    r.link.start();
    await r.sat.until(() => r.sat.frames("ack").length === 1, "the first ack");
    const old = r.sat.log;
    r.sat.log = new Log(LOG_B);
    r.sat.log.add(2);
    r.sat.conns[0]!.send({ t: "reset", stream: STREAM, logId: LOG_B, retired: [{ logId: LOG_A, keptSeq: 3 }], reason: "restored" });
    r.sat.conns[0]!.send(old.batch(1)); // the retired logId again, while the link has no cursor: dropped, not written
    await r.sat.until(() => r.sat.frames("ack").length === 2, "the ack of the new logId");
    expect(r.sat.frames("sub")[1]).toMatchObject({ cursor: null });
    expect(r.reconciled).toContain(`${SAT_ID}:reset`);
    // A late batch of the retired logId changes nothing.
    old.add(2);
    r.sat.conns[0]!.send(old.batch(4));
    r.sat.log.add(1);
    r.sat.conns[0]!.send(r.sat.log.batch(3));
    await r.sat.until(() => r.sat.frames("ack").length === 3, "the next ack");
    expect(seqs(r.applied())).toEqual([`${LOG_A}#1x1`, `${LOG_A}#2x1`, `${LOG_A}#3x1`, `${LOG_B}#1x1`, `${LOG_B}#2x1`, `${LOG_B}#3x1`]);
    expect(await r.cursors.load(SAT_ID)).toEqual({ cursor: { logId: LOG_B, seq: 3, hash: r.sat.log.entries[2]!.hash }, retired: [{ logId: LOG_A, keptSeq: 3 }] });
    // A reset that does not retire our logId is not taken.
    r.sat.conns[0]!.send({ t: "reset", stream: STREAM, logId: "logC-00000003", retired: [{ logId: "logZ-00000009", keptSeq: 1 }], reason: "restored" });
    r.sat.log.add(1);
    r.sat.conns[0]!.send(r.sat.log.batch(4));
    await r.sat.until(() => r.sat.frames("ack").length === 4, "the ack after the foreign reset");
    expect(r.sat.frames("sub").length).toBe(2);
    expect(r.sat.conns.length).toBe(1);
  });

  it("the store refuses a write whose expected cursor moved during the await (CS-02), and a reset likewise", async () => {
    const r = await rig();
    const log = new Log(LOG_A);
    log.add(3);
    expect(await r.cursors.commit(SAT_ID, null, log.entries.slice(0, 2), () => undefined)).toMatchObject({ ok: true });
    // Another write moved the cursor after the link read it: the link's write (expected null) is refused, nothing applied.
    let ran = 0;
    expect(await r.cursors.commit(SAT_ID, null, log.entries.slice(0, 2), () => { ran += 1; })).toEqual({ ok: false, why: "the stored position moved" });
    expect(ran).toBe(0);
    const at2 = { logId: LOG_A, seq: 2, hash: log.entries[1]!.hash };
    expect(await r.cursors.commit(SAT_ID, at2, log.entries.slice(1, 3), () => { ran += 1; })).toMatchObject({ ok: false });
    expect(await r.cursors.reset(SAT_ID, null, [{ logId: LOG_A, keptSeq: 2 }])).toBeNull();
    expect(await r.cursors.reset(SAT_ID, at2, [{ logId: LOG_A, keptSeq: 2 }])).toEqual({ cursor: null, retired: [{ logId: LOG_A, keptSeq: 2 }] });
    expect(await r.cursors.commit(SAT_ID, null, log.entries.slice(0, 1), () => { ran += 1; })).toEqual({ ok: false, why: "a retired logId" });
    expect(ran).toBe(0);
  });

  it("a damaged stored cursor stops the link (fail closed) instead of reading from the start", async () => {
    const r = await rig();
    await r.store.submit((tx) => {
      tx.prepare("INSERT INTO satellite_peer_cursors (satelliteId, logId, seq, hash, retired, updatedAt) VALUES (?, ?, ?, ?, ?, ?)").run(SAT_ID, LOG_A, 3, null, "{oops", 1);
    });
    await expect(r.cursors.load(SAT_ID)).rejects.toBeInstanceOf(PeerCursorError);
    r.sat.log.add(2);
    r.link.start();
    await r.link.idle();
    expect(r.link.state).toMatchObject({ kind: "stopped", reason: "store" });
    expect(r.sat.conns.length).toBe(0);
    expect(r.applied()).toEqual([]);
  });
});

describe("R09: requests (req → res / res.part)", () => {
  const read: Command = { type: "peer.content.read", folder: "work", path: "a/b.bin", offset: 0, length: PEER_READ_MAX_BYTES } as Command;

  it("the largest legal read answer (256 KiB as base64, many res.parts) arrives whole (CS-10)", async () => {
    const r = await rig();
    const bytes = Buffer.alloc(PEER_READ_MAX_BYTES, 0xfb);
    r.sat.onReq = (req, conn) => {
      const frames = encodeResFrames({ t: "res", req: req.req, ok: true, result: { data: bytes.toString("base64"), size: bytes.length } }, "server", PEER);
      if (!frames.ok) throw new Error(frames.detail);
      expect(frames.texts.length).toBeGreaterThan(1);
      for (const text of frames.texts) conn.socket.write(packFrame(text));
    };
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    const answer = await r.link.request(read, PeerReadResult);
    expect(answer.size).toBe(PEER_READ_MAX_BYTES);
    expect(Buffer.from(answer.data, "base64").equals(bytes)).toBe(true);
  });

  it("review: a res.part of a request not asked yet is not buffered, so it cannot break that request's answer later", async () => {
    const r = await rig();
    const bytes = Buffer.alloc(PEER_READ_MAX_BYTES, 0x5a);
    let asked = 0;
    r.sat.onReq = (req, conn) => {
      asked += 1;
      if (asked === 1) {
        // A stray first part for the next request id (ids are peer-1, peer-2, …), then this request's answer.
        conn.send({ t: "res.part", req: "peer-2", i: 0, n: 2, text: "{\"stray\":" });
        conn.send({ t: "res", req: req.req, ok: true, result: { items: [] } });
        return;
      }
      const frames = encodeResFrames({ t: "res", req: req.req, ok: true, result: { data: bytes.toString("base64"), size: bytes.length } }, "server", PEER);
      if (!frames.ok) throw new Error(frames.detail);
      for (const text of frames.texts) conn.socket.write(packFrame(text));
    };
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    await r.link.request({ type: "peer.worker.status", keys: ["a".repeat(64)] } as Command, PeerStatusResult);
    expect(r.sat.frames("req").map((m) => m.req)).toEqual(["peer-1"]);
    const answer = await r.link.request(read, PeerReadResult);
    expect(r.sat.frames("req").map((m) => m.req)).toEqual(["peer-1", "peer-2"]);
    expect(Buffer.from(answer.data, "base64").equals(bytes)).toBe(true);
    expect(r.sat.conns.length).toBe(1);
  });

  it("answers outside the result schema are refused; the satellite's refusal keeps its code; one clean line", async () => {
    const r = await rig();
    r.sat.onReq = (req, conn) => {
      if (req.cmd.type === "peer.worker.status") conn.send({ t: "res", req: req.req, ok: true, result: { items: [{ key: "x", state: "running" }] } });
      else conn.send({ t: "res", req: req.req, ok: false, error: { code: "forbidden", message: "no\nsuch\u0007folder" } });
    };
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    await expect(r.link.request({ type: "peer.worker.status", keys: ["a".repeat(64)] } as Command, PeerStatusResult)).rejects.toMatchObject({ kind: "invalid" });
    const refused = await r.link.request(read, PeerReadResult).catch((error: PeerLinkError) => error);
    expect(refused).toMatchObject({ kind: "answer", code: "forbidden" });
    expect((refused as Error).message).not.toMatch(/[\n\u0007]/);
  });

  it("a non-peer command is never sent; no live link is offline; a drop rejects what is in flight as lost", async () => {
    const r = await rig();
    await expect(r.link.request(read, PeerReadResult)).rejects.toMatchObject({ kind: "offline" });
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    await expect(r.link.request({ type: "satellites.list" } as Command, PeerReadResult)).rejects.toMatchObject({ kind: "refused" });
    await expect(r.link.request({ type: "chat.send", botId: "b1", text: "hi" } as never, PeerReadResult)).rejects.toMatchObject({ kind: "refused" });
    expect(r.sat.frames("req")).toEqual([]);
    r.sat.onReq = (_req, conn) => conn.socket.destroy();
    await expect(r.link.request(read, PeerReadResult)).rejects.toMatchObject({ kind: "lost" });
  });

  it("an answer that never comes times out", async () => {
    const r = await rig({ requestTimeoutMs: 50 });
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    await expect(r.link.request(read, PeerReadResult)).rejects.toMatchObject({ kind: "timeout" });
  });
});

describe("R09: the hello, the welcome and what is offered (fail closed)", () => {
  it("says hello as this primary's peer with the token, which appears in no log line, state or error", async () => {
    const r = await rig();
    r.sat.onSub = () => undefined;
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    expect(r.sat.hellos[0]).toMatchObject({ as: "peer", deviceId: PRIMARY, token: TOKEN, outbox: [], want: [STREAM] });
    expect(r.reconciled).toEqual([`${SAT_ID}:linked`]);
    r.sat.conns[0]!.socket.destroy();
    await r.sat.until(() => r.sat.conns.length === 2 && r.link.state.kind === "live", "the second session");
    const status = JSON.stringify(r.link.status());
    expect([...r.logs, status].join("\n")).not.toContain(TOKEN);
    expect(Object.keys(r.link).join(" ")).not.toMatch(/token/i);
  });

  it("offers the declared folders and the engines found and signed in; nothing once the link is down", async () => {
    const r = await rig();
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    expect(r.link.offers()).toEqual({ folders: [{ id: "work", label: "work", path: "/home/u/work" }], engines: ["claude"], contentRead: true, approvals: false });
    await r.link.stop();
    expect(r.link.offers()).toEqual(NO_OFFERS);
  });

  it("a workerStart version this primary does not speak offers nothing, though the link is up", async () => {
    const r = await rig();
    r.sat.onHello = (_hello, conn) => conn.send(welcome(peerWelcome(capabilities({ workerStart: 2 }))));
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    expect(r.link.offers()).toEqual(NO_OFFERS);
    expect(offersOf(null)).toEqual(NO_OFFERS);
  });

  it("a capability this build does not know (the welcome does not decode) stops the link, offered for nothing, no retry loop", async () => {
    const r = await rig();
    r.sat.onHello = (_hello, conn) => conn.send({ ...welcome(), peer: { ...peerWelcome(), capabilities: { ...capabilities(), shell: true } } }, true);
    r.link.start();
    await r.link.idle();
    expect(r.link.state).toMatchObject({ kind: "stopped", reason: "incompatible" });
    expect(r.link.offers()).toEqual(NO_OFFERS);
    expect(r.sat.conns.length).toBe(1);
  });

  it("a link to a primary (the real hello check refuses a peer) ends stopped, not in a retry loop; retry() is the way back", async () => {
    const r = await rig();
    r.sat.onHello = (hello, conn) => {
      const admitted = admitHello(hello, "l".repeat(64), null); // a primary: no satellite gate
      if (admitted.ok) throw new Error("a primary admitted a peer hello");
      conn.send({ t: "bye", reason: admitted.refusal.reason, detail: admitted.refusal.detail });
    };
    r.link.start();
    await r.link.idle();
    expect(r.link.state).toMatchObject({ kind: "stopped", reason: "not-satellite" });
    expect(r.sat.conns.length).toBe(1);
    r.link.start(); // start() does not leave a stop state
    await r.link.idle();
    expect(r.sat.conns.length).toBe(1);
    r.sat.onHello = (_hello, conn) => conn.send(welcome());
    await r.link.retry();
    await r.sat.until(() => r.link.state.kind === "live", "live after retry");
    expect(r.sat.conns.length).toBe(2);
  });

  it("a refused token stops the link; a protocol range without ours stops it; a welcome from this primary itself stops it", async () => {
    const answers: Array<[object, string, boolean]> = [
      [{ t: "bye", reason: "token", detail: "the peer token does not match\u001b[2J" }, "token", false],
      [{ ...welcome(), protocol: { min: 2, max: 3 } }, "incompatible", true],
      [{ ...welcome(), serverId: PRIMARY }, "not-satellite", true],
    ];
    for (const [answer, reason, raw] of answers) {
      const r = await rig();
      r.sat.onHello = (_hello, conn) => conn.send(answer, raw);
      r.link.start();
      await r.link.idle();
      expect(r.link.state).toMatchObject({ kind: "stopped", reason });
      expect(r.sat.conns.length).toBe(1);
      if (r.link.state.kind === "stopped") expect(r.link.state.message).not.toMatch(/\u001b/);
    }
  });

  it("a drop or a closing bye is retried (a new session), not a stop", async () => {
    const r = await rig();
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    r.sat.conns[0]!.send({ t: "bye", reason: "closing" });
    await r.sat.until(() => r.sat.conns.length === 2 && r.link.state.kind === "live", "the next session");
    expect(r.states).toContain("waiting");
  });

  it("a second welcome, or a stream frame before the welcome, ends the session (retried)", async () => {
    const r = await rig();
    r.sat.log.add(1);
    r.sat.onHello = (_hello, conn) => conn.send(r.sat.log.batch(1)); // a batch before any welcome
    r.link.start();
    await r.sat.until(() => r.sat.conns.length >= 2, "a second session after the batch before the welcome");
    expect(r.applied()).toEqual([]);
    r.sat.onHello = (_hello, conn) => conn.send(welcome());
    await r.sat.until(() => r.link.state.kind === "live" && r.sat.frames("ack").length === 1, "live");
    const sessions = r.sat.conns.length;
    r.sat.conns.at(-1)!.send(welcome());
    await r.sat.until(() => r.sat.conns.length === sessions + 1 && r.link.state.kind === "live", "a new session after a second welcome");
  });

  it("no welcome in time ends the session; a quiet live session is pinged", async () => {
    const r = await rig({ welcomeTimeoutMs: 100, pingAfterMs: 150 });
    r.sat.onHello = () => undefined; // never answers
    r.link.start();
    await r.sat.until(() => r.sat.conns.length >= 2, "a new session after the welcome timeout");
    expect(r.logs.join("\n")).toContain("no welcome from the satellite");
    r.sat.onHello = (_hello, conn) => conn.send(welcome());
    r.sat.onSub = () => undefined;
    await r.sat.until(() => r.link.state.kind === "live", "live");
    await r.sat.until(() => r.sat.frames("ping").length >= 1, "a ping on the quiet session");
  });

  it("review: retry() on a link that is waiting returns at once (it only cuts the wait short) and the link comes up", async () => {
    const r = await rig({ random: () => 0.999 });
    let down = true;
    const link = r.make({ connect: async () => { if (down) throw new Error("no forward yet"); return { path: r.sat.path, token: TOKEN }; } });
    link.start();
    await whenEmitted(r.events, "progress", () => link.state.kind === "waiting", { what: "waiting after the failed connect" });
    down = false;
    await link.retry();
    expect(link.state.kind).not.toBe("stopped");
    await r.sat.until(() => link.state.kind === "live", "live after retry");
  }, 10_000);

  it("review: start() while stop() is still ending the old session: stop() returns, one new session comes up (CS-15)", async () => {
    const r = await rig();
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    const stopping = r.link.stop();
    r.link.start();
    await stopping;
    await r.sat.until(() => r.sat.conns.length === 2 && r.link.state.kind === "live", "the new session");
    expect(r.link.state.kind).toBe("live");
  }, 10_000);

  it("review: stop() waits for its own loop only, even when a status callback starts the link again during the stop", async () => {
    const r = await rig();
    let stopping = false;
    let restarted = false;
    const link: PeerLink = r.make({
      onStatus: (status) => {
        // The live session's end inside stop() reports a status; this owner starts the link again right there.
        if (stopping && !restarted && status.state.kind === "live") { restarted = true; link.start(); }
        r.events.emit("progress");
        r.sat.emit("progress");
      },
    });
    link.start();
    await r.sat.until(() => link.state.kind === "live", "live");
    stopping = true;
    await link.stop(); // never waits for the loop the callback began
    expect(restarted).toBe(true);
    await r.sat.until(() => r.sat.conns.length === 2 && link.state.kind === "live", "the restarted session");
  }, 10_000);

  it("stop() during the connector's or the cursor load's await: no session is opened afterwards (CS-02)", async () => {
    for (const where of ["connect", "load"] as const) {
      const r = await rig();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let entered = false;
      const cursors = Object.create(r.cursors) as PeerCursorStore;
      cursors.load = async (id) => { if (where === "load") { entered = true; r.events.emit("progress"); await gate; } return r.cursors.load(id); };
      const link = r.make({
        cursors,
        connect: async () => { if (where === "connect") { entered = true; r.events.emit("progress"); await gate; } return { path: r.sat.path, token: TOKEN }; },
      });
      link.start();
      await whenEmitted(r.events, "progress", () => entered, { what: `the ${where} await` });
      const stopping = link.stop();
      release();
      await stopping;
      expect(link.state, where).toEqual({ kind: "off" });
      expect(r.sat.conns.length, where).toBe(0);
    }
  });
});

describe("R09: the SSH connector and the links of a primary", () => {
  function transport(live: { up: boolean }, during?: () => void) {
    const calls: string[] = [];
    const t: PeerTransport = {
      forward: async (remote) => { calls.push(`forward ${remote}`); during?.(); return "/tmp/fwd.sock"; },
      cancelForward: async (remote) => { calls.push(`cancel ${remote}`); },
      readSecret: async (path) => { calls.push(`read ${path}`); return TOKEN; },
    };
    return { t, calls, live };
  }
  const remote = { socket: "/home/u/.botling/botlingd.sock", token: "/home/u/.botling/peer.token" };

  it("connects only while the master is live, re-checked after the forward (CS-02); a reconnect cancels its old forward first", async () => {
    const down = transport({ up: false });
    await expect(sshPeerConnector(down.t, remote, () => down.live.up)()).rejects.toMatchObject({ kind: "offline" });
    expect(down.calls).toEqual([]);
    const flaky = transport({ up: true });
    const goesDown = transport(flaky.live, () => { flaky.live.up = false; });
    await expect(sshPeerConnector(goesDown.t, remote, () => flaky.live.up)()).rejects.toMatchObject({ kind: "offline" });
    expect(goesDown.calls).toEqual([`forward ${remote.socket}`]); // the token was never read
    const up = transport({ up: true });
    const connect = sshPeerConnector(up.t, remote, () => up.live.up);
    expect(await connect()).toEqual({ path: "/tmp/fwd.sock", token: TOKEN });
    await connect();
    expect(up.calls).toEqual([`forward ${remote.socket}`, `read ${remote.token}`, `cancel ${remote.socket}`, `forward ${remote.socket}`, `read ${remote.token}`]);
  });

  it("SatelliteLinks: one link per satellite, statuses for R15, removal stops it", async () => {
    const r = await rig();
    const links = new SatelliteLinks();
    const made = links.ensure(SAT_ID, () => r.link);
    expect(links.ensure(SAT_ID, () => { throw new Error("made twice"); })).toBe(made);
    await r.sat.until(() => r.link.state.kind === "live", "live");
    expect(links.statuses()).toEqual([expect.objectContaining({ satelliteId: SAT_ID, state: expect.objectContaining({ kind: "live" }), bundle: BUNDLE })]);
    await links.remove(SAT_ID);
    expect(links.get(SAT_ID)).toBeUndefined();
    expect(r.link.state).toEqual({ kind: "off" });
    expect(canonicalJson(links.statuses())).toBe("[]");
  });
});

describe("R18: preview reads over the real peer link (relay: 4 in flight, cancel, head-of-line)", () => {
  const readOf = (read: string, offset: number) =>
    ({ type: "satellites.content.read", satelliteId: SAT_ID, folder: "work", path: "docs/big.pdf", offset, length: PEER_READ_MAX_BYTES, read }) as const;
  const contentReqs = (r: Rig) => r.sat.frames("req").filter((req) => req.cmd.type === "peer.content.read");

  it("while 4 large reads are held and more wait, the peer stream and other requests still flow; a large answer's parts interleave with a batch; cancel frees the slots at once", async () => {
    const r = await rig();
    r.sat.onReq = (req, conn) => {
      if (req.cmd.type === "peer.worker.status") conn.send({ t: "res", req: req.req, ok: true, result: { items: [{ key: "a".repeat(64), state: "unknown" }] } });
      // peer.content.read: held until the test answers it
    };
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    const relay = new SatelliteContentRelay({ link: (id) => (id === SAT_ID ? r.link : undefined), ready: () => true });
    const reads = Array.from({ length: 6 }, (_, i) => relay.read(readOf("pv1", i * PEER_READ_MAX_BYTES)).catch((error: Error) => error));
    await r.sat.until(() => contentReqs(r).length === 4, "4 reads on the link");
    expect(relay.inFlight(SAT_ID)).toBe(4);
    expect(relay.waiting(SAT_ID)).toBe(2);
    // Head-of-line: another request is answered and stream entries are applied while every read slot is held.
    await expect(r.link.request({ type: "peer.worker.status", keys: ["a".repeat(64)] } as Command, PeerStatusResult)).resolves.toMatchObject({ items: [{ state: "unknown" }] });
    r.sat.log.add(2);
    r.sat.conns[0]!.send(r.sat.log.batch(1));
    await r.sat.until(() => r.sat.frames("ack").length >= 1, "the batch acked while reads are held");
    expect(seqs(r.applied())).toEqual([`${LOG_A}#1x1`, `${LOG_A}#2x1`]);
    // The first read's answer (the largest: many res.parts) with a batch frame between its parts.
    const bytes = Buffer.alloc(PEER_READ_MAX_BYTES, 0x25);
    const first = contentReqs(r)[0]!;
    const frames = encodeResFrames({ t: "res", req: first.req, ok: true, result: { data: bytes.toString("base64"), size: 8 * PEER_READ_MAX_BYTES } }, "server", PEER);
    if (!frames.ok) throw new Error(frames.detail);
    expect(frames.texts.length).toBeGreaterThan(1);
    r.sat.log.add(1);
    const socket = r.sat.conns[0]!.socket;
    socket.write(packFrame(frames.texts[0]!));
    r.sat.conns[0]!.send(r.sat.log.batch(3));
    for (const text of frames.texts.slice(1)) socket.write(packFrame(text));
    const answered = await reads[0];
    expect(Buffer.from((answered as PeerReadResult).data, "base64").equals(bytes)).toBe(true);
    await r.sat.until(() => r.applied().length === 3, "the batch between the parts applied");
    // The next waiting read went out in the freed slot.
    await r.sat.until(() => contentReqs(r).length === 5, "the fifth read on the link");
    // Cancel: the in-flight ones are forgotten by the link now, the waiting one never goes out.
    expect(relay.cancel("pv1")).toBe(5);
    expect(relay.inFlight(SAT_ID)).toBe(0);
    expect(r.link.pendingCount()).toBe(0);
    for (const error of await Promise.all(reads.slice(1))) expect(error).toMatchObject({ code: "cancelled" });
    // A late answer to a cancelled read is dropped unbuffered; the link stays up and the next preview reads at once.
    const late = contentReqs(r)[1]!;
    r.sat.conns[0]!.send({ t: "res", req: late.req, ok: true, result: { data: "", size: 0 } });
    const next = relay.read(readOf("pv2", 0));
    await r.sat.until(() => contentReqs(r).length === 6, "the next preview's read on the link");
    const nextReq = contentReqs(r)[5]!;
    r.sat.conns[0]!.send({ t: "res", req: nextReq.req, ok: true, result: { data: Buffer.from("%PDF").toString("base64"), size: 4 } });
    await expect(next).resolves.toEqual({ data: Buffer.from("%PDF").toString("base64"), size: 4 });
    expect(r.link.state.kind).toBe("live");
    expect(r.sat.conns.length).toBe(1);
  });

  it("a request whose signal is already aborted is refused unsent; an abort after sending forgets it", async () => {
    const r = await rig();
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    const aborted = new AbortController();
    aborted.abort();
    const read = { type: "peer.content.read", folder: "work", path: "a.pdf", offset: 0, length: 1 } as Command;
    await expect(r.link.request(read, PeerReadResult, { signal: aborted.signal })).rejects.toMatchObject({ kind: "cancelled" });
    expect(contentReqs(r)).toEqual([]);
    const later = new AbortController();
    const asked = r.link.request(read, PeerReadResult, { signal: later.signal });
    await r.sat.until(() => contentReqs(r).length === 1, "the read sent");
    later.abort();
    await expect(asked).rejects.toMatchObject({ kind: "cancelled" });
    expect(r.link.pendingCount()).toBe(0);
  });

  it("a link that drops fails its in-flight reads (lost → conflict) and refuses new ones at once", async () => {
    const r = await rig();
    r.link.start();
    await r.sat.until(() => r.link.state.kind === "live", "live");
    const relay = new SatelliteContentRelay({ link: () => r.link, ready: () => true });
    const held = relay.read(readOf("pv1", 0)).catch((error: Error) => error);
    await r.sat.until(() => contentReqs(r).length === 1, "the read on the link");
    r.sat.onHello = () => undefined; // the next session never opens
    r.sat.conns[0]!.socket.destroy();
    await expect(held).resolves.toMatchObject({ code: "conflict", message: expect.stringMatching(/closed before it answered/) });
    await r.sat.until(() => r.link.state.kind !== "live", "the link not live");
    await expect(relay.read(readOf("pv1", 0))).rejects.toMatchObject({ code: "conflict", message: /not linked/ });
    expect(relay.inFlight(SAT_ID)).toBe(0);
  });
});
