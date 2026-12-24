// HTTP + WebSocket front of the personal relay (remote v1): /healthz, the remote page (out/web-remote) at /, and the
// WebSocket at /ws. GET/HEAD only; the page's files are a fixed short list read from one folder, with a strict CSP.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { RelayConfig } from "./config";
import { Relay } from "./relay";
import { acceptWebSocket } from "./ws-server";

export interface RelayServer { server: Server; relay: Relay; port: number; close(): Promise<void> }

/** The page's files: name → content type. Nothing else is served from the folder. */
const PAGE_FILES: Record<string, string> = {
  "index.html": "text/html; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "remote.css": "text/css; charset=utf-8",
  "manifest.webmanifest": "application/manifest+json",
  "card.html": "text/html; charset=utf-8",
  "sw.js": "text/javascript; charset=utf-8",
  "pdfview.js": "text/javascript; charset=utf-8",
  "pdf.worker.js": "text/javascript; charset=utf-8",
  "katex.js": "text/javascript; charset=utf-8",
  "katex.css": "text/css; charset=utf-8",
};
/** The formulas' fonts (katex.css), by name: woff2 only. */
const MATH_FONT = /^fonts\/KaTeX_[A-Za-z0-9_-]+\.woff2$/;
/** pdf.js's character maps and standard fonts, asked for by name: one folder deep, no dot or slash in the name itself. */
const PDF_DATA = /^(?:cmaps\/[A-Za-z0-9_-]+\.bcmap|standard_fonts\/[A-Za-z0-9_-]+\.(?:pfb|ttf))$/;

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; media-src blob:; connect-src 'self'; manifest-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/**
 * The chart frame (web-remote/card.html): a bot's chart is written into it, so it runs that chart's inline styles and
 * scripts (a srcdoc frame would take the page's own policy, which allows neither). `sandbox allow-scripts` gives it an
 * opaque origin wherever it is opened (no storage, no cookies, no device token of the page's origin; top level too),
 * nothing may be fetched, and only the page itself may frame it.
 */
const CARD_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

const bare = (address: string): string => address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");

/**
 * The address a connection's limits are counted under: its own, unless it comes from a listed proxy; then the right-most
 * `X-Forwarded-For` entry that is not a listed proxy (entries to its left are whatever the client wrote, never trusted).
 */
export function clientAddress(req: Pick<IncomingMessage, "headers" | "socket">, trustedProxies: string[]): string {
  const own = bare(req.socket.remoteAddress ?? "unknown");
  if (!trustedProxies.length || !trustedProxies.map(bare).includes(own)) return own;
  const header = req.headers["x-forwarded-for"];
  const hops = (Array.isArray(header) ? header.join(",") : header ?? "").split(",").map((part) => bare(part.trim())).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) if (!trustedProxies.map(bare).includes(hops[i]!)) return hops[i]!;
  return own;
}

/** Browsers say where a page came from; a client without Origin (a host agent) is allowed. */
export function originAllowed(req: IncomingMessage, allowed: string[]): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (allowed.length) return allowed.includes(origin);
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

/** A page file's tag (of its contents) and its gzip, made once per contents. */
function pageCache(): (name: string, body: Buffer) => { etag: string; gzip: Buffer } {
  const made = new Map<string, { etag: string; gzip: Buffer }>();
  return (name, body) => {
    // Weak: the same tag for the plain and the gzipped answer.
    const etag = `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;
    let entry = made.get(name);
    if (entry?.etag !== etag) made.set(name, entry = { etag, gzip: gzipSync(body) });
    return entry;
  };
}

export function startRelay(config: RelayConfig): Promise<RelayServer> {
  const relay = new Relay(config);
  const cached = pageCache();
  const server = createServer((req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); res.end(); return; }
    const path = (req.url ?? "/").split(/[?#]/, 1)[0]!;
    if (path === "/healthz") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(req.method === "HEAD" ? undefined : JSON.stringify({ ok: true })); return; }
    const name = path === "/" ? "index.html" : path.slice(1);
    const type = Object.hasOwn(PAGE_FILES, name) ? PAGE_FILES[name] : MATH_FONT.test(name) ? "font/woff2" : PDF_DATA.test(name) ? "application/octet-stream" : undefined;
    if (!config.staticDir || !type) { res.writeHead(404, { "Content-Type": "text/plain" }); res.end(req.method === "HEAD" ? undefined : "Not found"); return; }
    readFile(join(config.staticDir, name)).then((body) => {
      const card = name === "card.html";
      const { etag, gzip } = cached(name, body);
      // Kept by the browser, asked about every time: an unchanged file is answered 304 with no body.
      const headers = { "Content-Type": type, "Content-Security-Policy": card ? CARD_CSP : CSP, "X-Frame-Options": card ? "SAMEORIGIN" : "DENY", "Cache-Control": "no-cache", ETag: etag, Vary: "Accept-Encoding" };
      if (req.headers["if-none-match"]?.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag.slice(2))) { res.writeHead(304, headers); res.end(); return; }
      const zipped = /\bgzip\b(?!\s*;\s*q=0(?![.\d]))/.test(String(req.headers["accept-encoding"] ?? ""));
      const out = zipped ? gzip : body;
      res.writeHead(200, { ...headers, "Content-Length": out.length, ...(zipped ? { "Content-Encoding": "gzip" } : {}) });
      res.end(req.method === "HEAD" ? undefined : out);
    }, () => { res.writeHead(404, { "Content-Type": "text/plain" }); res.end("Not found"); });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.on("upgrade", (req, socket, head) => {
    const refuse = (status: number, text: string) => { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`); };
    if ((req.url ?? "") !== "/ws") return refuse(404, "Not Found");
    if (!originAllowed(req, config.allowedOrigins)) return refuse(403, "Forbidden");
    const ip = clientAddress(req, config.trustedProxies);
    const admitted = relay.admit(ip);
    if (admitted !== "ok") return refuse(admitted === "full" ? 503 : 429, admitted === "full" ? "Service Unavailable" : "Too Many Requests");
    const limits = { maxMessage: config.maxFrameBytes, pingMs: config.pingSeconds * 1000, idleMs: config.idleTimeoutSeconds * 1000, maxBuffered: config.maxBufferedBytes };
    if (!acceptWebSocket(req, socket, head, limits, (conn) => relay.attach(conn, ip))) refuse(400, "Bad Request");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : config.port;
      resolve({
        server, relay, port,
        close: () => new Promise<void>((done) => { relay.shutdown(); server.closeAllConnections?.(); server.close(() => done()); }),
      });
    });
  });
}
