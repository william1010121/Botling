// Botling 3 wire protocol v1: frames. One plaintext `{t, ...}` JSON message per frame, at most 256 KiB (§5.2).
// On a byte stream (the local socket) each frame is preceded by its length as 4 bytes, big-endian.
// Decoding refuses malformed frames and messages outside the sender's role (§5.4); the caller ends the session
// with the `bye` it is given.
import type { z } from "zod";
import { describeIssues } from "../contract";
import { MESSAGES, RES_PART_CHARS, RES_PARTS_MAX, type Message, type MessageOf } from "./messages";
import { M3_MESSAGES, WIRE_MESSAGES, type WireMessage } from "./messages-m3";
import { knownType, roleRefusal, type Sender, type SessionKind } from "./roles";
import { decodeUnsub } from "./unsub-schema";

/** The most a frame's plaintext may be (§5.2, §20). */
export const FRAME_LIMIT = 256 * 1024;

export type FrameRefusal = "too-large" | "malformed" | "role" | "unsupported";
export type Decoded = { ok: true; message: Message } | { ok: false; reason: FrameRefusal; detail: string; bye: Message & { t: "bye" } };
/** A frame read with every registry (MESSAGES + rows). */
export type WireDecoded = { ok: true; message: WireMessage } | { ok: false; reason: FrameRefusal; detail: string; bye: Message & { t: "bye" } };
export type Encoded = { ok: true; text: string } | { ok: false; reason: FrameRefusal; detail: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function refuse(reason: FrameRefusal, detail: string): Extract<Decoded, { ok: false }> {
  const byeReason = reason === "unsupported" ? "role" : reason;
  return { ok: false, reason, detail: detail.slice(0, 500), bye: { t: "bye", reason: byeReason, detail: detail.slice(0, 500) } };
}

type Registry = "m2" | "wire";

function check(value: unknown, sender: Sender, session: SessionKind, registry: Registry): WireDecoded {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refuse("malformed", "a frame is a JSON object");
  const t = (value as { t?: unknown }).t;
  if (typeof t !== "string" || !t) return refuse("malformed", "a frame names its message in t");
  const role = roleRefusal(t, sender, session);
  if (role) return refuse(knownType(t) ? "role" : "malformed", role);
  const known = registry === "wire" ? Object.hasOwn(WIRE_MESSAGES, t) : Object.hasOwn(MESSAGES, t);
  if (!known) return refuse("unsupported", Object.hasOwn(M3_MESSAGES, t) ? `"${t}" is an M3 message (decodeWireFrame)` : `"${t}" is not supported by this version`);
  if (t === "cmd" && sender === "fe" && (value as { scope?: unknown }).scope !== undefined) return refuse("role", "a front end does not state a command's scope");
  if (t === "unsub") {
    const message = decodeUnsub(value);
    if (message !== undefined) return { ok: true, message };
    // The Zod issues below preserve the existing malformed detail and bye.
  }
  const parsed = (WIRE_MESSAGES as Record<string, z.ZodType>)[t]!.safeParse(value);
  if (!parsed.success) return refuse("malformed", `${t}: ${describeIssues(parsed.error)}`);
  return { ok: true, message: parsed.data as WireMessage };
}

/** Checks a parsed value as a core message `sender` may send on this session (`rows`: unsupported). */
export function checkMessage(value: unknown, sender: Sender, session: SessionKind): Decoded {
  return check(value, sender, session, "m2") as Decoded;
}

/** Checks a parsed value as a message of any registry (`MESSAGES` + `rows`) `sender` may send on this session. */
export function checkWireMessage(value: unknown, sender: Sender, session: SessionKind): WireDecoded {
  return check(value, sender, session, "wire");
}

function decode(frame: string | Uint8Array, sender: Sender, session: SessionKind, registry: Registry): WireDecoded {
  let text: string;
  if (typeof frame === "string") {
    // A UTF-16 unit is at most 3 UTF-8 bytes: only measure when it could be over.
    if (frame.length * 3 > FRAME_LIMIT && encoder.encode(frame).length > FRAME_LIMIT) return refuse("too-large", `a frame is at most ${FRAME_LIMIT} bytes`);
    text = frame;
  } else {
    if (frame.length > FRAME_LIMIT) return refuse("too-large", `a frame is at most ${FRAME_LIMIT} bytes`);
    try { text = decoder.decode(frame); } catch { return refuse("malformed", "a frame is UTF-8 text"); }
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { return refuse("malformed", "a frame is JSON"); }
  return check(value, sender, session, registry);
}

/** Decodes one frame (its UTF-8 bytes or text) sent by `sender`. */
export function decodeFrame(frame: string | Uint8Array, sender: Sender, session: SessionKind): Decoded {
  return decode(frame, sender, session, "m2") as Decoded;
}

/** Decodes one frame sent by `sender` as a message of any registry (`MESSAGES` + `rows`). */
export function decodeWireFrame(frame: string | Uint8Array, sender: Sender, session: SessionKind): WireDecoded {
  return decode(frame, sender, session, "wire");
}

function encode(message: WireMessage, sender: Sender, session: SessionKind, registry: Registry): Encoded {
  const checked = check(message, sender, session, registry);
  if (!checked.ok) return { ok: false, reason: checked.reason, detail: checked.detail };
  let text: string;
  try { text = JSON.stringify(checked.message); } catch (error) { return { ok: false, reason: "malformed", detail: String(error) }; }
  if (encoder.encode(text).length > FRAME_LIMIT) return { ok: false, reason: "too-large", detail: `a frame is at most ${FRAME_LIMIT} bytes` };
  return { ok: true, text };
}

/** Encodes a message `sender` may send on this session; refuses one that is malformed, outside the role or too large. */
export function encodeFrame(message: Message, sender: Sender, session: SessionKind): Encoded {
  return encode(message, sender, session, "m2");
}

/** Encodes a message of any registry (`MESSAGES` + `rows`), with the same checks as `encodeFrame`. */
export function encodeWireFrame(message: WireMessage, sender: Sender, session: SessionKind): Encoded {
  return encode(message, sender, session, "wire");
}

/**
 * A `res` as text frames: the one frame when it fits, else its JSON cut into `res.part` frames (in order).
 */
export function encodeResFrames(message: MessageOf<"res">, sender: Sender, session: SessionKind): { ok: true; texts: string[] } | { ok: false; reason: FrameRefusal; detail: string } {
  const checked = checkMessage(message, sender, session);
  if (!checked.ok) return { ok: false, reason: checked.reason, detail: checked.detail };
  let text: string;
  try { text = JSON.stringify(checked.message); } catch (error) { return { ok: false, reason: "malformed", detail: String(error) }; }
  const fits = text.length * 3 <= FRAME_LIMIT || (text.length <= FRAME_LIMIT && encoder.encode(text).length <= FRAME_LIMIT);
  if (fits) return { ok: true, texts: [text] };
  const n = Math.ceil(text.length / RES_PART_CHARS);
  if (n > RES_PARTS_MAX) return { ok: false, reason: "too-large", detail: `a res is at most ${RES_PARTS_MAX} parts of ${RES_PART_CHARS} characters (this one is ${text.length})` };
  const texts: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const part = encodeFrame({ t: "res.part", req: message.req, i, n, text: text.slice(i * RES_PART_CHARS, (i + 1) * RES_PART_CHARS) }, sender, session);
    if (!part.ok) return part;
    texts.push(part.text);
  }
  return { ok: true, texts };
}

// One connection can buffer at most as much response text as the largest valid single response.
const MAX_REASSEMBLED_RES_CHARS = RES_PARTS_MAX * RES_PART_CHARS;

/** Joins the `res.part`s of answers back into their `res` (one `req` at a time each; parts in order). */
export class ResAssembler {
  private readonly open = new Map<string, { n: number; texts: string[]; chars: number }>();
  private bufferedChars = 0;

  push(part: MessageOf<"res.part">, session: SessionKind): { ok: true; message: MessageOf<"res"> | null } | { ok: false; detail: string } {
    const held = this.open.get(part.req) ?? { n: part.n, texts: [], chars: 0 };
    if (held.n !== part.n || part.i !== held.texts.length) {
      this.drop(part.req);
      return { ok: false, detail: `res.part ${part.i + 1}/${part.n} of ${part.req} out of order` };
    }
    if (this.bufferedChars + part.text.length > MAX_REASSEMBLED_RES_CHARS) {
      this.drop(part.req);
      return { ok: false, detail: "res.part exceeds the connection's response buffer limit" };
    }
    held.texts.push(part.text);
    if (held.texts.length < held.n) {
      held.chars += part.text.length;
      this.bufferedChars += part.text.length;
      this.open.set(part.req, held);
      return { ok: true, message: null };
    }
    this.drop(part.req);
    let value: unknown;
    try { value = JSON.parse(held.texts.join("")); } catch { return { ok: false, detail: `the parts of ${part.req} are not JSON` }; }
    const checked = checkMessage(value, "server", session);
    if (!checked.ok) return { ok: false, detail: `the parts of ${part.req}: ${checked.detail}` };
    if (checked.message.t !== "res" || checked.message.req !== part.req) return { ok: false, detail: `the parts of ${part.req} are not its res` };
    return { ok: true, message: checked.message };
  }

  /** Forgets the parts of `req` (its request ended), or all of them. */
  drop(req?: string): void {
    if (req === undefined) {
      this.open.clear();
      this.bufferedChars = 0;
      return;
    }
    const held = this.open.get(req);
    if (!held) return;
    this.bufferedChars -= held.chars;
    this.open.delete(req);
  }

  get pending(): number { return this.open.size; }
}

/** A frame (its text or UTF-8 bytes) with its 4-byte big-endian length in front, for a byte stream. */
export function packFrame(frame: string | Uint8Array): Uint8Array {
  const body = typeof frame === "string" ? encoder.encode(frame) : frame;
  if (body.length > FRAME_LIMIT) throw new RangeError(`a frame is at most ${FRAME_LIMIT} bytes`);
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(body, 4);
  return out;
}

/** Cuts a byte stream into frames. `push` returns the complete frames so far (their bytes, for `decodeFrame`). */
export class FrameSplitter {
  private buffer = new Uint8Array(0);
  private failed: string | null = null;

  push(chunk: Uint8Array): { ok: true; frames: Uint8Array[] } | { ok: false; detail: string } {
    if (this.failed) return { ok: false, detail: this.failed };
    const joined = new Uint8Array(this.buffer.length + chunk.length);
    joined.set(this.buffer, 0);
    joined.set(chunk, this.buffer.length);
    const frames: Uint8Array[] = [];
    let at = 0;
    while (joined.length - at >= 4) {
      const length = new DataView(joined.buffer, joined.byteOffset + at, 4).getUint32(0, false);
      if (length > FRAME_LIMIT) {
        this.failed = `a frame is at most ${FRAME_LIMIT} bytes`;
        this.buffer = new Uint8Array(0);
        return { ok: false, detail: this.failed };
      }
      if (joined.length - at - 4 < length) break;
      frames.push(joined.slice(at + 4, at + 4 + length));
      at += 4 + length;
    }
    this.buffer = joined.slice(at);
    return { ok: true, frames };
  }

  /** Bytes waiting for the rest of a frame. */
  get pending(): number {
    return this.buffer.length;
  }
}
