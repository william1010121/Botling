// The Gemini app connection's loopback endpoint (core/outside-mcp/server.ts): the token (401), browser requests (Origin,
// Host: 403), and the JSON-RPC answer once those pass. Real sockets on 127.0.0.1, fake tools.
import { request } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { OutsideMcpServer } from "../../src/core/outside-mcp/server";

const token = "0123456789abcdef".repeat(4);
const servers: OutsideMcpServer[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });

async function start() {
  const call = vi.fn(async (name: string, _args: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: `ran ${name}` }] }));
  const server = new OutsideMcpServer({ token, tools: { list: () => [], call }, name: "botling-html", version: "1" });
  servers.push(server);
  return { call, port: await server.listen() };
}

function send(port: number, headers: Record<string, string | null> = {}): Promise<{ status: number; body: string }> {
  const base: Record<string, string | null> = { host: `127.0.0.1:${port}`, "content-type": "application/json", authorization: `Bearer ${token}` };
  const sent = Object.fromEntries(Object.entries({ ...base, ...headers }).filter((entry): entry is [string, string] => entry[1] !== null));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "html_preview", arguments: {} } });
  return new Promise((resolve, reject) => {
    // setHost: false — the Host header is exactly what the test gives.
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: sent, agent: false, setHost: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

it("answers 401 to a missing or wrong token, and runs the call with the right one", async () => {
  const { call, port } = await start();
  for (const authorization of [null, `Bearer ${"f".repeat(64)}`, token]) {
    expect((await send(port, { authorization })).status, String(authorization)).toBe(401);
  }
  expect(call).not.toHaveBeenCalled();
  const ok = await send(port);
  expect(ok.status).toBe(200);
  expect(JSON.parse(ok.body)).toEqual({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ran html_preview" }] } });
});

it("answers 403 to any Origin and to a Host that is not this listener, even with the token", async () => {
  const { call, port } = await start();
  expect((await send(port, { origin: "https://example.com" })).status).toBe(403);
  expect((await send(port, { origin: "null" })).status).toBe(403);
  expect((await send(port, { host: "evil.example:80" })).status).toBe(403);
  expect((await send(port, { host: `127.0.0.1:${port + 1}` })).status).toBe(403);
  expect(call).not.toHaveBeenCalled();
  expect((await send(port, { host: `localhost:${port}` })).status).toBe(200);
});
