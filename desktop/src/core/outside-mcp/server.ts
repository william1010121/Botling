// A loopback-only MCP endpoint for apps outside Botling (the Gemini Mac app's Local MCP, through the stdio shim in
// install.ts; Gemini CLI can use it directly). Streamable HTTP without sessions or SSE: one JSON-RPC request per POST,
// one JSON answer. It listens on 127.0.0.1 only, and only while Settings turns it on. Who may call it:
//   - any Origin header is refused (a web page), and Host must be 127.0.0.1:<port> or localhost:<port> (DNS rebinding);
//   - Authorization must be `Bearer <token>` (the token in ~/.local/share/botling/html-mcp.json).
// The tools behind it are `OutsideTools` (html-tools.ts); this file knows only the JSON-RPC wire.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };
export type McpToolResult = { content: McpContent[]; isError?: boolean };
export type McpTool = { name: string; description: string; inputSchema: Record<string, unknown> };
export interface OutsideTools {
  list(): McpTool[];
  call(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
}

const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const Params = z.record(z.string(), z.unknown());
// A request needs a string method; params that are not an object count as none.
const Request = z.object({ id: z.unknown(), method: z.string(), params: Params.optional().catch(undefined) });
const Initialize = z.object({ protocolVersion: z.string().catch("") });
const ToolCall = z.object({ name: z.string(), arguments: Params.nullish() });
class MethodNotFound extends Error {}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export class OutsideMcpServer {
  private server: Server | null = null;
  private port = 0;

  constructor(private readonly options: { token: string; tools: OutsideTools; name: string; version: string; instructions?: string }) {}

  /** Listen on 127.0.0.1 (OS-chosen port); the port. */
  async listen(): Promise<number> {
    if (this.server) return this.port;
    const server = createServer((req, res) => { void this.serve(req, res); });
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
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }));
  }

  private async serve(req: IncomingMessage, res: ServerResponse) {
    if (req.headers.origin !== undefined) return this.refuse(res, 403, "Browser requests are not accepted.");
    const host = req.headers.host;
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return this.refuse(res, 403, "Wrong host.");
    if (req.headers.authorization !== `Bearer ${this.options.token}`) return this.refuse(res, 401, "Unauthorized.");
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); return this.refuse(res, 405, "Only POST is supported (no event stream)."); }
    const body = await readBody(req).catch(() => undefined);
    if (body === undefined) return;
    let json: unknown;
    try { json = JSON.parse(body); }
    catch { return this.answer(res, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } }); }
    // A notification or a response from the client: accepted, nothing to answer.
    const parsed = Request.safeParse(json);
    if (!parsed.success || parsed.data.id === undefined) { res.writeHead(202).end(); return; }
    const rpc = parsed.data;
    try {
      const result = await this.rpc(rpc.method, rpc.params ?? {});
      this.answer(res, { jsonrpc: "2.0", id: rpc.id, result });
    } catch (error) {
      const code = error instanceof MethodNotFound ? -32601 : -32602;
      this.answer(res, { jsonrpc: "2.0", id: rpc.id, error: { code, message: (error as Error).message } });
    }
  }

  private answer(res: ServerResponse, body: unknown) {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "initialize") {
      const asked = Initialize.parse(params).protocolVersion;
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
      const call = ToolCall.safeParse(params);
      if (!call.success) throw new Error(call.error.issues.some((issue) => issue.path[0] === "name") ? "tools/call needs a tool name." : "Tool arguments must be an object.");
      return this.options.tools.call(call.data.name, call.data.arguments ?? {});
    }
    throw new MethodNotFound(`Unsupported method: ${method.slice(0, 64)}`);
  }
}
