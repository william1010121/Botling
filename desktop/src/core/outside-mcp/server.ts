// A loopback-only MCP endpoint for apps outside Botling (the Gemini Mac app's Local MCP, through the stdio shim in
// install.ts; Gemini CLI can use it directly). Streamable HTTP without sessions or SSE: one JSON-RPC request per POST,
// one JSON answer. Who may call it (every check refuses on a missing or bad value, CS-12):
//   - it listens on 127.0.0.1 only, on a port the OS picks, and only while Settings turns it on;
//   - Host must be 127.0.0.1:<port> or localhost:<port> (no DNS rebinding); any Origin header is refused (no web page);
//   - Authorization must be `Bearer <token>`, the run's random 256-bit token, compared in constant time.
// The tools behind it are `OutsideTools` (html-tools.ts); this file knows only the JSON-RPC wire.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };
export type McpToolResult = { content: McpContent[]; isError?: boolean };
export type McpTool = { name: string; description: string; inputSchema: Record<string, unknown> };
export interface OutsideTools {
  list(): McpTool[];
  call(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
}

/** One request body: the largest legal tool call (48 KiB of JSON-escaped HTML, its name and the envelope) fits well inside. */
export const OUTSIDE_BODY_LIMIT = 128 * 1024;
export const OUTSIDE_PATH = "/mcp";
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const digest = (text: string) => createHash("sha256").update(text).digest();

/** Whether `header` is exactly `Bearer <token>` (constant time over the digests, so no length or prefix leaks). */
export function bearerMatches(header: string | undefined, token: string): boolean {
  if (typeof header !== "string" || !token) return false;
  return timingSafeEqual(digest(header), digest(`Bearer ${token}`));
}

/** Whether `host` names this listener: 127.0.0.1:<port> or localhost:<port>, nothing else. */
export function hostMatches(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
class MethodNotFound extends Error {}

/** The whole body, or null once it passes `limit` (the rest is drained, so the 413 still reaches the client). */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > limit) { over = true; chunks.length = 0; resolve(null); return; }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on("error", reject);
  });
}

const validId = (id: unknown) => typeof id === "string" || (typeof id === "number" && Number.isFinite(id));

export class OutsideMcpServer {
  private server: Server | null = null;
  private port = 0;

  constructor(private readonly options: { token: string; tools: OutsideTools; name: string; version: string; instructions?: string }) {
    if (!/^[0-9a-f]{64}$/.test(options.token)) throw new Error("A 256-bit token is required.");
  }

  /** Listen on 127.0.0.1 (OS-chosen port); the port. */
  async listen(): Promise<number> {
    if (this.server) return this.port;
    const server = createServer((req, res) => { void this.serve(req, res); });
    server.requestTimeout = 60_000;
    server.headersTimeout = 10_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === "string") { server.close(); throw new Error("The connection could not listen."); }
    this.server = server;
    this.port = address.port;
    return this.port;
  }

  get listening(): boolean { return !!this.server; }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private refuse(res: ServerResponse, status: number, message: string) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }));
  }

  private async serve(req: IncomingMessage, res: ServerResponse) {
    // Origin first: a browser page never gets as far as the token check (its answer tells nothing).
    if (req.headers.origin !== undefined) return this.refuse(res, 403, "Browser requests are not accepted.");
    if (!hostMatches(req.headers.host, this.port)) return this.refuse(res, 403, "Wrong host.");
    if (!bearerMatches(req.headers.authorization, this.options.token)) return this.refuse(res, 401, "Unauthorized.");
    const path = (req.url ?? "").split("?", 1)[0];
    if (path !== OUTSIDE_PATH) return this.refuse(res, 404, "Not found.");
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); return this.refuse(res, 405, "Only POST is supported (no event stream)."); }
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return this.refuse(res, 415, "Send application/json.");
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > OUTSIDE_BODY_LIMIT) {
      req.resume();
      return this.refuse(res, 413, "Request too large.");
    }
    const body = await readBody(req, OUTSIDE_BODY_LIMIT).catch(() => undefined);
    if (body === undefined) return;
    if (body === null) return this.refuse(res, 413, "Request too large.");
    let message: unknown;
    try { message = JSON.parse(body.toString("utf8")); }
    catch { return this.answer(res, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } }); }
    if (!isRecord(message)) return this.answer(res, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "One JSON-RPC object per request (no batches)." } });
    const rpc = message as Rpc;
    // A notification or a response from the client: accepted, nothing to answer.
    if (!Object.hasOwn(rpc, "id") || rpc.method === undefined) { res.writeHead(202).end(); return; }
    if (!validId(rpc.id) || typeof rpc.method !== "string") {
      return this.answer(res, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request." } });
    }
    const id = rpc.id;
    try {
      const result = await this.rpc(rpc.method, isRecord(rpc.params) ? rpc.params : {});
      this.answer(res, { jsonrpc: "2.0", id, result });
    } catch (error) {
      const code = error instanceof MethodNotFound ? -32601 : -32602;
      this.answer(res, { jsonrpc: "2.0", id, error: { code, message: (error as Error).message } });
    }
  }

  private answer(res: ServerResponse, body: unknown) {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "initialize") {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return {
        protocolVersion: VERSIONS.includes(asked) ? asked : "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: this.options.name, version: this.options.version },
        ...(this.options.instructions ? { instructions: this.options.instructions } : {}),
      };
    }
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: this.options.tools.list() };
    if (method === "tools/call") {
      if (typeof params.name !== "string") throw new Error("tools/call needs a tool name.");
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!isRecord(args)) throw new Error("Tool arguments must be an object.");
      return this.options.tools.call(params.name, args);
    }
    throw new MethodNotFound(`Unsupported method: ${method.slice(0, 64).replace(/[^\x20-\x7e]/g, "?")}`);
  }
}
