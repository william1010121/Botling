// The Gemini app connection's loopback endpoint (core/outside-mcp/server.ts): who may call it (token, Host, Origin), the
// wire limits, and the JSON-RPC shapes. Real sockets on 127.0.0.1, fake tools.
import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HTML_INPUT_LIMIT } from "../../src/contract/html-render";
import { OutsideHtmlTools } from "../../src/core/outside-mcp/html-tools";
import { OUTSIDE_BODY_LIMIT, OutsideMcpServer, bearerMatches, hostMatches, type OutsideTools } from "../../src/core/outside-mcp/server";

const token = "0123456789abcdef".repeat(4);
const servers: OutsideMcpServer[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });

async function start(tools: OutsideTools = fakeTools()) {
  const server = new OutsideMcpServer({ token, tools, name: "botling-html", version: "1" });
  servers.push(server);
  return { server, port: await server.listen() };
}

function fakeTools() {
  const call = vi.fn(async (name: string, _args: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: `ran ${name}` }] }));
  return { list: () => [{ name: "html_preview", description: "d", inputSchema: { type: "object" } }], call };
}

type Reply = { status: number; body: string };
function send(port: number, options: { path?: string; method?: string; headers?: Record<string, string | null>; body?: string | Buffer } = {}): Promise<Reply> {
  const base: Record<string, string | null> = { host: `127.0.0.1:${port}`, "content-type": "application/json", authorization: `Bearer ${token}` };
  const headers = Object.fromEntries(Object.entries({ ...base, ...options.headers }).filter((entry): entry is [string, string] => entry[1] !== null));
  return new Promise((resolve, reject) => {
    // setHost: false — the Host header is exactly what the test gives (or none).
    const req = request({ host: "127.0.0.1", port, path: options.path ?? "/mcp", method: options.method ?? "POST", headers, agent: false, setHost: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end(options.body ?? "");
  });
}
const rpc = (method: string, params?: unknown, id: unknown = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });

describe("who may call the endpoint", () => {
  it("answers only a request with the exact bearer token (missing, wrong, or prefixed: 401)", async () => {
    const tools = fakeTools();
    const { port } = await start(tools);
    const call = rpc("tools/call", { name: "html_preview", arguments: {} });
    for (const authorization of [null, "", `Bearer ${"f".repeat(64)}`, `bearer ${token}`, token, `Bearer  ${token}`, `Bearer ${token.slice(0, 63)}`]) {
      const reply = await send(port, { headers: { authorization }, body: call });
      expect(reply.status, String(authorization)).toBe(401);
      expect(reply.body).not.toContain(token);
    }
    expect(tools.call).not.toHaveBeenCalled();
    const ok = await send(port, { body: call });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ran html_preview" }] } });
  });

  it("refuses any Origin (a web page) and any Host that is not this listener, even with the token", async () => {
    const tools = fakeTools();
    const { port } = await start(tools);
    const call = rpc("tools/call", { name: "html_preview", arguments: {} });
    for (const origin of ["http://127.0.0.1", "null", "https://evil.example", ""]) {
      expect((await send(port, { headers: { origin }, body: call })).status, origin).toBe(403);
    }
    for (const host of [`evil.example:${port}`, `127.0.0.1:${port + 1}`, "127.0.0.1", `localhost.evil:${port}`]) {
      expect((await send(port, { headers: { host }, body: call })).status, host).toBe(403);
    }
    // No Host at all: Node's HTTP/1.1 parser already answers 400 before the handler.
    expect([400, 403]).toContain((await send(port, { headers: { host: null }, body: call })).status);
    expect((await send(port, { headers: { host: `localhost:${port}` }, body: call })).status).toBe(200);
    expect(tools.call).toHaveBeenCalledTimes(1);
  });

  it("matches tokens and hosts exactly", () => {
    expect(bearerMatches(`Bearer ${token}`, token)).toBe(true);
    expect(bearerMatches(undefined, token)).toBe(false);
    expect(bearerMatches("Bearer ", "")).toBe(false);
    expect(hostMatches("127.0.0.1:80", 80)).toBe(true);
    expect(hostMatches("localhost:80", 80)).toBe(true);
    expect(hostMatches("[::1]:80", 80)).toBe(false);
    expect(hostMatches(undefined, 80)).toBe(false);
    expect(() => new OutsideMcpServer({ token: "short", tools: fakeTools(), name: "x", version: "1" })).toThrow(/256-bit/);
  });

  it("listens on 127.0.0.1 only and stops listening when closed", async () => {
    const { server, port } = await start();
    expect(server.listening).toBe(true);
    await server.close();
    expect(server.listening).toBe(false);
    await expect(send(port, { body: rpc("ping") })).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});

describe("the wire", () => {
  it("takes only POST /mcp with application/json", async () => {
    const { port } = await start();
    expect((await send(port, { method: "GET" })).status).toBe(405);
    expect((await send(port, { method: "DELETE" })).status).toBe(405);
    expect((await send(port, { path: "/other", body: rpc("ping") })).status).toBe(404);
    expect((await send(port, { headers: { "content-type": "text/plain" }, body: rpc("ping") })).status).toBe(415);
    expect((await send(port, { headers: { "content-type": null }, body: rpc("ping") })).status).toBe(415);
  });

  it("refuses a body over the limit and accepts the largest legal tool call (worst-case escaped HTML, CS-10)", async () => {
    const capture = vi.fn(async () => ({ contentHeight: 10, screenshotHeight: 10, png: Buffer.from("png") }));
    const tools = new OutsideHtmlTools({ outputDir: () => { throw new Error("unused"); }, readRoot: () => { throw new Error("unused"); }, live: () => true, capture });
    const { port } = await start(tools);
    // 48 KiB of JSON-escaped UTF-8 as the html allows (16384 × 3 bytes), sent by a client that escapes every character as \uXXXX.
    const html = "字".repeat(HTML_INPUT_LIMIT / 3);
    const body = rpc("tools/call", { name: "html_preview", arguments: { html, theme: "dark" } }, 2_147_483_647).replace(/字/g, "\\u5b57");
    expect(Buffer.byteLength(body)).toBeGreaterThan(HTML_INPUT_LIMIT * 2);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(OUTSIDE_BODY_LIMIT);
    const reply = await send(port, { body });
    expect(reply.status).toBe(200);
    const answer = JSON.parse(reply.body);
    expect(answer.result.isError).toBeUndefined();
    expect(answer.result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: Buffer.from("png").toString("base64") });
    expect(capture).toHaveBeenCalledTimes(1);
    const over = await send(port, { body: Buffer.alloc(OUTSIDE_BODY_LIMIT + 1, 0x20) });
    expect(over.status).toBe(413);
    // Sent without a length (chunked): counted while it arrives.
    const chunked = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false,
        headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", authorization: `Bearer ${token}`, "transfer-encoding": "chunked" } },
      (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      for (let i = 0; i < 3; i++) req.write(Buffer.alloc(OUTSIDE_BODY_LIMIT / 2, 0x20));
      req.end();
    });
    expect(chunked).toBe(413);
  });

  it("speaks MCP: initialize, ping, tools/list, notifications (202, no body), errors with the request's id", async () => {
    const tools = fakeTools();
    const { port } = await start(tools);
    const init = JSON.parse((await send(port, { body: rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {} }, "a") })).body);
    expect(init).toMatchObject({ id: "a", result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "botling-html" } } });
    const old = JSON.parse((await send(port, { body: rpc("initialize", { protocolVersion: "1999-01-01" }) })).body);
    expect(old.result.protocolVersion).toBe("2025-03-26");
    expect(JSON.parse((await send(port, { body: rpc("ping") })).body)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(JSON.parse((await send(port, { body: rpc("tools/list") })).body).result.tools[0].name).toBe("html_preview");
    const note = await send(port, { body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    expect(note).toEqual({ status: 202, body: "" });
    expect(JSON.parse((await send(port, { body: rpc("resources/list", {}, 9) })).body)).toMatchObject({ id: 9, error: { code: -32601 } });
    expect(JSON.parse((await send(port, { body: "{nope" })).body)).toMatchObject({ id: null, error: { code: -32700 } });
    expect(JSON.parse((await send(port, { body: "[]" })).body)).toMatchObject({ id: null, error: { code: -32600 } });
    expect(JSON.parse((await send(port, { body: rpc("tools/call", { name: "html_preview", arguments: "x" }, 3) })).body)).toMatchObject({ id: 3, error: { code: -32602 } });
    expect(tools.call).not.toHaveBeenCalled();
  });
});
