// Botling 3's window reads every file it shows through the server (protocol v1 §9A.4, M1 step 13). No Electron import:
// content-install.ts wires these handlers into Electron's protocols; tests drive them with plain Requests.
//
// - Chat media: the renderer keeps its 2.x URLs, `botling-chat://chat/attachment/<bot>/<file URL>/<name>?line=<id>`.
//   Main asks the server which reference that line holds for the file (`content.find`), opens it with the entry as
//   proof (`content.open` → `content.file` | `content.gone`) and streams the file as it is now with the 2.x range code
//   (server/content/serve-file.ts). A line's file that the server did not index (no `line`, a step's picture, a file waiting in
//   the input box, an older line) is left to the 2.x handler (null here). A probe (`?gone-probe=1`, attachment-url.ts) is
//   answered with a 1×1 GIF when the file is deleted, 404 otherwise: the chat page's only way to learn why media failed.
// - `botling-content://c/<owner>/<id>/<variant>?e=<stream>.<seq>`: the §9A.4 URL of a reference (for the pdf.js viewer
//   and later front ends).
// - `botling-content://file/<token>/<name>`: a PDF the user handed to the browser pane (dropped, or a chat link they
//   clicked). The pane's tab loads this instead of `file:` (browser-pdf-v3.ts); main serves the file it granted.
//
// - `botling-content://s/<satellite>/<folder>/<path…>` (design P, card R18): a file in a satellite's allowed folder,
//   for a preview in this window. Main asks the primary `satellites.content.read` (≤ 256 KiB a time; the primary relays
//   it as `peer.content.read`) and serves `Range` from those reads. The id names only (satellite id, folder id,
//   relative path), each checked here and again on the primary and the satellite. Every read reports the file's size;
//   a read whose size differs from the first one's ends the response with an error, never with other bytes (named
//   shortcut, CS-19: a rewrite that keeps the size is not seen). A response the reader drops (or a request it aborts)
//   cancels that preview's reads on the primary (`satellites.content.cancel`), freeing their slots.
//
// A reference serves its source as it is now (§9A.3 as of 2026-12-15: no copy is kept): the server checks the file at
// every open and answers its stat signature; main opens the path without following a link and serves it only when the
// opened file has that signature. A file rewritten between the two is asked for once more; a deleted one answers
// `gone{deleted}` (the chat shows "File deleted").
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { attachmentLine, attachmentTarget, deletedProbeResponse, GONE_PROBE, isGoneProbe } from "../contract/attachment-url";
import type { Command } from "../contract";
import { PEER_READ_MAX_BYTES, PeerFolderId, PeerReadResult, PeerRelativePath } from "../contract/peer";
import { PREVIEW_TYPES } from "../contract/preview-policy";
import { SatelliteKey } from "../contract/satellites";
import type { MessageOf, StreamId } from "../protocol";
import { goneReason, goneResponse, previewResponse, rangedResponse, serveContentFile } from "../server/content/serve-file";

export const CONTENT_SCHEME = "botling-content";
/** Electron scheme privileges of `botling-content:` (`stream` lets `<video>` seek through a custom protocol). */
export const CONTENT_PRIVILEGES = { standard: true, secure: true, supportFetchAPI: true, stream: true } as const;
/** The page policy 2.x main gives chat attachments (main.ts `chatFile`). */
export const CHAT_MEDIA_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'";
/** How long main waits for the server's answer before the request fails (the player retries). */
export const ANSWER_TIMEOUT_MS = 10_000;

/** How long main waits for one satellite read (the primary gives the satellite 30 s, `READ_TIMEOUT_MS`). */
export const SATELLITE_READ_TIMEOUT_MS = 35_000;
/** A satellite file's type by its extension: the preview types and PDF (previews of a satellite folder, R18). */
const SATELLITE_TYPES: Readonly<Record<string, string>> = { ...PREVIEW_TYPES, pdf: "application/pdf" };
/** The page policy of a satellite file: nothing it names loads or runs (`sandbox`), its own media only. */
export const SATELLITE_FILE_CSP = `sandbox; ${CHAT_MEDIA_CSP}`;

export type ContentAnswer = MessageOf<"content.found"> | MessageOf<"content.file"> | MessageOf<"content.gone">;

/** What main needs of the server link (src/fe-link FeLink `content`, `request`). */
export interface ContentLink {
  content(message: Omit<MessageOf<"content.find">, "req"> | Omit<MessageOf<"content.open">, "req">): Promise<ContentAnswer>;
  attachedServerId(): string | null;
  /** A `req` to the server (FeLink `request`): satellite reads (R18). Absent: satellite files are offline. */
  request?(cmd: Command): Promise<unknown>;
}

/** A file in a satellite's allowed folder, as a content id names it. */
export interface SatelliteFileId { satelliteId: string; folder: string; path: string }

/** `botling-content://s/<satellite>/<folder>/<path…>` → its parts, each checked; null when malformed or not allowed. */
export function parseSatelliteUrl(url: URL): SatelliteFileId | null {
  if (url.protocol !== `${CONTENT_SCHEME}:` || url.host !== "s" || url.search || url.hash) return null;
  const raw = url.pathname.split("/").slice(1);
  if (raw.length < 3) return null;
  const parts: string[] = [];
  for (const part of raw) {
    let decoded: string;
    try { decoded = decodeURIComponent(part); } catch { return null; }
    // One URL segment is one name: a "/" or NUL hidden in an escape, ".", ".." or an empty part is refused.
    if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\0")) return null;
    parts.push(decoded);
  }
  const [satelliteId, folder, ...rest] = parts;
  const path = rest.join("/");
  if (!SatelliteKey.safeParse(satelliteId).success || !PeerFolderId.safeParse(folder).success || !PeerRelativePath.safeParse(path).success) return null;
  return { satelliteId: satelliteId!, folder: folder!, path };
}

/** The URL of a file in a satellite's allowed folder (R16/R19 previews). */
export function satelliteContentUrl(id: SatelliteFileId): string {
  return `${CONTENT_SCHEME}://s/${encodeURIComponent(id.satelliteId)}/${encodeURIComponent(id.folder)}/${id.path.split("/").map(encodeURIComponent).join("/")}`;
}

/** The PDFs the user handed to the browser pane, each under an unguessable token (`botling-content://file/…`). */
export class FileGrants {
  private readonly byToken = new Map<string, string>();
  private readonly byPath = new Map<string, string>();

  /** The URL a pane tab loads for `path` (the same path keeps its URL, so its tab is found again). */
  grant(path: string): string {
    let token = this.byPath.get(path);
    if (!token) {
      token = randomBytes(16).toString("hex");
      this.byPath.set(path, token);
      this.byToken.set(token, path);
    }
    return `${CONTENT_SCHEME}://file/${token}/${encodeURIComponent(basename(path) || "file.pdf")}`;
  }

  /** The granted path a `botling-content://file/<token>/…` URL stands for; null for any other URL. */
  path(url: string): string | null {
    const match = /^botling-content:\/\/file\/([0-9a-f]{32})(?:\/[^/?#]*)?$/.exec(url);
    return match ? this.byToken.get(match[1]!) ?? null : null;
  }
}

/** The grants of this window's main process (browser-pdf-v3.ts and content-install.ts share them). */
export const fileGrants = new FileGrants();

/** `botling-content://c/<owner>/<id>/<variant>?e=<stream>.<seq>` → its parts; null when malformed. */
export function parseContentUrl(url: URL): { owner: string; id: string; variant: string; entry: { stream: StreamId; seq: number } } | null {
  if (url.protocol !== `${CONTENT_SCHEME}:` || url.host !== "c") return null;
  const parts = url.pathname.split("/").slice(1).map((part) => { try { return decodeURIComponent(part); } catch { return ""; } });
  if (parts.length !== 3 || parts.some((part) => !part)) return null;
  const proof = url.searchParams.get("e") ?? "";
  const dot = proof.lastIndexOf(".");
  const seq = Number(proof.slice(dot + 1));
  if (dot <= 0 || !Number.isSafeInteger(seq) || seq < 1) return null;
  return { owner: parts[0]!, id: parts[1]!, variant: parts[2]!, entry: { stream: proof.slice(0, dot) as StreamId, seq } };
}

/** The §9A.4 URL of a reference. */
export function contentUrl(owner: string, id: string, entry: { stream: string; seq: number }, variant = "original"): string {
  return `${CONTENT_SCHEME}://c/${encodeURIComponent(owner)}/${encodeURIComponent(id)}/${encodeURIComponent(variant)}?e=${encodeURIComponent(`${entry.stream}.${entry.seq}`)}`;
}

export interface ContentProtocolOptions {
  /** The server link now; null while there is none (the 2.x handler then answers chat media, as without a server). */
  link: () => ContentLink | null;
  grants?: FileGrants;
  audit?: (text: string) => void;
  timeoutMs?: number;
  /** How long one satellite read may take (`SATELLITE_READ_TIMEOUT_MS`). */
  satelliteTimeoutMs?: number;
}

/** Serves the renderer's chat media and `botling-content:` URLs from the server's references. */
export class ContentProtocol {
  readonly grants: FileGrants;
  constructor(private readonly options: ContentProtocolOptions) {
    this.grants = options.grants ?? fileGrants;
  }

  private ask(link: ContentLink, message: Parameters<ContentLink["content"]>[0]): Promise<ContentAnswer> {
    const ms = this.options.timeoutMs ?? ANSWER_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the Botling server did not answer")), ms); });
    return Promise.race([link.content(message), timeout]).finally(() => clearTimeout(timer));
  }

  /**
   * A chat-origin attachment request (`/attachment/<bot>/<ref>/<name>?line=<id>`): the line's file as it is now, or a
   * gone answer. Null when the server holds no reference for it (the 2.x handler answers then). A probe
   * (`isGoneProbe`) gets the GIF when the answer is `gone{deleted}`, else 404.
   */
  async chatAttachment(url: URL, request: Request): Promise<Response | null> {
    if (isGoneProbe(url.searchParams)) {
      const answer = await this.chatAttachment(withoutProbe(url), new Request(withoutProbe(url).href, { method: "HEAD" }));
      if (!answer) return null;
      await answer.body?.cancel().catch(() => undefined);
      return goneReason(answer) === "deleted" ? deletedProbeResponse() : new Response("Not found", { status: 404 });
    }
    const target = attachmentTarget(url.pathname);
    const line = attachmentLine(url.searchParams);
    if (!target || !line || !/^file:/i.test(target.ref)) return null;
    const link = this.options.link();
    if (!link) return null;
    let found: ContentAnswer;
    try {
      found = await this.ask(link, { t: "content.find", botId: target.botId, line, url: target.ref });
    } catch (error) {
      this.options.audit?.(`content: find failed: ${String((error as Error)?.message ?? error)}`);
      return null;
    }
    if (found.t !== "content.found" || !found.ref) return null;
    return this.serveFound(link, found.ref, request, { botId: target.botId, line, url: target.ref });
  }

  private async serveFound(link: ContentLink, ref: NonNullable<MessageOf<"content.found">["ref"]>, request: Request, again: { botId: string; line: string; url: string } | null, variant = "original"): Promise<Response> {
    if (ref.state === "gone") return goneResponse("deleted");
    if (ref.owner !== link.attachedServerId()) return goneResponse("offline");
    let opened: ContentAnswer;
    try {
      opened = await this.ask(link, { t: "content.open", owner: ref.owner, id: ref.id, variant, entry: ref.entry });
    } catch {
      return goneResponse("offline");
    }
    if (opened.t === "content.file") {
      const served = await serveContentFile(opened, request, { csp: CHAT_MEDIA_CSP });
      if (goneReason(served) !== "changed") return served;
      // Rewritten or replaced between the server's check and this open: the server checks it once more.
      try {
        const reopened = await this.ask(link, { t: "content.open", owner: ref.owner, id: ref.id, variant, entry: ref.entry });
        if (reopened.t === "content.file") return serveContentFile(reopened, request, { csp: CHAT_MEDIA_CSP });
        if (reopened.t === "content.gone") return goneResponse(reopened.reason);
      } catch { /* answered below */ }
      return served;
    }
    if (opened.t !== "content.gone") return goneResponse("deleted");
    // A server before 2026-12-15 refused an old pending id whose hash became ready between find and open (botlingd
    // resolves it through content_aliases; a server without them does not): the line's rows moved. Ask once more.
    if (again && ref.id.startsWith("pending:") && (opened.reason === "denied" || opened.reason === "deleted")) {
      try {
        const found = await this.ask(link, { t: "content.find", ...again });
        if (found.t === "content.found" && found.ref && found.ref.id !== ref.id) return this.serveFound(link, found.ref, request, null);
      } catch { /* answered below */ }
    }
    return goneResponse(opened.reason);
  }

  /** `botling-content:` requests. `scope`: "pane" serves only the pane's granted files (web pages share that session). */
  async handle(request: Request, scope: "app" | "pane" = "app"): Promise<Response> {
    let url: URL;
    try { url = new URL(request.url); } catch { return new Response("Not found", { status: 404 }); }
    if (url.host === "file") {
      const path = this.grants.path(`${url.protocol}//${url.host}${url.pathname}`);
      if (!path) return new Response("Not found", { status: 404 });
      try {
        const response = await previewResponse(path, request, { type: "application/pdf", follow: true });
        // Chromium's PDF viewer is a top-level document of its own: no page policy on the PDF response.
        response.headers.delete("Content-Security-Policy");
        return response;
      } catch {
        return new Response("Not found", { status: 404 });
      }
    }
    if (scope !== "app") return new Response("Not found", { status: 404 });
    if (url.host === "s") {
      const file = parseSatelliteUrl(url);
      if (!file) return new Response("Not found", { status: 404 });
      const link = this.options.link();
      if (!link?.request) return goneResponse("offline");
      return this.serveSatellite(link as ContentLink & Required<Pick<ContentLink, "request">>, file, request);
    }
    const parsed = parseContentUrl(url);
    const link = this.options.link();
    if (!parsed) return new Response("Not found", { status: 404 });
    if (!link) return goneResponse("offline");
    return this.serveFound(link, { owner: parsed.owner, id: parsed.id, type: "application/octet-stream", state: "ready", entry: parsed.entry }, request, null, parsed.variant);
  }

  /** One satellite read through the primary, its answer checked; rejects with the server's error (`wire.code`). */
  private async satelliteRead(link: Required<Pick<ContentLink, "request">>, cmd: Command): Promise<PeerReadResult> {
    const ms = this.options.satelliteTimeoutMs ?? SATELLITE_READ_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the Botling server did not answer")), ms); });
    const answer = await Promise.race([link.request(cmd), timeout]).finally(() => clearTimeout(timer));
    const parsed = PeerReadResult.safeParse(answer);
    if (!parsed.success) throw new Error("the Botling server's read answer is not one this window reads");
    return parsed.data;
  }

  /**
   * A satellite file by `Range`: a first read (at the range's start when it names one) gives the size; the body is read
   * 256 KiB a time, each page's size checked against the first's. Dropping the body or aborting the request cancels
   * this preview's reads on the primary.
   */
  private async serveSatellite(link: ContentLink & Required<Pick<ContentLink, "request">>, file: SatelliteFileId, request: Request): Promise<Response> {
    const read = randomBytes(16).toString("hex");
    let cancelled = false;
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      link.request({ type: "satellites.content.cancel", read } as Command).catch(() => undefined);
    };
    const ask = (offset: number, length: number) => this.satelliteRead(link, { type: "satellites.content.read", ...file, offset, length, read } as Command);
    const probe = /^bytes=(\d+)-/.exec(request.headers.get("range") ?? "");
    const probeAt = probe && Number.isSafeInteger(Number(probe[1])) ? Number(probe[1]) : 0;
    // Listened before the first read (R18 review): a request aborted while that read waits cancels it on the primary too.
    request.signal?.addEventListener("abort", cancel, { once: true });
    let first: PeerReadResult;
    try {
      if (request.signal?.aborted) throw new Error("the request was aborted");
      first = await ask(probeAt, PEER_READ_MAX_BYTES);
    } catch (error) {
      cancel();
      const code = (error as { wire?: { code?: unknown } })?.wire?.code;
      this.options.audit?.(`content: satellite read failed (${typeof code === "string" ? code : "no answer"})`);
      return code === "not_found" || code === "forbidden" || code === "bad_request" ? new Response("Not found", { status: 404 }) : goneResponse("offline");
    }
    const size = first.size;
    const ext = file.path.slice(file.path.lastIndexOf(".") + 1).toLowerCase();
    const type = Object.hasOwn(SATELLITE_TYPES, ext) ? SATELLITE_TYPES[ext]! : "application/octet-stream";
    const headers = new Headers({ "Content-Type": type, "Content-Security-Policy": SATELLITE_FILE_CSP, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Accept-Ranges": "bytes" });
    // Chromium's PDF viewer is a top-level document of its own: no page policy on the PDF response (as `file/` grants).
    if (type === "application/pdf") headers.delete("Content-Security-Policy");
    let streamed = false;
    const response = rangedResponse(request, size, headers, (start, end) => {
      streamed = true;
      let next = start;
      let kept: PeerReadResult | null = probeAt === start ? first : null;
      return new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          try {
            const page = kept ?? await ask(next, Math.min(PEER_READ_MAX_BYTES, end - next + 1));
            kept = null;
            if (page.size !== size) throw new Error("the file changed on the satellite while it was read");
            const bytes = Buffer.from(page.data, "base64");
            if (bytes.length === 0) throw new Error("the file on the satellite ended early");
            const take = bytes.subarray(0, Math.min(bytes.length, end - next + 1));
            next += take.length;
            controller.enqueue(new Uint8Array(take));
            if (next > end) { cancelled = true; controller.close(); }
          } catch (error) {
            cancel();
            controller.error(error);
          }
        },
        cancel: () => cancel(),
      }, { highWaterMark: 0 });
    });
    if (!streamed) cancelled = true; // nothing more is read (HEAD, an empty file, 416)
    return response;
  }
}

/** `url` without the probe flag (the request the probe stands for). */
function withoutProbe(url: URL): URL {
  const plain = new URL(url.href);
  plain.searchParams.delete(GONE_PROBE);
  return plain;
}

// ---------------------------------------------------------------------------------------------
// Installing into Electron (content-install.ts passes Electron's objects; tests pass fakes)

/** src/main/browser-host.ts `BROWSER_PARTITION` (not imported: that module must load with the 2.x main, not before it). */
export const PANE_PARTITION = "persist:botling-web";

type Handler = (request: Request) => Response | Promise<Response>;
export interface CustomSchemeLike { scheme: string; privileges?: Record<string, boolean> }
export interface ProtocolLike {
  registerSchemesAsPrivileged(schemes: CustomSchemeLike[]): void;
  handle(scheme: string, handler: Handler): void;
}

export interface InstallDeps {
  protocol: ProtocolLike;
  whenReady: () => Promise<unknown>;
  paneProtocol: () => Pick<ProtocolLike, "handle">;
  content: ContentProtocol;
}

/**
 * Wraps the 2.x main's protocol calls before it makes them:
 * - `registerSchemesAsPrivileged` (main calls it once, at load): `botling-content` joins main's list;
 * - `handle("botling-chat", …)`: a chat attachment of a line the server indexed is answered from the server's reference,
 *   anything else by main's own handler, as in 2.x;
 * - once the app is ready: `botling-content` on the default session (chat media, §9A.4 URLs) and on the browser pane's
 *   session (only the PDFs the user handed over: web pages share that session).
 */
export function installContentProtocol(deps: InstallDeps): void {
  const target = deps.protocol;
  const register = target.registerSchemesAsPrivileged.bind(target);
  const handle = target.handle.bind(target);
  target.registerSchemesAsPrivileged = (schemes) => {
    const list = schemes.some((scheme) => scheme.scheme === CONTENT_SCHEME) ? schemes : [...schemes, { scheme: CONTENT_SCHEME, privileges: { ...CONTENT_PRIVILEGES } }];
    register(list);
  };
  target.handle = (scheme, handler) => {
    if (scheme !== "botling-chat") return handle(scheme, handler);
    return handle(scheme, async (request) => {
      let url: URL | null = null;
      try { url = new URL(request.url); } catch { /* main's handler answers */ }
      if (url && url.host === "chat") {
        const served = await deps.content.chatAttachment(url, request);
        if (served) return served;
      }
      return handler(request);
    });
  };
  void deps.whenReady().then(() => {
    handle(CONTENT_SCHEME, (request) => deps.content.handle(request, "app"));
    deps.paneProtocol().handle(CONTENT_SCHEME, (request) => deps.content.handle(request, "pane"));
  });
}
