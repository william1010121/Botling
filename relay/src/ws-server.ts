// A small RFC 6455 WebSocket server for the relay (text frames only, no extensions), so the relay needs no package:
// browsers and Node 22+ (global WebSocket) are the clients. Frames from a client must be masked; a binary frame (1003),
// a message over `maxMessage` bytes (1009), bad UTF-8 (1007) or a protocol error (1002) closes the connection.
// Liveness: a ping goes out after `pingMs` without a frame from the client (browsers and Node answer pings on their own),
// and a connection silent for `idleMs` is dropped, so half-open sockets do not hold rooms or peers. Backpressure: a client
// that does not read, with more than `maxBuffered` bytes waiting, is dropped rather than buffered without bound.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const KEY = /^[A-Za-z0-9+/]{22}==$/;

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
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  new WsSession(socket, limits, attach, head);
  return true;
}

class WsSession implements WsConnection {
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  private state: "open" | "closing" | "closed" = "open";
  private readonly handlers: WsHandlers;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private readonly maxMessage: number;
  private heardAt = Date.now();
  private readonly beat: ReturnType<typeof setInterval>;

  constructor(private readonly socket: Duplex, private readonly limits: WsLimits, attach: (conn: WsConnection) => WsHandlers, head: Buffer) {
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
    this.write(frame(0x1, Buffer.from(text, "utf8")));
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
      if ((b0 & 0x70) !== 0) return this.close(1002, "no extensions");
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
      this.onFrame(fin, opcode, payload);
    }
  }

  private onFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) return this.close(1002, "bad control frame");
      if (opcode === 0x8) { this.close(1000, "bye"); return; }
      if (opcode === 0x9) { this.write(frame(0xa, payload)); return; }
      if (opcode === 0xa) return;
      return this.close(1002, "unknown opcode");
    }
    if (opcode === 0x2) return this.close(1003, "text frames only");
    if (opcode === 0x1) {
      if (this.fragments.length) return this.close(1002, "new message inside a fragmented one");
    } else if (opcode === 0x0) {
      if (!this.fragments.length) return this.close(1002, "continuation without a start");
    } else return this.close(1002, "unknown opcode");
    this.fragmentBytes += payload.length;
    if (this.fragmentBytes > this.maxMessage) return this.close(1009, "too large");
    this.fragments.push(payload);
    if (!fin) return;
    const whole = this.fragments.length === 1 ? this.fragments[0]! : Buffer.concat(this.fragments);
    this.fragments = [];
    this.fragmentBytes = 0;
    let text: string;
    try { text = this.decoder.decode(whole); } catch { return this.close(1007, "bad utf-8"); }
    this.handlers.message(text);
  }
}

function frame(opcode: number, payload: Buffer): Buffer {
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
  return Buffer.concat([header, payload]);
}
