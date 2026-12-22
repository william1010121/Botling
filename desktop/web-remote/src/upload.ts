// Remote v1 page (docs/remote-v1.md): one picture sent to the host in pieces. `upload.begin` says how much the host
// already has, so a dropped line or a reload goes on from there. One piece is out at a time and its size follows the
// speed (about 2.4 s of sending each, the wait for the answer not counted), so pings, running text and other calls are
// never stuck behind more than one piece, and no more than 10 a second go out (the relay allows a connection 20 messages
// a second).
import type { CallError, CallResult } from "./client";

export const CHUNK_MIN = 4 * 1024;
export const CHUNK_FIRST = 16 * 1024;
export const CHUNK_MAX = 96 * 1024;
/** How long one piece should take to send, the line's latency aside. */
const CHUNK_MS = 2_400;
const BETWEEN_MS = 100;

export interface Caller {
  readonly connState: string;
  call<T = unknown>(op: string, args?: unknown): Promise<CallResult<T>>;
}

export interface Uploadable { id: string; botId: string; size: number; sha256: string; mime: string; data: ArrayBuffer }

interface State { received: number; done: boolean }

/** Errors that are about the line or the moment, not about this picture: tried again. */
const TRANSIENT = new Set(["offline", "timeout", "busy", "unconfirmed", "unavailable", "internal", "upload_missing"]);
export const transient = (error: CallError): boolean => TRANSIENT.has(error.code);

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

/**
 * How large the next piece is, from how long the last one took and the shortest answer seen (`latency`): dividing by the
 * whole round trip would shrink the piece to the minimum on a slow far line, which then mostly waits. At most two thirds
 * of a round trip is taken for latency, so a latency read too high cannot make the pieces run away.
 */
export function nextChunk(size: number, sent: number, ms: number, latency = 0): number {
  const fits = sent / Math.max(ms - latency, ms / 3, 1) * CHUNK_MS;
  return Math.round(Math.min(CHUNK_MAX, size * 2, Math.max(CHUNK_MIN, fits)));
}

export interface UploadOptions {
  /** The piece size the last upload ended with (kept across pictures and retries). */
  chunk: number;
  onProgress(received: number): void;
  /** False: stop (the picture was removed, the host too). */
  wanted(): boolean;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

/** Null `error`: the host has it whole. `chunk`: the piece size to go on with. */
export async function upload(conn: Caller, picture: Uploadable, options: UploadOptions): Promise<{ error: CallError | null; chunk: number }> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let chunk = options.chunk;
  const stopped = { error: { code: "offline", message: "" }, chunk };
  if (conn.connState !== "live") return stopped;
  const { id: uploadId, botId, size, sha256, mime } = picture;
  const asked = now();
  const begun = await conn.call<State>("upload.begin", { botId, uploadId, size, sha256, mime });
  if (!begun.ok) return { error: begun.error, chunk };
  // Nearly nothing is sent with it, so it is about the line's latency.
  let latency = now() - asked;
  let { received, done } = begun.result;
  let stuck = 0;
  while (!done) {
    if (!options.wanted() || conn.connState !== "live") return { ...stopped, chunk };
    options.onProgress(received);
    const piece = new Uint8Array(picture.data, received, Math.min(chunk, size - received));
    const started = now();
    const answer = await conn.call<State>("upload.chunk", { uploadId, offset: received, data: base64(piece) });
    // A line that dropped mid-piece: smaller ones from here.
    if (!answer.ok) return { error: answer.error, chunk: Math.max(CHUNK_MIN, Math.round(chunk / 2)) };
    const took = now() - started;
    // A host that makes no headway is left alone for now rather than sent the same piece for ever.
    stuck = answer.result.received > received || answer.result.done ? 0 : stuck + 1;
    if (stuck > 2) return { error: { code: "internal", message: "The computer is not taking the picture." }, chunk };
    ({ received, done } = answer.result);
    latency = Math.min(latency, took);
    chunk = nextChunk(chunk, piece.length, took, latency);
    if (!done && took < BETWEEN_MS) await wait(BETWEEN_MS - took);
  }
  options.onProgress(size);
  return { error: null, chunk };
}
