// A small RFC 6455 WebSocket server for the relay (text frames only), so the relay needs no package: browsers and Node
// 22+ (global WebSocket) are the clients. Frames from a client must be masked; a binary frame (1003), a message over
// `maxMessage` bytes (1009), bad UTF-8 or bad compressed data (1007) or a protocol error (1002) closes the connection.
// Compression: permessage-deflate (RFC 7692) when the client offers it, always with no context takeover both ways, so
// each message is compressed on its own: no zlib state is kept per connection, and one message's contents never change
// the size of another. A compressed message is inflated with its output capped at `maxMessage`. Messages under
// `DEFLATE_MIN_BYTES` go out plain.
// Liveness: a ping goes out after `pingMs` without a frame from the client (browsers and Node answer pings on their own),
// and a connection silent for `idleMs` is dropped, so half-open sockets do not hold rooms or peers. Backpressure: a client
// that does not read, with more than `maxBuffered` bytes waiting, is dropped rather than buffered without bound.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { constants as zlib, deflateRawSync, inflateRawSync } from "node:zlib";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const KEY = /^[A-Za-z0-9+/]{22}==$/;
/**
 * Smaller messages are not compressed: under 1 KiB it saves at most about 400 bytes, and the frames that carry a device
 * token (`paired`) and the running text's small pieces are under it.
 */
export const DEFLATE_MIN_BYTES = 1024;
/** The empty stored block a sync flush ends with: left off on the wire, put back to inflate. */
const TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);

/** What was agreed: the window the server compresses with, and the answer's header value. */
export interface Deflate { windowBits: number; header: string }

/**
 * The first `permessage-deflate` offer this server can take (RFC 7692 section 5), or null: no compression, and the
 * connection is as before. An offer with an unknown, repeated or bad parameter is passed over. Both no-context-takeover
 * parameters are always answered; `client_max_window_bits` is not (any window inflates here).
 */
export function negotiateDeflate(header: string | string[] | undefined): Deflate | null {
  const offers = (Array.isArray(header) ? header.join(",") : header ?? "").split(",");
  next: for (const offer of offers) {
    const [name, ...params] = offer.split(";").map((part) => part.trim());
    if (name !== "permessage-deflate") continue;
    let windowBits = 15;
    let limited = false;
    const seen = new Set<string>();
    for (const param of params) {
      const at = param.indexOf("=");
      const key = (at < 0 ? param : param.slice(0, at)).trim();
      const value = at < 0 ? null : param.slice(at + 1).trim().replace(/^"(.*)"$/, "$1");
      if (seen.has(key)) continue next;
      seen.add(key);
      const bits = value !== null && /^(?:[89]|1[0-5])$/.test(value) ? Number(value) : null;
      if (key === "server_no_context_takeover" || key === "client_no_context_takeover") {
        if (value !== null) continue next;
      } else if (key === "client_max_window_bits") {
        if (value !== null && bits === null) continue next;
      } else if (key === "server_max_window_bits") {
        // zlib has no 8-bit window for raw deflate.
        if (bits === null || bits === 8) continue next;
        windowBits = bits;
        limited = true;
      } else continue next;
    }
    return { windowBits, header: `permessage-deflate; server_no_context_takeover; client_no_context_takeover${limited ? `; server_max_window_bits=${windowBits}` : ""}` };
  }
  return null;
}

export interface WsConnection {
  send(text: string): void;
  close(code: number, reason: string): void;
}
export interface WsHandlers {
  message(text: string): void;
  closed(): void;
}

export interface WsLimits { maxMessage: number; pingMs: number; idleMs: number; maxBuffered: number }

/** Writes the 101 answer and starts reading frames; false (and nothing written) when the request is not a WebSocket upgrade. */
export function acceptWebSocket(req: Pick<IncomingMessage, "headers">, socket: Duplex, head: Buffer, limits: WsLimits, attach: (conn: WsConnection) => WsHandlers): boolean {
  const key = req.headers["sec-websocket-key"];
  if (String(req.headers.upgrade ?? "").toLowerCase() !== "websocket" || req.headers["sec-websocket-version"] !== "13" || typeof key !== "string" || !KEY.test(key)) return false;
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  const deflate = negotiateDeflate(req.headers["sec-websocket-extensions"]);
  const extensions = deflate ? `Sec-WebSocket-Extensions: ${deflate.header}\r\n` : "";
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${extensions}\r\n`);
  new WsSession(socket, limits, attach, head, deflate);
  return true;
}

class WsSession implements WsConnection {
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  /** A message has begun and its last frame has not come; `compressed`: its first frame said so (RSV1). */
  private inMessage = false;
  private compressed = false;
  private state: "open" | "closing" | "closed" = "open";
  private readonly handlers: WsHandlers;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private readonly maxMessage: number;
  private heardAt = Date.now();
  private readonly beat: ReturnType<typeof setInterval>;

  constructor(private readonly socket: Duplex, private readonly limits: WsLimits, attach: (conn: WsConnection) => WsHandlers, head: Buffer, private readonly deflate: Deflate | null) {
    this.maxMessage = limits.maxMessage;
    this.handlers = attach(this);
    socket.on("data", (chunk: Buffer) => { this.heardAt = Date.now(); this.onData(chunk); });
    socket.on("close", () => this.finish());
    socket.on("error", () => { this.finish(); socket.destroy(); });
    this.beat = setInterval(() => this.heartbeat(), Math.max(50, Math.min(limits.pingMs, limits.idleMs) / 2));
    this.beat.unref?.();
    if (head.length) this.onData(head);
  }

  private heartbeat(): void {
    if (this.state !== "open") return;
    const silent = Date.now() - this.heardAt;
    if (silent >= this.limits.idleMs) { this.drop(); return; }
    if (silent >= this.limits.pingMs) this.write(frame(0x9, Buffer.alloc(0)));
  }

  /** Ends the connection without a closing handshake (the peer is gone or not reading). */
  private drop(): void {
    this.socket.destroy();
    this.finish();
  }

  private write(data: Buffer): void {
    if (this.socket.writableLength + data.length > this.limits.maxBuffered) { this.drop(); return; }
    this.socket.write(data);
  }

  send(text: string): void {
    if (this.state !== "open") return;
    const plain = Buffer.from(text, "utf8");
    if (this.deflate && plain.length >= DEFLATE_MIN_BYTES) {
      const packed = deflateRawSync(plain, { windowBits: this.deflate.windowBits, finishFlush: zlib.Z_SYNC_FLUSH }).subarray(0, -TAIL.length);
      if (packed.length < plain.length) { this.write(frame(0x1, packed, true)); return; }
    }
    this.write(frame(0x1, plain));
  }

  close(code: number, reason: string): void {
    if (this.state !== "open") return;
    this.state = "closing";
    const body = Buffer.alloc(2 + Buffer.byteLength(reason.slice(0, 120)));
    body.writeUInt16BE(code, 0);
    body.write(reason.slice(0, 120), 2, "utf8");
    this.socket.write(frame(0x8, body));
    this.socket.end();
    const timer = setTimeout(() => this.socket.destroy(), 2_000);
    timer.unref?.();
    this.finish();
  }

  private finish(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    clearInterval(this.beat);
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.handlers.closed();
  }

  private onData(chunk: Buffer): void {
    if (this.state !== "open") return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      if (this.state !== "open") return;
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      // RSV1 marks a compressed message: only when agreed, and only on its first frame.
      const rsv1 = (b0 & 0x40) !== 0;
      if ((b0 & 0x30) !== 0 || (rsv1 && (!this.deflate || (opcode !== 0x1 && opcode !== 0x2)))) return this.close(1002, "unexpected reserved bit");
      if ((b1 & 0x80) === 0) return this.close(1002, "client frames must be masked");
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessage)) return this.close(1009, "too large");
        length = Number(big);
        offset = 10;
      }
      if (length > this.maxMessage) return this.close(1009, "too large");
      if (this.buffer.length < offset + 4 + length) return;
      const mask = this.buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i & 3]!;
      this.buffer = this.buffer.subarray(offset + 4 + length);
      this.onFrame(fin, opcode, payload, rsv1);
    }
  }

  private onFrame(fin: boolean, opcode: number, payload: Buffer, rsv1: boolean): void {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) return this.close(1002, "bad control frame");
      if (opcode === 0x8) { this.close(1000, "bye"); return; }
      if (opcode === 0x9) { this.write(frame(0xa, payload)); return; }
      if (opcode === 0xa) return;
      return this.close(1002, "unknown opcode");
    }
    if (opcode === 0x2) return this.close(1003, "text frames only");
    if (opcode === 0x1) {
      if (this.inMessage) return this.close(1002, "new message inside a fragmented one");
      this.inMessage = true;
      this.compressed = rsv1;
    } else if (opcode === 0x0) {
      if (!this.inMessage) return this.close(1002, "continuation without a start");
    } else return this.close(1002, "unknown opcode");
    this.fragmentBytes += payload.length;
    if (this.fragmentBytes > this.maxMessage) return this.close(1009, "too large");
    // Empty fragments are not kept: they count no bytes, so keeping them would have no bound.
    if (payload.length) this.fragments.push(payload);
    if (!fin) return;
    let whole = this.fragments.length === 1 ? this.fragments[0]! : Buffer.concat(this.fragments);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.inMessage = false;
    if (this.compressed) {
      try {
        whole = inflateRawSync(Buffer.concat([whole, TAIL]), { finishFlush: zlib.Z_SYNC_FLUSH, maxOutputLength: this.maxMessage });
      } catch (error) {
        // zlib stops as soon as the output passes the cap, so a small frame cannot expand without bound.
        if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") return this.close(1009, "too large");
        return this.close(1007, "bad compressed data");
      }
    }
    let text: string;
    try { text = this.decoder.decode(whole); } catch { return this.close(1007, "bad utf-8"); }
    this.handlers.message(text);
  }
}

function frame(opcode: number, payload: Buffer, compressed = false): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(length), 2);
  }
  if (compressed) header[0]! |= 0x40;
  return Buffer.concat([header, payload]);
}
