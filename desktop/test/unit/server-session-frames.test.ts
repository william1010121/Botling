// botlingd never tries to write a frame over the protocol's limit without saying so (M1 demo bugs 1 and 3): a `req`'s
// answer too large for one frame (plugins.web: every web part's source, ~2 MB) goes as `res.part`s the front end joins;
// an answer that cannot be sent at all is answered with an error naming its command; any other frame over the limit is
// refused before it reaches the socket, and the log names it, its reason and what it was for.
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BotSnapView, decodeFrame, encodeFrame, encodeResFrames, FRAME_LIMIT, FrameSplitter,
  packFrame, RES_PART_CHARS, ResAssembler, type Message, type MessageOf,
} from "../../src/protocol";
import { ensureStream, LogHub, readStream, retireStream } from "../../src/server/log";
import { message, quickStore } from "./server-log-helpers";
import { whenEmitted } from "../helpers/wait-d";
import { Session, type SessionHost } from "../../src/server/session/session";

const TOKEN = "t".repeat(32);
const EPOCH = "0123456789abcdef0123456789abcdef";
const LOCAL = { local: true } as const;

/** A socket as Session uses it: what it writes is cut back into frames here. */
class FakeSocket extends EventEmitter {
  destroyed = false;
  writableLength = 0;
  writableNeedDrain = false;
  readonly writes: Uint8Array[] = [];
  write(bytes: Uint8Array): boolean { this.writes.push(bytes); this.emit("wrote"); return true; }
  end(): void { /* the session closes itself */ }
  destroy(): void { this.destroyed = true; }
  /** Raw length-prefixed frames written so far, before decoding. */
  rawFrames(): Uint8Array[] {
    const splitter = new FrameSplitter();
    const out: Uint8Array[] = [];
    for (const chunk of this.writes) {
      const split = splitter.push(chunk);
      if (!split.ok) throw new Error(split.detail);
      for (const frame of split.frames) {
        expect(frame.length).toBeLessThanOrEqual(FRAME_LIMIT);
        out.push(frame);
      }
    }
    return out;
  }
  /** Every frame written so far, decoded as a front end would (no role or size check skipped). */
  frames(): Message[] {
    return this.rawFrames().map((frame) => {
      const decoded = decodeFrame(frame, "server", LOCAL);
      if (!decoded.ok) throw new Error(decoded.detail);
      return decoded.message;
    });
  }
  /** Resolves once `ready()` holds, checked after every write (the answer is on the wire, not "10 ms later"). */
  until(ready: () => boolean, what: string): Promise<void> { return whenEmitted(this, "wrote", ready, { what }); }
  feed(message: Message): void {
    const encoded = encodeFrame(message, "fe", LOCAL);
    if (!encoded.ok) throw new Error(encoded.detail);
    this.emit("data", Buffer.from(packFrame(encoded.text)));
  }
}

let hubSend: ((message: Message) => void) | null = null;
function open(run: (cmd: { type: string }) => Promise<unknown>, extra: Partial<SessionHost> = {}): { socket: FakeSocket; session: Session; log: string[] } {
  const log: string[] = [];
  const host = {
    serverId: "server-1", serverName: "Mac", startedAt: 0, minFeVersion: "3.0.0", token: () => TOKEN,
    hub: { attach: (send: (message: Message) => void) => { hubSend = send; return { close() {}, sub: async () => ({ ok: false, reason: "unknown stream" }), ack() {}, history: () => null }; }, reader: () => null },
    live: { subscribe: () => ({ close() {}, resync() {} }) },
    runtime: {}, engine: { run }, content: null,
    shell: { attach() {}, detach() {}, answer() {} },
    nextFor: () => ({}), ensureBotStream: async () => false, log: (text: string) => log.push(text),
    ...extra,
  } as unknown as SessionHost;
  const socket = new FakeSocket();
  const session = new Session(socket as never, host, { helloTimeoutMs: 60_000, pingAfterMs: 60_000, deadAfterMs: 120_000 });
  socket.feed({ t: "hello", deviceId: "test", feVersion: "3.0.0", protocol: 1, originEpoch: EPOCH, cursors: {}, outbox: [], want: [], token: TOKEN } as never);
  return { socket, session, log };
}

/** A plugins.web answer the size the demo's library made (~1.9 MB of web part sources). */
function bigSpecs(): { specs: Array<{ name: string; source: string }> } {
  return { specs: Array.from({ length: 12 }, (_, i) => ({ name: `plugin-${i}`, source: `/* ${i} */ ${"console.log(\"é\\n\");".repeat(9_000)}` })) };
}

describe("the welcome", () => {
  it("says this server takes a phone's uploads with chat.send", async () => {
    const { socket, session } = open(async () => null);
    await socket.until(() => socket.frames().some((frame) => frame.t === "welcome"), "the welcome");
    expect(socket.frames().find((frame) => frame.t === "welcome")).toMatchObject({ views: { uploads: 1, pluginWebByRef: 1, clipboardFiles: 1, modelPictures: 1, engineUpdates: 1 } });
    session.close();
  });
});

describe("plugins.web for a front end that has not taken the last answer", () => {
  it("is not made or queued until the socket drains; other requests are answered meanwhile", async () => {
    const asked: string[] = [];
    const { socket, session } = open(async (cmd) => { asked.push(cmd.type); return cmd.type === "plugins.web" ? { ...bigSpecs(), n: asked.length } : {}; });
    const answered = (req: string) => socket.frames().some((frame) => (frame.t === "res" || frame.t === "res.part") && frame.req === req);
    socket.writableNeedDrain = true;
    socket.feed({ t: "req", req: "w1", cmd: { type: "plugins.web" } } as never);
    await socket.until(() => answered("w1"), "the first answer");
    socket.feed({ t: "req", req: "w2", cmd: { type: "plugins.web" } } as never);
    socket.feed({ t: "req", req: "w3", cmd: { type: "plugins.web" } } as never);
    socket.feed({ t: "req", req: "o1", cmd: { type: "settings.get" } } as never);
    await socket.until(() => answered("o1"), "another request's answer");
    // Everything already queued has run: an ask that did not wait would have reached the engine by now.
    await new Promise((resolve) => setImmediate(resolve));
    expect(asked).toEqual(["plugins.web", "settings.get"]);
    expect(answered("w2")).toBe(false);
    socket.emit("drain");
    await socket.until(() => answered("w2"), "the second answer");
    expect(asked).toEqual(["plugins.web", "settings.get", "plugins.web"]);
    expect(answered("w3")).toBe(false);
    // A session that ends lets the rest go: nothing more is made for it.
    session.close();
    socket.emit("close");
    await new Promise((resolve) => setImmediate(resolve));
    expect(asked).toHaveLength(3);
    expect(socket.listenerCount("drain")).toBe(0);
  });
});

describe("a waits.view that fails", () => {
  // The window keeps its last rows on a failed read and says nothing, so the server's log is where it shows.
  it("is logged once while it keeps failing the same way, and again after a success", async () => {
    let fails = true;
    const { socket, session, log } = open(async () => { if (fails) throw new TypeError("no rows\nfor you"); return { waits: [] }; });
    const ask = async (req: string) => {
      socket.feed({ t: "req", req, cmd: { type: "waits.view", botId: "6A0B1C2D-0000-0000-0000-000000000001" } } as never);
      await socket.until(() => socket.frames().some((frame) => frame.t === "res" && frame.req === req), `the answer to ${req}`);
    };
    const line = "waits.view failed (internal): no rows for you";
    await ask("v1");
    await ask("v2");
    expect(log).toEqual([line]);
    fails = false;
    await ask("v3");
    fails = true;
    await ask("v4");
    expect(log).toEqual([line, line]);
    session.close();
  });
});

describe("a req answer over the frame limit", () => {
  it("goes as res.parts the front end joins into the very answer (plugins.web as the demo had it)", async () => {
    const result = bigSpecs();
    expect(JSON.stringify(result).length).toBeGreaterThan(FRAME_LIMIT * 4);
    const { socket, session, log } = open(async () => result);
    socket.feed({ t: "req", req: "r7", cmd: { type: "plugins.web" } } as never);
    await socket.until(() => socket.frames().some((frame) => frame.t === "res.part"), "the res.parts"); // every part goes out in one synchronous loop
    const frames = socket.frames().filter((frame) => frame.t !== "welcome");
    expect(frames.length).toBeGreaterThan(4);
    expect(frames.every((frame) => frame.t === "res.part")).toBe(true);
    const parts = new ResAssembler();
    let joined: MessageOf<"res"> | null = null;
    for (const part of frames as MessageOf<"res.part">[]) {
      const step = parts.push(part, LOCAL);
      if (!step.ok) throw new Error(step.detail);
      joined = step.message ?? joined;
    }
    expect(joined).toEqual({ t: "res", req: "r7", ok: true, result });
    expect(log.filter((line) => line.includes("cannot send"))).toEqual([]);
    session.close();
  });

  it("an answer that cannot be sent at all is answered with an error naming the command, and logged with it", async () => {
    const { socket, session, log } = open(async () => ({ value: 1n })); // a BigInt: not JSON
    socket.feed({ t: "req", req: "r8", cmd: { type: "plugins.web" } } as never);
    await socket.until(() => socket.frames().some((frame) => frame.t === "res"), "the error res");
    const res = socket.frames().find((frame) => frame.t === "res") as MessageOf<"res"> | undefined;
    expect(res).toMatchObject({ req: "r8", ok: false, error: { code: "internal", message: expect.stringContaining("plugins.web") } });
    expect(log.some((line) => /cannot send res \(plugins\.web\)/.test(line))).toBe(true);
    session.close();
  });
});

describe("slot.result: the result the owner kept for a slot too large for its cmd.applied (N2)", () => {
  const slot = { origin: "test", originEpoch: EPOCH, target: "srv:server-1", n: 4 };
  function keptHost(found: { found: true; result: unknown } | { found: false }) {
    const asked: unknown[] = [];
    const runs: string[] = [];
    const opened = open(async (cmd) => { runs.push(cmd.type); return null; }, { runtime: { keptResult: async (s: unknown) => { asked.push(s); return found; } } as never });
    return { ...opened, asked, runs };
  }
  const resOf = (socket: FakeSocket, req: string) => {
    const frames = socket.frames().filter((frame) => frame.t === "res" || frame.t === "res.part");
    const parts = new ResAssembler();
    for (const frame of frames) {
      if (frame.t === "res" && frame.req === req) return frame;
      if (frame.t === "res.part" && frame.req === req) { const step = parts.push(frame, LOCAL); if (!step.ok) throw new Error(step.detail); if (step.message) return step.message; }
    }
    return undefined;
  };

  it("answers the session's own slot with the kept result, as res.parts when large; the engine is not asked", async () => {
    const result = bigSpecs();
    const { socket, session, asked, runs } = keptHost({ found: true, result });
    socket.feed({ t: "req", req: "k1", cmd: { type: "slot.result", slot } } as never);
    await socket.until(() => resOf(socket, "k1") !== undefined, "the answer to k1");
    expect(resOf(socket, "k1")).toEqual({ t: "res", req: "k1", ok: true, result });
    expect(asked).toEqual([slot]);
    expect(runs).toEqual([]);
    session.close();
  });

  it("refuses another origin's slot without looking it up", async () => {
    const { socket, session, asked } = keptHost({ found: true, result: { secret: 1 } });
    socket.feed({ t: "req", req: "k2", cmd: { type: "slot.result", slot: { ...slot, origin: "desktop" } } } as never);
    await socket.until(() => resOf(socket, "k2") !== undefined, "the answer to k2");
    expect(resOf(socket, "k2")).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(asked).toEqual([]);
    session.close();
  });

  it("a slot whose result is no longer kept is answered not_found", async () => {
    const { socket, session } = keptHost({ found: false });
    socket.feed({ t: "req", req: "k3", cmd: { type: "slot.result", slot } } as never);
    await socket.until(() => resOf(socket, "k3") !== undefined, "the answer to k3");
    expect(resOf(socket, "k3")).toMatchObject({ ok: false, error: { code: "not_found" } });
    session.close();
  });
});

describe("subscription frames", () => {
  const stream = "bot:alpha";
  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

  it("sends a bounded snap for 47 large open cards, then pushes new entries", async () => {
    const store = quickStore();
    const hub = new LogHub(store);
    const { socket, session } = open(async () => null, { hub });
    try {
      const settings = JSON.stringify({ note: "x".repeat(8_950) });
      const cards = Array.from({ length: 47 }, (_, i) => {
        const text = "卡\n".repeat(1_000);
        const body = JSON.stringify({ text });
        const bytes = i === 46 ? 5_178 : 5_167;
        return JSON.stringify({ text: text + "x".repeat(bytes - Buffer.byteLength(body)) });
      });
      expect(Buffer.byteLength(settings)).toBe(8_961);
      expect(cards.reduce((sum, body) => sum + Buffer.byteLength(body), 0)).toBe(242_860);
      await store.submit((db) => {
        ensureStream(db, stream);
        db.prepare("INSERT INTO bots (botId, settings) VALUES ('alpha', ?)").run(settings);
        const insert = db.prepare("INSERT INTO cards (botId, cardId, rev, state, body) VALUES ('alpha', ?, ?, 'open', ?)");
        cards.forEach((body, i) => insert.run(`c${i}`, i, body));
      });
      const first = message("m1", "字\n".repeat(2_300));
      await hub.append(stream, [{ kind: "message.added", body: { botId: "alpha", message: first } }]);
      socket.feed({ t: "sub", stream, cursor: null });
      await nextTurn();
      const snap = socket.frames().find((frame) => frame.t === "snap");
      expect(snap).toMatchObject({ stream, seq: 1, view: { messages: [first], bot: { settings: JSON.parse(settings) } } });
      expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThan(FRAME_LIMIT);
      const view = snap!.view as { cards: Array<{ cardId: string; rev: number; state: string; body: unknown }> };
      const full = { ...snap, view: { ...snap!.view, cards: cards.map((body, rev) => ({ cardId: `c${rev}`, rev, state: "open", body: JSON.parse(body) })) } };
      expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(FRAME_LIMIT);
      expect(view.cards).toHaveLength(47);
      expect(view.cards.some((card) => card.body === null)).toBe(true);
      expect(store.db.prepare("SELECT body FROM cards WHERE botId = 'alpha' ORDER BY rev").all().map((row) => row.body)).toEqual(cards);
      await hub.append(stream, [{ kind: "message.added", body: { botId: "alpha", message: message("m2") } }]);
      expect(socket.frames().at(-1)).toMatchObject({ t: "batch", stream, from: 2, to: 2 });
    } finally {
      session.close();
      hub.close();
      await store.close();
    }
  });

  it("subscribes with 501 open cards and keeps pushing new entries", async () => {
    const store = quickStore();
    const hub = new LogHub(store);
    const { socket, session } = open(async () => null, { hub });
    try {
      await store.submit((db) => {
        ensureStream(db, stream);
        const insert = db.prepare("INSERT INTO cards (botId, cardId, rev, state, body) VALUES ('alpha', ?, ?, 'open', 'null')");
        for (let rev = 0; rev < 501; rev++) insert.run(`c${rev}`, rev);
      });
      const first = message("m1");
      await hub.append(stream, [{ kind: "message.added", body: { botId: "alpha", message: first } }]);
      socket.feed({ t: "sub", stream, cursor: null });
      await expect.poll(() => socket.frames().at(-1)?.t).toBe("snap");
      const snap = socket.frames().at(-1);
      if (snap?.t !== "snap") throw new Error("missing snap");
      expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(FRAME_LIMIT);
      const view = BotSnapView.parse(snap.view);
      expect(view.messages).toEqual([first]);
      expect(view.cards.map(({ cardId }) => cardId)).toEqual(Array.from({ length: 500 }, (_, rev) => `c${rev}`));
      await hub.append(stream, [{ kind: "message.added", body: { botId: "alpha", message: message("m2") } }]);
      expect(socket.frames().at(-1)).toMatchObject({ t: "batch", stream, from: 2, to: 2 });
    } finally {
      session.close();
      hub.close();
      await store.close();
    }
  });

  it("reads back a truncated card intact through a real chunked history RPC", async () => {
    const store = quickStore();
    const hub = new LogHub(store);
    const { socket, session, log } = open(async () => null, { hub });
    try {
      const card = {
        ...message("large-card", "\u0001字\n".repeat(133_333) + "字", "bot"),
        choices: [{ label: "Yes", detail: null, recommended: false, action: null }],
      };
      const anchor = message("anchor");
      await store.submit((db) => {
        ensureStream(db, stream);
        db.prepare("INSERT INTO cards (botId, cardId, rev, state, body) VALUES ('alpha', ?, 1, 'open', ?)").run(card.id, JSON.stringify(card));
        const insert = db.prepare("INSERT INTO messages (botId, msgId, rev, seq, body) VALUES ('alpha', ?, ?, ?, ?)");
        insert.run(card.id, 1, 1, JSON.stringify(card));
        insert.run(anchor.id, 2, 2, JSON.stringify(anchor));
      });
      socket.feed({ t: "sub", stream, cursor: null });
      await nextTurn();
      const snap = socket.frames().find((frame) => frame.t === "snap");
      if (!snap) throw new Error("missing snap");
      expect(BotSnapView.parse(snap.view)).toMatchObject({
        cards: [{ cardId: card.id, rev: 1, state: "open", body: null }], messages: [anchor], history: { hasMore: true, older: 1 },
      });

      const before = socket.writes.length;
      socket.feed({ t: "history", req: "read-card", stream, before: anchor.id });
      const parts = socket.frames().slice(before);
      expect(parts.length).toBeGreaterThan(1);
      const assembler = new ResAssembler();
      const replies = parts.flatMap((part) => {
        if (part.t !== "res.part") throw new Error(`unexpected history frame ${part.t}`);
        const step = assembler.push(part, LOCAL);
        if (!step.ok) throw new Error(step.detail);
        return step.message ? [step.message] : [];
      });
      expect(replies).toEqual([{ t: "res", req: "read-card", ok: true, result: {
        t: "history.page", req: "read-card", stream, logId: snap.logId, messages: [card], hasMore: false, older: 0,
      } }]);
      expect(assembler.pending).toBe(0);
      expect(log.filter((line) => line.includes("cannot send"))).toEqual([]);
    } finally {
      session.close();
      hub.close();
      await store.close();
    }
  });

  it("reports an unusable subscription without ending the session and accepts a later sub", async () => {
    const store = quickStore();
    const hub = new LogHub(store);
    const { socket, session, log } = open(async () => null, { hub });
    try {
      await store.submit((db) => {
        ensureStream(db, stream);
        // Read-model rows can outgrow the normal entry limit, for example after an import.
        const body = JSON.stringify(message("m1", "字\n".repeat(80_000)));
        db.prepare("INSERT INTO messages (botId, msgId, rev, seq, body) VALUES ('alpha', 'm1', 1, 1, ?)").run(body);
      });
      socket.feed({ t: "sub", stream, cursor: null });
      await nextTurn();
      expect(socket.frames().map((frame) => frame.t)).toEqual(["welcome", "sub.error"]);
      expect(socket.frames().at(-1)).toEqual({ t: "sub.error", stream, code: "too_large" });
      expect(log).toContainEqual(expect.stringContaining("a frame is at most"));
      expect(session.isOpen).toBe(true);
      await store.submit((db) => db.prepare("DELETE FROM messages WHERE botId = 'alpha'").run());
      socket.feed({ t: "sub", stream, cursor: null });
      await nextTurn();
      expect(socket.frames().at(-1)).toMatchObject({ t: "snap", stream });
      socket.feed({ t: "sub", stream: "bot:absent", cursor: null });
      await nextTurn();
      expect(socket.frames().at(-1)).toEqual({ t: "sub.error", stream: "bot:absent", code: "not_found" });
      const old = readStream(store.db, stream)!.logId;
      await store.submit((db) => {
        retireStream(db, stream, "rewind");
        db.prepare("INSERT INTO messages (botId, msgId, rev, seq, body) VALUES ('alpha', 'm2', 1, 1, ?)")
          .run(JSON.stringify(message("m2", "字\n".repeat(80_000))));
      });
      // The same failure during an already-followed stream's reset is scoped to that subscriber too.
      hub.retiredUnder([[stream, old]]);
      expect(socket.frames().slice(-2)).toMatchObject([{ t: "reset", stream }, { t: "sub.error", stream, code: "too_large" }]);
      expect(session.isOpen).toBe(true);
    } finally {
      session.close();
      hub.close();
      await store.close();
    }
  });
});

describe("any other frame over the limit", () => {
  it("is never written: send says false and the log names the frame, what it was for and why", () => {
    const { socket, session, log } = open(async () => null);
    const before = socket.writes.length;
    const huge = "x".repeat(FRAME_LIMIT + 1);
    const snap = { t: "snap", stream: "bot:6A0B0000-0000-4000-8000-000000000002", logId: "logAAAAAAAAA", seq: 1, hash: "a".repeat(64), view: { huge } } as unknown as Message;
    expect(session.send(snap, "bot:6A0B0000-0000-4000-8000-000000000002")).toBe(false);
    expect(socket.writes.length).toBe(before);
    expect(log).toEqual([expect.stringMatching(/^session: cannot send snap \(bot:6A0B[^)]*\): .*(at most 262144 bytes|malformed)/)]);
    session.close();
  });
});

// M1 demo bug 3: no server → front end frame over the limit is ever attempted silently.
describe("no frame over the limit is attempted silently", () => {
  it("a log batch over the limit from the hub is not written; the log names it, its stream and why", async () => {
    const { socket, session, log } = open(async () => null);
    await socket.until(() => socket.frames().some((frame) => frame.t === "welcome"), "the welcome");
    const before = socket.writes.length;
    const stream = "bot:6A0B0000-0000-4000-8000-000000000002";
    const body = { botId: "6A0B0000-0000-4000-8000-000000000002", message: { id: "m1", role: "bot", text: "y".repeat(FRAME_LIMIT), time: new Date(0).toISOString() } };
    const batch = { t: "batch", stream, logId: "logAAAAAAAAA", from: 1, to: 1, prevHash: "0".repeat(64), more: false,
      entries: [{ logId: "logAAAAAAAAA", seq: 1, hash: "b".repeat(64), kind: "message.added", body, at: 0 }] } as unknown as Message;
    expect(hubSend).not.toBeNull();
    expect(() => hubSend!(batch)).toThrow("cannot send log frame");
    expect(socket.writes.length).toBe(before);
    expect(log).toEqual([expect.stringMatching(new RegExp(`^session: cannot send batch \\(${stream}\\): .+`))]);
    session.close();
  });

  it("only Session.write writes frames to a socket in botlingd (so every frame passes its checks)", () => {
    const root = join(__dirname, "..", "..", "src", "server");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith(".ts")) files.push(path);
      }
    };
    walk(root);
    const uses = files.flatMap((file) => readFileSync(file, "utf8").split("\n").map((text, i) => ({ file: file.slice(root.length + 1), line: i + 1, text })))
      .filter(({ text }) => /packFrame\(|socket\.(write|end)\([^)]/.test(text) && !text.trim().startsWith("//") && !text.includes("import "));
    expect(uses.map(({ file, text }) => `${file}: ${text.trim()}`)).toEqual([
      "session/session.ts: packed = frames.map((frame) => packFrame(frame));",
      "session/session.ts: for (const frame of packed) this.socket.write(frame);",
    ]);
  });
});

describe("encodeResFrames / ResAssembler", () => {
  it("keep a small answer in one frame, cut a big one into parts that each fit, and refuse parts out of order", () => {
    const small = encodeResFrames({ t: "res", req: "a", ok: true, result: { x: 1 } }, "server", LOCAL);
    expect(small).toMatchObject({ ok: true, texts: [expect.any(String)] });
    // Escapes make the JSON longer than its characters: every part still fits a frame.
    const text = "\u0001\"\\".repeat(RES_PART_CHARS);
    const big = encodeResFrames({ t: "res", req: "b", ok: true, result: { text } }, "server", LOCAL);
    if (!big.ok) throw new Error(big.detail);
    expect(big.texts.length).toBeGreaterThan(1);
    for (const part of big.texts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(FRAME_LIMIT);
    const parts = big.texts.map((part) => JSON.parse(part) as MessageOf<"res.part">);
    const joiner = new ResAssembler();
    expect(joiner.push(parts[1], LOCAL)).toMatchObject({ ok: false });
    let done: MessageOf<"res"> | null = null;
    for (const part of parts) { const step = joiner.push(part, LOCAL); if (!step.ok) throw new Error(step.detail); done = step.message ?? done; }
    expect(done).toEqual({ t: "res", req: "b", ok: true, result: { text } });
    expect(joiner.pending).toBe(0);
  });
});

describe("M4-43 (D67): bye{unsettled} names the slot on cmd/cancel failures", () => {
  const slot = { origin: "test", originEpoch: EPOCH, target: "bot:b1" as const, n: 1 };

  it("carries slot when cmd handling throws", async () => {
    const { socket, session } = open(async () => null, {
      runtime: { receive: async () => { throw new Error("store write failed"); } } as unknown as SessionHost["runtime"],
    });
    socket.feed({ t: "cmd", slot, floor: 1, inc: "inc-0000001", cmd: { type: "chat.send", botId: "b1", text: "hi" } });
    await socket.until(() => socket.frames().some((frame) => frame.t === "bye"), "the bye");
    const bye = socket.frames().find((f) => f.t === "bye") as MessageOf<"bye"> | undefined;
    expect(bye).toMatchObject({ t: "bye", reason: "unsettled", slot });
    session.close();
  });

  it("carries slot when cmd is dropped (D58)", async () => {
    const { socket, session } = open(async () => null, {
      runtime: { receive: async () => ({ status: "dropped" }) } as unknown as SessionHost["runtime"],
    });
    socket.feed({ t: "cmd", slot, floor: 1, inc: "inc-0000001", cmd: { type: "chat.send", botId: "b1", text: "hi" } });
    await socket.until(() => socket.frames().some((frame) => frame.t === "bye"), "the bye");
    const bye = socket.frames().find((f) => f.t === "bye") as MessageOf<"bye"> | undefined;
    expect(bye).toMatchObject({ t: "bye", reason: "unsettled", slot });
    session.close();
  });

  it("carries slot when cancel cannot be settled", async () => {
    const { socket, session } = open(async () => null, {
      runtime: { slots: { cancel: async () => { throw new Error("cancel store error"); } } } as unknown as SessionHost["runtime"],
    });
    socket.feed({ t: "cancel", slot });
    await socket.until(() => socket.frames().some((frame) => frame.t === "bye"), "the bye");
    const bye = socket.frames().find((f) => f.t === "bye") as MessageOf<"bye"> | undefined;
    expect(bye).toMatchObject({ t: "bye", reason: "unsettled", slot });
    session.close();
  });
});
