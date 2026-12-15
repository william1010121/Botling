// The Gemini app connection as a whole (core/outside-mcp/service.ts + install.ts): off by default (nothing listens, no
// files), on writes the connection files with tight modes and a fresh token each time, off and quit remove them (but not
// a newer run's), the switch is read again after the capture (CS-02), the settings keys are machine settings, and the
// stdio shim forwards Gemini's lines to the endpoint (run when sh and curl are there).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applySetting } from "../../src/core/settings";
import { commandScope } from "../../src/protocol/scopes";
import { htmlMcpSettings, OutsideMcpService } from "../../src/core/outside-mcp/service";
import { OutsideMcpServer } from "../../src/core/outside-mcp/server";
import { curlConfig, shimScript } from "../../src/core/outside-mcp/install";
import type { Command } from "../../src/contract";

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
type Capture = NonNullable<ConstructorParameters<typeof OutsideMcpService>[0]["capture"]>;
function make(capture: Capture = vi.fn(async () => ({ contentHeight: 5, screenshotHeight: 5, png }))) {
  const service = new OutsideMcpService({ settingsFile, home, capture });
  services.push(service);
  return service;
}
const setSettings = (raw: Record<string, unknown>) => writeFileSync(settingsFile, JSON.stringify(raw));
const mode = (path: string) => lstatSync(path).mode & 0o777;
const connection = (service: OutsideMcpService) => JSON.parse(readFileSync(service.paths.config, "utf8")) as { port: number; token: string; url: string };

function post(port: number, token: string, body: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

describe("off by default", () => {
  it("listens on nothing and writes nothing without a literal true in settings.json", async () => {
    const listen = vi.spyOn(OutsideMcpServer.prototype, "listen");
    for (const raw of [null, {}, { htmlMcpEnabled: "true" }, { htmlMcpEnabled: 1 }, "{damaged"]) {
      if (raw === null) rmSync(settingsFile, { force: true });
      else writeFileSync(settingsFile, typeof raw === "string" ? raw : JSON.stringify(raw));
      const service = make();
      await service.sync();
      expect(service.view()).toMatchObject({ enabled: false, listening: false, problem: null });
    }
    expect(listen).not.toHaveBeenCalled();
    expect(existsSync(join(home, ".local"))).toBe(false);
  });

  it("reads its settings strictly", () => {
    expect(htmlMcpSettings({ htmlMcpEnabled: true, htmlMcpOutputDir: " /abs/out ", htmlMcpReadRoot: "relative" }))
      .toEqual({ enabled: true, outputDir: "/abs/out", readRoot: null });
  });
});

describe("on and off", () => {
  it("on: listens on 127.0.0.1, writes the shim (0755) and the connection files (0600 in a 0700 folder), and answers the token", async () => {
    setSettings({ htmlMcpEnabled: true });
    const service = make();
    await service.sync();
    const view = service.view();
    expect(view).toMatchObject({ enabled: true, listening: true, problem: null, command: join(home, ".local", "bin", "botling-html-mcp") });
    expect(view.outputDir).toBe(join(home, ".local", "share", "botling", "html-out"));
    expect(view.readRoot).toBe(view.outputDir);
    expect(mode(service.paths.shim)).toBe(0o755);
    expect(mode(service.paths.config)).toBe(0o600);
    expect(mode(service.paths.curlrc)).toBe(0o600);
    expect(mode(service.paths.shareDir)).toBe(0o700);
    const { port, token, url } = connection(service);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(url).toBe(`http://127.0.0.1:${port}/mcp`);
    // The token is in the 0600 files only: never in the shim (whose text `ps` and other users could see).
    expect(readFileSync(service.paths.shim, "utf8")).not.toContain(token);
    expect(readFileSync(service.paths.curlrc, "utf8")).toContain(`Bearer ${token}`);
    const listed = JSON.parse((await post(port, token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body);
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["html_preview", "html_render"]);
    expect((await post(port, "f".repeat(64), { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
  });

  it("off: stops listening and removes the connection files; on again: a new token", async () => {
    setSettings({ htmlMcpEnabled: true });
    const service = make();
    await service.sync();
    const first = connection(service);
    setSettings({});
    await service.sync();
    expect(service.view().listening).toBe(false);
    expect(existsSync(service.paths.config)).toBe(false);
    expect(existsSync(service.paths.curlrc)).toBe(false);
    expect(existsSync(service.paths.shim)).toBe(true);
    await expect(post(first.port, first.token, { jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toMatchObject({ code: "ECONNREFUSED" });
    setSettings({ htmlMcpEnabled: true });
    await service.sync();
    const second = connection(service);
    expect(second.token).not.toBe(first.token);
    expect((await post(second.port, first.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    expect((await post(second.port, second.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
  });

  it("quitting removes only this run's files: a newer run's connection is kept", async () => {
    setSettings({ htmlMcpEnabled: true });
    const service = make();
    await service.sync();
    writeFileSync(service.paths.config, JSON.stringify({ port: 1, token: "e".repeat(64) }));
    await service.close();
    expect(service.view().listening).toBe(false);
    expect(existsSync(service.paths.config)).toBe(true);
    const again = make();
    await again.sync();
    await again.close();
    expect(existsSync(again.paths.config)).toBe(false);
    // Closed for good: a later sync does not listen again.
    await again.sync();
    expect(again.view().listening).toBe(false);
  });

  it("saves nothing when the switch goes off while the capture runs (CS-02, through the endpoint)", async () => {
    setSettings({ htmlMcpEnabled: true });
    const capture = vi.fn(async () => { setSettings({}); return { contentHeight: 5, screenshotHeight: 5, png }; });
    const service = make(capture);
    await service.sync();
    const { port, token } = connection(service);
    const reply = JSON.parse((await post(port, token, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "html_render", arguments: { html: "<p>x</p>", name: "late" } } })).body);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(reply.result.isError).toBe(true);
    expect(readdirSync(service.outputDir())).toEqual([]);
  });

  it("uses a saved output folder and readable folder; a missing one is refused, not replaced", async () => {
    const out = join(home, "charts"), read = join(home, "sources");
    mkdirSync(out); mkdirSync(read);
    setSettings({ htmlMcpEnabled: true, htmlMcpOutputDir: out, htmlMcpReadRoot: read });
    const service = make();
    expect(service.outputDir()).toBe(out);
    expect(service.readRoot()).toBe(read);
    rmSync(read, { recursive: true });
    expect(() => service.readRoot()).toThrow();
    setSettings({ htmlMcpEnabled: true, htmlMcpOutputDir: out });
    expect(service.readRoot()).toBe(out);
  });
});

describe("settings keys", () => {
  it("are saved as on-only-when-true and trimmed absolute folders, and need this Mac's own window", () => {
    expect(applySetting({}, { key: "htmlMcp", value: true })).toMatchObject({ htmlMcpEnabled: true });
    expect(applySetting({ htmlMcpEnabled: true }, { key: "htmlMcp", value: false })).not.toHaveProperty("htmlMcpEnabled");
    expect(applySetting({}, { key: "htmlMcpOutputDir", value: " /a/b " })).toMatchObject({ htmlMcpOutputDir: "/a/b" });
    expect(applySetting({ htmlMcpReadRoot: "/x" }, { key: "htmlMcpReadRoot", value: null })).not.toHaveProperty("htmlMcpReadRoot");
    for (const change of [{ key: "htmlMcp", value: true }, { key: "htmlMcpOutputDir", value: "/a" }, { key: "htmlMcpReadRoot", value: "/a" }]) {
      expect(commandScope({ type: "settings.set", change } as Command)).toBe("machine");
    }
  });
});

describe("the shim and its curl config", () => {
  it("keeps the token out of the shim and sends nothing through a proxy", () => {
    expect(shimScript("/h/.local/share/botling/html-mcp.curlrc")).toContain("RC='/h/.local/share/botling/html-mcp.curlrc'");
    expect(shimScript("/it's/rc")).toContain(`RC='/it'\\''s/rc'`);
    const rc = curlConfig(4321, "a".repeat(64));
    expect(rc).toContain('url = "http://127.0.0.1:4321/mcp"');
    expect(rc).toContain('noproxy = "*"');
    expect(() => curlConfig(0, "a".repeat(64))).toThrow();
    expect(() => curlConfig(80, 'x"\nurl = "http://evil')).toThrow();
  });

  const tools = spawnSync("sh", ["-c", "command -v curl && command -v sed && command -v tail"], { encoding: "utf8" });
  it.runIf(process.platform !== "win32" && tools.status === 0)("forwards each JSON-RPC line and answers with the request's id when Botling is off", async () => {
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
      JSON.stringify({ method: "tools/call", params: { name: "html_preview", arguments: { html: '<p id="x">"id":99</p>' } }, jsonrpc: "2.0", id: "call-2" }),
    ].join("\n") + "\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: 1, result: { serverInfo: { name: "botling-html" } } });
    const call = JSON.parse(lines[1]!);
    expect(call.id).toBe("call-2");
    expect(call.result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    setSettings({});
    await service.sync();
    const off = await run(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }) + "\n" + JSON.stringify({ jsonrpc: "2.0", method: "notifications/x" }) + "\n");
    expect(off).toHaveLength(1);
    expect(JSON.parse(off[0]!)).toMatchObject({ id: 7, error: { code: -32000, message: expect.stringMatching(/not running/) } });
  });
});
