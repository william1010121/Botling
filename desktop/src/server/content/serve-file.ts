// How the server serves one local file to a reader: the headers, the byte ranges of a response (1.x `bytes=` rules),
// a streaming preview response, and Botling 3's content files (a chat line's source as it is now, opened as the file
// the server checked). Node only, no Electron: the Electron shell (main/main.ts, main-v3/content-protocol.ts) and the
// daemon's plugin reads (content/plugin-read.ts) both call it.
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { PREVIEW_CSP, PREVIEW_TYPES } from "../../contract/preview-policy";
import type { MessageOf } from "../../protocol";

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
  changed: "This file changed while it was opened.",
  deleted: "File deleted.",
  denied: "This file is not part of that message.",
  offline: "The machine that has this file is offline.",
  "too-large": "This file is too large to show.",
};

/** The answer for a reference that cannot be served: 410 (404 for `denied`, 503 for `offline`), never other bytes. */
export function goneResponse(reason: GoneReason): Response {
  return new Response(GONE_TEXT[reason], {
    status: reason === "denied" ? 404 : reason === "offline" ? 503 : 410,
    headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "X-Botling-Content": `gone; reason=${reason}` },
  });
}

/** Why a content response is a gone answer (`X-Botling-Content: gone; reason=…`), or null for bytes. */
export function goneReason(response: Response): GoneReason | null {
  const match = /^gone; reason=(changed|deleted|denied|offline|too-large)$/.exec(response.headers.get("x-botling-content") ?? "");
  return match ? (match[1] as GoneReason) : null;
}

const sameSig = (a: { size: number | bigint; mtimeNs: bigint; ino: bigint }, b: ContentFile["sig"]) =>
  Number(a.size) === b.size && String(a.mtimeNs) === b.mtimeNs && String(a.ino) === b.ino;

export interface ServeContentOptions {
  csp?: string;
}

/**
 * Streams the file the server named (`content.open` checked it a moment ago: a line's source as it is now, a regular
 * file not on the protected list), with byte ranges answered exactly as `previewResponse` answers them. The path is
 * opened without following a link and read through that one descriptor; it is served only when the opened file is a
 * regular file with the signature the server answered (CS-17: the file it checked). Otherwise `gone{deleted}` (it is
 * gone, or not a file) or `gone{changed}` (rewritten or replaced in between: the caller may ask the server again).
 * No check while it streams (CS-19): a file rewritten in place during a read sends what the descriptor reads, as 2.x.
 */
export async function serveContentFile(file: ContentFile, request: Request, options: ServeContentOptions = {}): Promise<Response> {
  let handle: FileHandle;
  try {
    handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return goneResponse((error as NodeJS.ErrnoException)?.code === "ENOENT" ? "deleted" : "changed");
  }
  let streamed = false;
  try {
    const now = await handle.stat({ bigint: true });
    if (!now.isFile()) return goneResponse("deleted");
    if (!sameSig(now, file.sig)) return goneResponse("changed");
    const size = Number(now.size);
    const headers = await fileHeaders(handle, size, file.type, options.csp);
    return rangedResponse(request, size, headers, (start, end) => {
      streamed = true;
      return Readable.toWeb(handle.createReadStream({ start, end, autoClose: true })) as ReadableStream<Uint8Array>;
    });
  } finally {
    if (!streamed) await handle.close();
  }
}
