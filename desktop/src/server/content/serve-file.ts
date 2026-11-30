// How the server serves one local file to a reader: the headers, the byte ranges of a response (1.x `bytes=` rules),
// a streaming preview response, and Botling 3's pinned content files (checked against their stat signature or chunk
// hashes). Node only, no Electron: the Electron shell (main/preview-response.ts, main-v3/content-protocol.ts)
// re-exports these names, and the daemon's plugin reads (content/plugin-read.ts) call them directly.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { PREVIEW_CSP, PREVIEW_TYPES } from "../../contract/preview-policy";
import { CONTENT_CHUNK_BYTES, type MessageOf } from "../../protocol";

type ContentFile = MessageOf<"content.file">;
type GoneReason = MessageOf<"content.gone">["reason"];

/** How a file is served when it is not a preview card's: its type, its page policy, and whether a symlink is followed. */
/** `html`: rewrites an HTML page before it is sent (whole, never in byte ranges), e.g. the report theme. */
export interface ServeOptions { type?: string; csp?: string; follow?: boolean; html?: (text: string) => string }

/**
 * The headers of a served file: its type (with `charset=utf-8` when a text type's first 64 KiB decode as UTF-8,
 * tolerating only a cut-off trailing code point), its page policy, no sniffing, no caching, byte ranges.
 */
export async function fileHeaders(handle: FileHandle, size: number, type: string, csp?: string): Promise<Headers> {
  let contentType = type;
  if ((/^text\//.test(type) || ['application/javascript','application/json','image/svg+xml'].includes(type))) {
    const bytes = Buffer.alloc(Math.min(size, 65536)); const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    try { new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0, bytesRead), {stream:bytesRead < size}); contentType += '; charset=utf-8'; } catch { /* use the page's own encoding */ }
  }
  return new Headers({'Content-Type':contentType,'Content-Security-Policy':csp ?? PREVIEW_CSP,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Accept-Ranges':'bytes'});
}

/**
 * The byte-range part of a file response (one `bytes=` range, as 1.x): 200 with the whole file, 206 with
 * `Content-Range`, or 416 with `bytes *\/size`. `body(start, end)` (inclusive) is called only when bytes are sent: not
 * for HEAD, an empty file or a 416. Shared by the preview and chat origins and Botling 3's content protocol.
 */
export function rangedResponse(request: Request, size: number, headers: Headers, body: (start: number, end: number) => ReadableStream<Uint8Array>): Response {
  let start=0,end=size-1,status=200;
  const range=request.headers.get('range');
  if (range) {
    const match=/^bytes=(\d*)-(\d*)$/.exec(range);
    let valid=!!match && !!(match[1] || match[2]) && size>0;
    if (valid && match) {
      if (!match[1]) {const suffix=Number(match[2]); valid=Number.isSafeInteger(suffix)&&suffix>0; start=Math.max(0,size-suffix);}
      else {start=Number(match[1]);end=match[2]?Number(match[2]):size-1;valid=Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start<size&&end>=start;end=Math.min(end,size-1);}
    }
    if (!valid) {headers.set('Content-Range',`bytes */${size}`);headers.set('Content-Length','0');return new Response(null,{status:416,headers});}
    status=206; headers.set('Content-Range',`bytes ${start}-${end}/${size}`);
  }
  headers.set('Content-Length',String(Math.max(0,end-start+1)));
  if (request.method==='HEAD' || size===0) return new Response(null,{status,headers});
  return new Response(body(start,end),{status,headers});
}

/** Streaming local preview response. Sniff at most 64 KiB of text, tolerating only a cut-off trailing code point. */
export async function previewResponse(file: string, request: Request, options: ServeOptions = {}): Promise<Response> {
  const handle = await open(file, options.follow ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW);
  let streamed = false;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return new Response('Not found', { status: 404 });
    const size = stat.size;
    const type = options.type ?? PREVIEW_TYPES[file.slice(file.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
    const headers = await fileHeaders(handle, size, type, options.csp);
    if (options.html && type === 'text/html' && size <= 64 << 20) {
      const text = new TextDecoder('utf-8').decode((await handle.readFile()));
      const body = new TextEncoder().encode(options.html(text));
      headers.set('Content-Type', 'text/html; charset=utf-8'); headers.delete('Accept-Ranges'); headers.set('Content-Length', String(body.byteLength));
      return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers });
    }
    return rangedResponse(request, size, headers, (start, end) => {
      streamed = true;
      return Readable.toWeb(handle.createReadStream({start,end,autoClose:true})) as ReadableStream<Uint8Array>;
    });
  } finally {if(!streamed)await handle.close();}
}

const GONE_TEXT: Record<GoneReason, string> = {
  changed: "This file changed after this message.",
  deleted: "This file is no longer kept.",
  denied: "This file is not part of that message.",
  offline: "The machine that has this file is offline.",
  "too-large": "This file is too large to show.",
};

/** The answer for a reference that cannot be served: 410 (404 for `denied`), never other bytes. */
export function goneResponse(reason: GoneReason): Response {
  return new Response(GONE_TEXT[reason], {
    status: reason === "denied" ? 404 : reason === "offline" ? 503 : 410,
    headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "X-Botling-Content": `gone; reason=${reason}` },
  });
}

const sameSig = (a: { size: number | bigint; mtimeNs: bigint; ino: bigint }, b: ContentFile["sig"]) =>
  Number(a.size) === b.size && String(a.mtimeNs) === b.mtimeNs && String(a.ino) === b.ino;

async function readFully(handle: FileHandle, buffer: Buffer, position: number): Promise<number> {
  let done = 0;
  while (done < buffer.length) {
    const { bytesRead } = await handle.read(buffer, done, buffer.length - done, position + done);
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  return done;
}

export class ContentChangedError extends Error {
  constructor(readonly at: number) { super(`content changed (at byte ${at})`); this.name = "ContentChangedError"; }
}

/** Bytes start…end (inclusive) of a `pin: path` file, read by whole 1 MiB chunks and each checked before it is sent. */
function verifiedStream(handle: FileHandle, file: ContentFile, start: number, end: number, onChanged?: () => void): ReadableStream<Uint8Array> {
  const hashes = file.chunkHashes ? Buffer.from(file.chunkHashes, "base64") : null;
  const size = file.sig.size;
  let pos = start;
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await handle.close().catch(() => {}); } };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (pos > end) { await close(); controller.close(); return; }
        const index = Math.floor(pos / CONTENT_CHUNK_BYTES);
        const chunkStart = index * CONTENT_CHUNK_BYTES;
        const length = Math.min(CONTENT_CHUNK_BYTES, size - chunkStart);
        const buffer = Buffer.allocUnsafe(length);
        const read = await readFully(handle, buffer, chunkStart);
        if (read !== length) throw new ContentChangedError(chunkStart);
        if (hashes) {
          const expected = hashes.subarray(index * 32, index * 32 + 32);
          if (expected.length !== 32 || !createHash("sha256").update(buffer).digest().equals(expected)) throw new ContentChangedError(chunkStart);
        } else if (!sameSig(await handle.stat({ bigint: true }), file.sig)) {
          throw new ContentChangedError(chunkStart);
        }
        const last = Math.min(end, chunkStart + length - 1);
        controller.enqueue(buffer.subarray(pos - chunkStart, last - chunkStart + 1));
        pos = last + 1;
      } catch (error) {
        await close();
        if (error instanceof ContentChangedError) onChanged?.();
        controller.error(error);
      }
    },
    async cancel() { await close(); },
  }, { highWaterMark: 0 });
}

export interface ServeContentOptions {
  csp?: string;
  /** A chunk of a `pin: path` file did not match: the response ended with an error. */
  onChanged?: () => void;
}

/**
 * Streams the pinned file the server named, with byte ranges answered exactly as `previewResponse` answers them.
 * Clones and copies live in the content store and are never rewritten: after the signature check they go through
 * `previewResponse` itself. A `pin: path` file goes through the same headers and range code with a checked body.
 */
export async function serveContentFile(file: ContentFile, request: Request, options: ServeContentOptions = {}): Promise<Response> {
  if (file.pin !== "path") {
    let now;
    try { now = await stat(file.path, { bigint: true }); } catch { return goneResponse("deleted"); }
    if (!now.isFile() || !sameSig(now, file.sig)) return goneResponse("deleted");
    return previewResponse(file.path, request, { type: file.type, follow: false, csp: options.csp });
  }
  let handle: FileHandle;
  try { handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { options.onChanged?.(); return goneResponse("changed"); }
  let streamed = false;
  try {
    const now = await handle.stat({ bigint: true });
    if (!now.isFile() || !sameSig(now, file.sig)) { options.onChanged?.(); return goneResponse("changed"); }
    const headers = await fileHeaders(handle, file.sig.size, file.type, options.csp);
    return rangedResponse(request, file.sig.size, headers, (start, end) => {
      streamed = true;
      return verifiedStream(handle, file, start, end, options.onChanged);
    });
  } finally {
    if (!streamed) await handle.close();
  }
}
