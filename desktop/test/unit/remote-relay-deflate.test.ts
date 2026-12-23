// permessage-deflate in the relay's own WebSocket server (relay/src/ws-server.ts, RFC 7692): what is agreed, what goes
// out compressed, compressed messages taken in (whole and fragmented), a client without it unchanged, the cap on what a
// compressed message may inflate to, and bad data. Frames are fed to the server by hand and its bytes read back.
import { createHash, randomBytes } from "node:crypto";
import { Duplex } from "node:stream";
import { constants as zlib, deflateRawSync, inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { roomOf } from "../../../relay/src/relay";
import { startRelay, type RelayServer } from "../../../relay/src/server";
import { acceptWebSocket, DEFLATE_MIN_BYTES, negotiateDeflate, type WsConnection } from "../../../relay/src/ws-server";
import { until } from "../helpers";

const TAIL = Buffer.from([0, 0, 0xff, 0xff]);
const pack = (data: Buffer | string): Buffer => deflateRawSync(Buffer.from(data), { finishFlush: zlib.Z_SYNC_FLUSH }).subarray(0, -4);
const unpack = (data: Buffer): string => inflateRawSync(Buffer.concat([data, TAIL]), { finishFlush: zlib.Z_SYNC_FLUSH }).toString("utf8");

/** A masked client frame; `bits` is the whole first byte (FIN, RSV, opcode). */
function clientFrame(bits: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const body = Buffer.from(payload.map((byte, i) => byte ^ mask[i & 3]!));
  let head: Buffer;
  if (payload.length < 126) head = Buffer.from([bits, 0x80 | payload.length]);
  else if (payload.length < 65_536) { head = Buffer.from([bits, 0x80 | 126, 0, 0]); head.writeUInt16BE(payload.length, 2); }
  else { head = Buffer.alloc(10); head[0] = bits; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
  return Buffer.concat([head, mask, body]);
}

/** The server's frames in `bytes`: first byte and payload. */
function frames(bytes: Buffer): Array<{ bits: number; payload: Buffer }> {
  const out: Array<{ bits: number; payload: Buffer }> = [];
  for (let at = 0; at < bytes.length;) {
    let length = bytes[at + 1]!;
    let offset = at + 2;
    if (length === 126) { length = bytes.readUInt16BE(offset); offset += 2; }
    else if (length === 127) { length = Number(bytes.readBigUInt64BE(offset)); offset += 8; }
    out.push({ bits: bytes[at]!, payload: bytes.subarray(offset, offset + length) });
    at = offset + length;
  }
  return out;
}

const open: Duplex[] = [];
afterEach(() => { for (const socket of open.splice(0)) socket.destroy(); });

function session(extensions: string | undefined, maxMessage = 64 * 1024) {
  const written: Buffer[] = [];
  const socket = new Duplex({ read() {}, write(chunk: Buffer, _encoding, done) { written.push(chunk); done(); } });
  open.push(socket);
  const messages: string[] = [];
  let conn!: WsConnection;
  const headers = { upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"), ...(extensions ? { "sec-websocket-extensions": extensions } : {}) };
  expect(acceptWebSocket({ headers }, socket, Buffer.alloc(0), { maxMessage, pingMs: 60_000, idleMs: 120_000, maxBuffered: 8 << 20 },
    (c) => { conn = c; return { message: (text) => messages.push(text), closed: () => undefined }; })).toBe(true);
  const handshake = written.splice(0).map(String).join("");
  const sent = () => frames(Buffer.concat(written));
  return {
    conn, handshake, messages, sent,
    feed: (bits: number, payload: Buffer) => socket.emit("data", clientFrame(bits, payload)),
    /** The close code the server sent, if any. */
    code: () => sent().find((frame) => frame.bits === 0x88)?.payload.readUInt16BE(0),
  };
}

const OFFER = "permessage-deflate; client_max_window_bits";

describe("relay permessage-deflate negotiation", () => {
  const agreed = "permessage-deflate; server_no_context_takeover; client_no_context_takeover";

  it("takes the offers browsers and Node make, never with context takeover", () => {
    for (const offer of ["permessage-deflate", OFFER, "permessage-deflate; client_max_window_bits=15", "x-other, permessage-deflate; server_no_context_takeover; client_no_context_takeover"]) {
      expect(negotiateDeflate(offer), offer).toEqual({ windowBits: 15, header: agreed });
    }
    expect(negotiateDeflate("permessage-deflate; server_max_window_bits=10")).toEqual({ windowBits: 10, header: `${agreed}; server_max_window_bits=10` });
    expect(negotiateDeflate("permessage-deflate; server_max_window_bits=\"12\"")?.windowBits).toBe(12);
  });

  it("passes over an offer it cannot keep to, and takes the next one", () => {
    for (const bad of [undefined, "", "x-webkit-deflate-frame", "permessage-deflate; server_max_window_bits=8", "permessage-deflate; server_max_window_bits",
      "permessage-deflate; server_max_window_bits=16", "permessage-deflate; surprise", "permessage-deflate; client_max_window_bits=99",
      "permessage-deflate; client_no_context_takeover=1", "permessage-deflate; server_no_context_takeover; server_no_context_takeover"]) {
      expect(negotiateDeflate(bad), String(bad)).toBeNull();
    }
    expect(negotiateDeflate("permessage-deflate; server_max_window_bits=8, permessage-deflate")?.header).toBe(agreed);
  });

  it("answers the offer in the handshake, and says nothing without one", () => {
    expect(session(OFFER).handshake).toContain(`\r\nSec-WebSocket-Extensions: ${agreed}\r\n`);
    expect(session(undefined).handshake).not.toContain("Sec-WebSocket-Extensions");
  });
});

describe("relay permessage-deflate frames", () => {
  const big = JSON.stringify({ t: "d", d: "聊天內容 the same words again and again. ".repeat(200) });

  it("compresses a large message, each on its own, and leaves a small one plain", () => {
    const s = session(OFFER);
    const small = "x".repeat(DEFLATE_MIN_BYTES - 1);
    s.conn.send(big);
    s.conn.send(big);
    s.conn.send(small);
    const [first, second, third] = s.sent();
    expect(first!.bits).toBe(0xc1);
    expect(first!.payload.length).toBeLessThan(Buffer.byteLength(big) / 3);
    expect(unpack(first!.payload)).toBe(big);
    // No context takeover: the second is the same bytes, and inflates with nothing before it.
    expect(second!.payload.equals(first!.payload)).toBe(true);
    expect([third!.bits, third!.payload.toString()]).toEqual([0x81, small]);
  });

  it("is unchanged for a client without it", () => {
    const s = session(undefined);
    s.conn.send(big);
    expect(s.sent().map((frame) => [frame.bits, frame.payload.toString()])).toEqual([[0x81, big]]);
    s.feed(0x81, Buffer.from(big));
    expect(s.messages).toEqual([big]);
    s.feed(0xc1, pack("compressed without asking"));
    expect([s.code(), s.messages.length]).toEqual([1002, 1]);
  });

  it("takes compressed and plain messages, and a compressed one in fragments with a ping between them", () => {
    const s = session(OFFER);
    s.feed(0xc1, pack(big));
    s.feed(0x81, Buffer.from("plain"));
    const packed = pack(big);
    s.feed(0x41, packed.subarray(0, 5));
    s.feed(0x89, Buffer.from("hi"));
    s.feed(0x00, Buffer.alloc(0));
    s.feed(0x00, packed.subarray(5, 20));
    s.feed(0x80, packed.subarray(20));
    expect(s.messages).toEqual([big, "plain", big]);
    expect(s.sent()).toEqual([{ bits: 0x8a, payload: Buffer.from("hi") }]);
    // The mark does not carry over to the next message.
    s.feed(0x01, Buffer.from("pl"));
    s.feed(0x80, Buffer.from("ain"));
    expect(s.messages.at(-1)).toBe("plain");
  });

  it("refuses reserved bits where they mean nothing", () => {
    const cases: Array<[string, Array<[number, Buffer]>]> = [
      ["RSV2", [[0xa1, Buffer.from("a")]]],
      ["RSV3", [[0x91, Buffer.from("a")]]],
      ["RSV1 on a continuation", [[0x41, pack("ab")], [0xc0, Buffer.from("c")]]],
      ["RSV1 on a ping", [[0xc9, Buffer.alloc(0)]]],
      ["RSV1 on a close", [[0xc8, Buffer.alloc(0)]]],
    ];
    for (const [name, list] of cases) {
      const s = session(OFFER);
      for (const [bits, payload] of list) s.feed(bits, payload);
      expect([name, s.code(), s.messages]).toEqual([name, 1002, []]);
    }
    const binary = session(OFFER);
    binary.feed(0xc2, pack("a"));
    expect(binary.code()).toBe(1003);
  });

  it("inflates up to the frame limit and not a byte more", () => {
    const max = 64 * 1024;
    const at = session(OFFER, max);
    at.feed(0xc1, pack("a".repeat(max)));
    expect([at.messages[0]?.length, at.code()]).toEqual([max, undefined]);
    for (const size of [max + 1, 16 << 20]) {
      const over = session(OFFER, max);
      const bomb = pack(Buffer.alloc(size, "a"));
      expect(bomb.length).toBeLessThan(max);
      over.feed(0xc1, bomb);
      expect([size, over.code(), over.messages]).toEqual([size, 1009, []]);
    }
    // In fragments too: the cap is on the whole message's inflated size.
    const split = session(OFFER, max);
    const bomb = pack(Buffer.alloc(max + 1, "a"));
    split.feed(0x41, bomb.subarray(0, 10));
    split.feed(0x80, bomb.subarray(10));
    expect([split.code(), split.messages]).toEqual([1009, []]);
  });

  it("counts a fragmented message's bytes together against the limit", () => {
    const s = session(undefined, 64 * 1024);
    s.feed(0x01, Buffer.alloc(40 * 1024, "a"));
    expect(s.code()).toBeUndefined();
    s.feed(0x80, Buffer.alloc(40 * 1024, "a"));
    expect([s.code(), s.messages]).toEqual([1009, []]);
  });

  it("closes on data that does not inflate, and on inflated bytes that are not UTF-8", () => {
    const bad = session(OFFER);
    bad.feed(0xc1, Buffer.from([0xff, 0xff, 0xff, 0xff]));
    expect([bad.code(), bad.messages]).toEqual([1007, []]);
    const latin = session(OFFER);
    latin.feed(0xc1, pack(Buffer.from([0xc3, 0x28])));
    expect([latin.code(), latin.messages]).toEqual([1007, []]);
  });
});

describe("relay permessage-deflate over a real socket", () => {
  const servers: RelayServer[] = [];
  afterEach(async () => { for (const server of servers.splice(0)) await server.close(); });

  it("agrees with Node's WebSocket client and reaches it whole", async () => {
    const key = randomBytes(32).toString("base64url");
    const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOf(key)] });
    servers.push(relay);
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
    const got: Array<Record<string, unknown>> = [];
    const next = () => new Promise<void>((resolve, reject) => {
      ws.addEventListener("message", (event) => { got.push(JSON.parse(String(event.data)) as Record<string, unknown>); resolve(); }, { once: true });
      ws.addEventListener("close", (event) => reject(new Error(`closed ${event.code}`)), { once: true });
    });
    await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
    expect(ws.extensions).toContain("permessage-deflate");
    let answer = next();
    ws.send(JSON.stringify({ t: "desk", v: 1, key }));
    await answer;
    const token = randomBytes(32).toString("base64url");
    ws.send(JSON.stringify({ t: "allow", tokens: [{ h: createHash("sha256").update(token).digest("hex") }] }));
    const phone = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
    const heard: Array<Record<string, unknown>> = [];
    phone.addEventListener("message", (event) => heard.push(JSON.parse(String(event.data)) as Record<string, unknown>));
    await new Promise((resolve, reject) => { phone.addEventListener("open", resolve); phone.addEventListener("error", reject); });
    answer = next();
    phone.send(JSON.stringify({ t: "join", v: 1, room: roomOf(key), token }));
    await answer;
    const peer = got[1]!.peer as string;
    // Large both ways: compressed to the device, and from the device on to the host.
    const big = "聊天內容 the same words again and again. ".repeat(3_000);
    ws.send(JSON.stringify({ t: "to", peer, d: big }));
    await until(() => heard.length === 2, { what: "the large message at the device" });
    expect(heard[1]).toEqual({ t: "d", d: big });
    answer = next();
    phone.send(JSON.stringify({ t: "d", d: big }));
    await answer;
    expect(got[2]).toEqual({ t: "from", peer, d: big });
    phone.close();
    ws.close();
  });
});
