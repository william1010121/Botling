// The Gemini app connection as a whole (core/outside-mcp/service.ts + install.ts): off by default (nothing listens, no
// files), on writes the shim and html-mcp.json and listens, off removes the json and stops, and the stdio shim forwards
// Gemini's lines to the endpoint (run when sh and curl are there).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OutsideMcpService } from "../../src/core/outside-mcp/service";
import { OutsideMcpServer } from "../../src/core/outside-mcp/server";

let home: string, settingsFile: string;
const services: OutsideMcpService[] = [];
beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "outside-home-")));
  settingsFile = join(home, "settings.json");
});
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const png = Buffer.from("PNG");
function make() {
  const service = new OutsideMcpService({ settingsFile, home, capture: vi.fn(async () => ({ contentHeight: 5, screenshotHeight: 5, png })) });
  services.push(service);
  return service;
}
const setSettings = (raw: Record<string, unknown>) => writeFileSync(settingsFile, JSON.stringify(raw));
const mode = (path: string) => lstatSync(path).mode & 0o777;
const connection = (service: OutsideMcpService) => JSON.parse(readFileSync(service.paths.config, "utf8")) as { port: number; token: string };

function list(port: number, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  });
}

it("is off by default: nothing listens and no file is written", async () => {
  const listen = vi.spyOn(OutsideMcpServer.prototype, "listen");
  for (const raw of [null, {}, { htmlMcpEnabled: "true" }, { htmlMcpEnabled: 1 }]) {
    if (raw === null) rmSync(settingsFile, { force: true }); else setSettings(raw);
    const service = make();
    await service.sync();
    expect(service.view()).toMatchObject({ enabled: false, listening: false });
  }
  expect(listen).not.toHaveBeenCalled();
  expect(existsSync(join(home, ".local"))).toBe(false);
});

it("on: writes the shim (0755) and html-mcp.json (0600) and listens; off: removes the json and stops listening", async () => {
  setSettings({ htmlMcpEnabled: true });
  const service = make();
  await service.sync();
  expect(service.view()).toMatchObject({ enabled: true, listening: true, command: join(home, ".local", "bin", "botling-html-mcp"), problem: null });
  expect(mode(service.paths.shim)).toBe(0o755);
  expect(mode(service.paths.config)).toBe(0o600);
  const { port, token } = connection(service);
  expect(await list(port, token)).toBe(200);
  setSettings({});
  await service.sync();
  expect(existsSync(service.paths.config)).toBe(false);
  expect(existsSync(service.paths.shim)).toBe(true);
  await expect(list(port, token)).rejects.toMatchObject({ code: "ECONNREFUSED" });
});

const tools = spawnSync("sh", ["-c", "command -v curl && command -v sed && command -v tail"], { encoding: "utf8" });
it.runIf(process.platform !== "win32" && tools.status === 0)("the shim forwards each JSON-RPC line, and answers with the request's id when off", async () => {
  setSettings({ htmlMcpEnabled: true });
  const service = make();
  await service.sync();
  const run = (input: string) => new Promise<string[]>((resolve, reject) => {
    const child = spawn(service.paths.shim, [], { stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("error", reject);
    child.on("close", () => resolve(out.split("\n").filter(Boolean)));
    child.stdin.end(input);
  });
  const lines = await run([
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", id: "call-2", method: "tools/call", params: { name: "html_preview", arguments: { html: "<p>x</p>" } } }),
  ].join("\n") + "\n");
  expect(lines).toHaveLength(2);
  expect(JSON.parse(lines[0]!)).toMatchObject({ id: 1, result: { serverInfo: { name: "botling-html" } } });
  const call = JSON.parse(lines[1]!);
  expect(call.id).toBe("call-2");
  expect(call.result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: png.toString("base64") });
  setSettings({});
  await service.sync();
  const off = await run(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }) + "\n");
  expect(JSON.parse(off[0]!)).toMatchObject({ id: 7, error: { code: -32000, message: expect.stringMatching(/not running/) } });
});
