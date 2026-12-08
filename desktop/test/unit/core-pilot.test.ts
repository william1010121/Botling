import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { pilotPage } from "../../src/contract/pilot-wire";
import type { PilotBridge, PilotEvent, PilotInput } from "../../src/contract/pilot";
import { runMainV3 } from "../../src/main-v3/main";
import { localPilotConnection, pilotConnections } from "../../src/main-v3/pilot/connections";
import { pilotIpc } from "../../src/main-v3/pilot/ipc";
import { claimPilotProfile, pilotDirs, pilotSocket } from "../../src/main-v3/pilot/paths";
import { sidecarSpec, startSidecar } from "../../src/main-v3/pilot/sidecar";
import { createV5CoreClient, sidecarConnection } from "../../src/main-v3/v5-adapter/connection";
import { PilotSocket } from "../../src/main-v3/pilot/socket";
import { PilotModel, PilotWrites } from "../../src/renderer/pilot/model";
import { deferred, flush } from "../kernel-driver";

vi.mock("node:http", async (load) => {
  const http = await load<typeof import("node:http")>();
  return { ...http, request: vi.fn(http.request) };
});

vi.mock("../../src/main-v3/pilot/sidecar", async (load) => ({
  ...await load<typeof import("../../src/main-v3/pilot/sidecar")>(), startSidecar: vi.fn(),
}));

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.mocked(request).mockClear();
  vi.mocked(startSidecar).mockReset();
});

function directory() {
  const path = mkdtempSync("/tmp/btl-pilot-test-");
  cleanups.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

it("opts in only through the pilot flag or explicit env and preserves headless/default routing", async () => {
  const loadWindowMain = vi.fn();
  const loadPilotMain = vi.fn(async () => undefined);
  const runServerCli = vi.fn(async () => undefined);
  const deps = { loadWindowMain, loadPilotMain, runServerCli };
  await runMainV3({ ...deps, argv: ["app"], env: { BOTLING_CORE_V5: "0" } });
  expect(loadWindowMain).toHaveBeenCalledTimes(1);
  expect(loadPilotMain).not.toHaveBeenCalled();
  await runMainV3({ ...deps, argv: ["app", "--core-v5"], env: {} });
  await runMainV3({ ...deps, argv: ["app"], env: { BOTLING_CORE_V5: "1" } });
  await runMainV3({ ...deps, argv: ["app", "--botlingd", "start"], env: { BOTLING_CORE_V5: "1" } });
  expect(loadPilotMain).toHaveBeenCalledTimes(2);
  expect(loadWindowMain).toHaveBeenCalledTimes(1);
  expect(runServerCli).toHaveBeenCalledWith(["start"], expect.any(Object));
});

it("isolates bundle, profile, singleton, socket, workspace and sidecar environment from daily data", () => {
  const require = createRequire(import.meta.url);
  const daily = require("../../electron-builder.config.cjs");
  const pilot = require("../../electron-builder.pilot.cjs");
  expect(pilot.appId).not.toBe(daily.appId);
  expect(pilot.extraMetadata.main).not.toBe(daily.extraMetadata.main);
  const entry = resolve(__dirname, "../..", pilot.extraMetadata.main);
  const out = resolve(dirname(entry), "..");
  for (const file of [entry, ...["preload/pilot.cjs", "pilot/index.html", "pilot/index.js", "pilot/index.css"]
    .map((file) => join(out, file))]) expect(existsSync(file), file).toBe(true);

  const root = directory();
  const dailyProfile = join(root, "daily");
  mkdirSync(dailyProfile);
  const serverDb = join(dailyProfile, "server.db");
  writeFileSync(serverDb, "sentinel");
  const dirs = pilotDirs(join(root, "pilot"));
  const paths = new Map<string, string>();
  const configure = {
    setName: vi.fn(), setPath: (name: string, path: string) => { paths.set(name, path); },
    requestSingleInstanceLock: vi.fn(() => {
      expect(paths.get("userData")).toBe(dirs.profile);
      expect(paths.get("sessionData")).toBe(dirs.profile);
      return true;
    }),
  };
  expect(claimPilotProfile(configure, dirs.profile)).toBe(true);
  expect(configure.setName).toHaveBeenCalledWith("Botling Core Pilot");
  expect(configure.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  const socket = pilotSocket(dirs.state);
  expect(Buffer.byteLength(socket)).toBeLessThan(104);
  expect(socket).not.toBe(join(dailyProfile, "botling.sock"));
  const spec = sidecarSpec({
    BOTLING_DATA_DIR: dailyProfile, BOTLING_SERVER_SOCKET: join(dailyProfile, "botling.sock"),
    BOTLING_PLUGIN_DEV_DIR: dailyProfile, BOTLING_ACCESS_JSON: "ignored",
    BOTLING_HTML_CHROMIUM: "/some/chromium",
    BOTLING_CORE_V5_NODE: "/some/node", NODE_OPTIONS: "--require=file", ELECTRON_RUN_AS_NODE: "1", PATH: "/bin",
  }, "/checkout/core-v5", dirs);
  expect(spec).toEqual({
    program: "/some/node", args: ["/checkout/core-v5/src/daemon.ts", "--desktop"], cwd: dirs.workspace,
    env: { PATH: expect.any(String), BOTLING_STATE_DIR: dirs.state, BOTLING_WORKSPACE: dirs.workspace, BOTLING_ENABLE_SURFACES: "1",
      BOTLING_HTML_CHROMIUM: "/some/chromium" },
  });
  expect(readFileSync(serverDb, "utf8")).toBe("sentinel");
});

it("forwards routine startup settings only for the adapter's managed daemon", () => {
  const dirs = { state: "/state", workspace: "/workspace", adapter: true } as const;
  const env = {
    BOTLING_ENABLE_WATCH: "1", BOTLING_WATCH_PROJECTS_JSON: '{"alpha":"/workspace/alpha"}',
    BOTLING_WATCH_REQUIRE_PROJECT_CWD: "0", BOTLING_PAUSE_ROUTINES_ON_START: "1",
  };
  const withEnv = (input: NodeJS.ProcessEnv, paths: typeof dirs | { state: string; workspace: string } = dirs) => {
    const spec = sidecarSpec(input, "/bundled", paths, "/bundled/bin/node");
    return Object.fromEntries(Object.entries(spec.env).filter(([key]) => Object.hasOwn(env, key)));
  };
  expect(withEnv(env)).toEqual({ ...env, BOTLING_WATCH_REQUIRE_PROJECT_CWD: "1" });
  expect(withEnv(env, { state: dirs.state, workspace: dirs.workspace })).toEqual({});
  expect(withEnv({ ...env, BOTLING_ENABLE_WATCH: "0" })).toEqual({ BOTLING_PAUSE_ROUTINES_ON_START: "1" });
  expect(withEnv({ BOTLING_ENABLE_WATCH: "1", BOTLING_PAUSE_ROUTINES_ON_START: "0" })).toEqual({});
});

it("starts the adapter's packaged local daemon with the approved watch map and startup hold", async () => {
  const dataDir = directory();
  const watchProjects = JSON.stringify({ alpha: dataDir });
  const ready = Promise.resolve(false);
  vi.mocked(startSidecar).mockReturnValue({ ready, listening: ready, stop: vi.fn(async () => {}) });
  const connection = sidecarConnection({
    dataDir, out: join(dataDir, "out"), resources: join(dataDir, "resources"), audit: vi.fn(),
    env: { BOTLING_ENABLE_WATCH: "1", BOTLING_WATCH_PROJECTS_JSON: watchProjects, BOTLING_PAUSE_ROUTINES_ON_START: "1" },
  })(vi.fn());
  cleanups.push(() => connection.close());
  connection.connect();
  expect(startSidecar).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    program: join(dataDir, "resources/core-runtime/bin/node"),
    env: expect.objectContaining({
      BOTLING_ENABLE_WATCH: "1", BOTLING_WATCH_PROJECTS_JSON: watchProjects,
      BOTLING_WATCH_REQUIRE_PROJECT_CWD: "1", BOTLING_PAUSE_ROUTINES_ON_START: "1",
    }),
  }), expect.any(Function));
});

async function useRealSidecar() {
  const { startSidecar: actual } = await vi.importActual<typeof import("../../src/main-v3/pilot/sidecar")>(
    "../../src/main-v3/pilot/sidecar");
  vi.mocked(startSidecar).mockImplementation(actual);
}

it("reports a managed daemon's safe startup reason in the first offline snapshot and the audit log", async () => {
  await useRealSidecar();
  const dataDir = directory();
  const fixture = join(dataDir, "src");
  mkdirSync(fixture);
  const reason = "Cannot pause routines at startup while routine delivery is unresolved";
  const warning = "Core v5 watch skipped for alpha: workspace is unavailable or not a directory";
  const secret = "private exception text";
  writeFileSync(join(fixture, "daemon.ts"), [
    "export function runCli() {",
    `  console.error(${JSON.stringify(warning)})`,
    `  console.error(${JSON.stringify(`Botling core command failed: "${reason}"`)})`,
    `  console.error(${JSON.stringify(`Botling core command failed: "${secret}"`)})`,
    `  console.error(${JSON.stringify(`Core v5 watch skipped for alpha: ${secret}`)})`,
    "  process.exitCode = 1",
    "}",
  ].join("\n"));
  const audit = vi.fn();
  const subscribe = vi.spyOn(PilotSocket.prototype, "subscribe");
  cleanups.push(() => { subscribe.mockRestore(); });
  const client = createV5CoreClient({
    dataDir, out: resolve("out"), audit, onEvent: vi.fn(),
    env: { BOTLING_CORE_V5_ROOT: dataDir, BOTLING_CORE_V5_NODE: process.execPath },
  });
  cleanups.push(() => client.stop());
  client.start();
  const message = `Core v5 startup failed: ${reason}`;
  expect(await client.request({ type: "chat.snapshot" })).toMatchObject({
    ok: false, error: { code: "core_unavailable", message },
  });
  expect(subscribe).not.toHaveBeenCalled();
  expect(audit.mock.calls.flat()).toEqual(expect.arrayContaining([warning, message]));
  expect(audit.mock.calls.flat().join("\n")).not.toContain(secret);
});

it("adds GUI executable paths while preserving absolute PATH order and removing duplicates", () => {
  const spec = sidecarSpec({ HOME: "/Users/pilot", PATH: ["/usr/bin", "relative", "/opt/homebrew/bin", "/usr/bin", ""].join(delimiter) },
    "/checkout/core-v5", { state: "/state", workspace: "/workspace" });
  const env: NodeJS.ProcessEnv = spec.env;
  const paths = env.PATH?.split(delimiter) ?? [];
  expect(paths.slice(0, 2)).toEqual(["/usr/bin", "/opt/homebrew/bin"]);
  expect(paths).toEqual(expect.arrayContaining(["/Users/pilot/.local/bin", "/usr/local/bin", "/bin"]));
  expect(paths.every((path) => path.startsWith("/"))).toBe(true);
  expect(new Set(paths).size).toBe(paths.length);
});

it("rejects aliased, shared, relative and UTF-8 overlong state paths", () => {
  const root = directory();
  const alias = join(root, "alias");
  symlinkSync(root, alias);
  expect(() => pilotSocket(alias)).toThrow(/private/);
  expect(() => pilotSocket("relative")).toThrow(/absolute/);
  const wide = join(root, "界".repeat(30));
  mkdirSync(wide, { mode: 0o700 });
  expect(() => pilotSocket(wide)).toThrow(/104 bytes/);
  chmodSync(wide, 0o755);
  expect(() => pilotSocket(wide)).toThrow(/private/);
});

it("limits requests and subscriptions to the pilot window's current top frame", async () => {
  const frame = { url: pilotPage };
  const sender = { id: 17, mainFrame: frame };
  const post = vi.fn(async () => ({ ok: true as const, value: [] }));
  const connect = vi.fn();
  const ipc = pilotIpc(17, { post, connect, inventory: { machines: [{ id: "local", label: "Local" }], defaultMachine: "local" } });
  for (const bad of [
    { sender, senderFrame: null },
    { sender, senderFrame: { ...frame } },
    { sender: { id: 99, mainFrame: frame }, senderFrame: frame },
    { sender: { id: 17, mainFrame: { url: pilotPage + "-other" } }, senderFrame: { url: pilotPage + "-other" } },
  ]) {
    await expect(ipc.post(bad, { input: { type: "bots" } })).resolves.toEqual({ ok: false, status: 403 });
    expect(() => ipc.connect(bad, {})).toThrow();
  }
  expect(post).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  await expect(ipc.post({ sender, senderFrame: frame }, { input: { type: "bots" } })).resolves.toMatchObject({ ok: true });
  ipc.connect({ sender, senderFrame: frame }, {});
  expect(connect).toHaveBeenCalledTimes(1);
});

it.each([
  { label: "rejects 1024 CJK characters before calling the socket", text: "界".repeat(1024), bytes: 3083, accepted: false },
  {
    label: "accepts exactly 2048 JSON bytes", text: "界".repeat(506) + "\n" + "a".repeat(517),
    bytes: 2048, accepted: true,
  },
])("frame pin IPC $label", async ({ text, bytes, accepted }) => {
  const frame = { url: pilotPage };
  const sender = { id: 17, mainFrame: frame };
  const post = vi.fn(async () => ({ ok: true as const, value: null }));
  const ipc = pilotIpc(17, {
    post, connect: vi.fn(), inventory: { machines: [{ id: "local", label: "Local" }], defaultMachine: "local" },
  });
  const input = { type: "framePin", id: "demo", pluginId: "botling.board", revision: "1.0.0+sha.abc",
    contribution: "botling.board.pin", frameId: "pin_1", text };
  expect(text).toHaveLength(1024);
  expect(Buffer.byteLength(JSON.stringify({ text }), "utf8")).toBe(bytes);
  const result = await ipc.post({ sender, senderFrame: frame }, { input });
  if (accepted) {
    expect(result).toEqual({ ok: true, value: null });
    expect(post).toHaveBeenCalledExactlyOnceWith("local", input);
  } else {
    expect(result).toEqual({ ok: false, status: 400 });
    expect(post).not.toHaveBeenCalled();
  }
});

function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

async function fixture(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  server.listen(path);
  await once(server, "listening");
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
  cleanups.push(close);
  return close;
}

const project = { id: "constructor", name: "Pilot fixture" };
function snapshot(messages: { id: number; role: "user"; text: string }[] = []) {
  return { project, messages, workers: [], approvals: [], nextBefore: null, halted: false, permissions: { reply: true, approve: true } };
}

function readyStream(res: ServerResponse, status = 200, contentType = "text/event-stream") {
  res.writeHead(status, { "Content-Type": contentType });
  res.write("event: ready\ndata: {}\n\n");
}

async function wireFixture({
  path = pilotSocket(directory()),
  capabilities = (res: ServerResponse) => json(res, { desktopProtocol: 1 }),
  stream = readyStream,
  reply = (res: ServerResponse) => json(res, [project]),
}: {
  path?: string;
  capabilities?: (res: ServerResponse) => void;
  stream?: (res: ServerResponse) => void;
  reply?: (res: ServerResponse) => void;
} = {}) {
  await fixture(path, (req, res) => {
    if (req.url === "/api/capabilities") return capabilities(res);
    if (req.url === "/api/events") return stream(res);
    reply(res);
  });
  const client = new PilotSocket(path, 10_000);
  cleanups.push(() => client.close());
  const events: PilotEvent[] = [];
  client.subscribe((event) => events.push(event));
  return { client, events };
}

function pilotRequests(path: string) {
  return vi.mocked(request).mock.results.flatMap((result) =>
    result.type === "return" && result.value.path === path ? [result.value] : []);
}

it("keeps the replacement stream ready when the retired stream closes late", async () => {
  const { client, events } = await wireFixture();
  await vi.waitFor(() => expect(events).toEqual([{ type: "ready" }]));
  const [retiring] = pilotRequests("/api/events");
  const retired = deferred<void>();
  const emit = retiring.emit;
  const delayClose = vi.spyOn(retiring, "emit").mockImplementation((event, ...args) => {
    if (event !== "close") return Reflect.apply(emit, retiring, [event, ...args]);
    retired.resolve();
    return true;
  });
  try {
    const replacing = client.reconnect();
    await retired.promise;
    await expect(replacing).resolves.toBe(true);
  } finally {
    delayClose.mockRestore();
  }
  retiring.emit("close");

  const subscribe = vi.fn();
  client.subscribe(subscribe);
  expect(subscribe).toHaveBeenCalledExactlyOnceWith({ type: "ready" });
  expect(events).toEqual([{ type: "ready" }, { type: "offline" }, { type: "ready" }]);
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: true, value: [project] });
  expect(pilotRequests("/api/events")).toHaveLength(2);
});

it("ignores the retired capabilities reply while the replacement probe is in flight", async () => {
  const oldProbe = deferred<ServerResponse>();
  const newProbe = deferred<ServerResponse>();
  const path = pilotSocket(directory());
  let probes = 0;
  await fixture(path, (req, res) => {
    if (req.url === "/api/capabilities") {
      (++probes === 1 ? oldProbe : newProbe).resolve(res);
      return;
    }
    if (req.url === "/api/events?surfaces=1") return readyStream(res);
    json(res, null, 404);
  });
  const client = new PilotSocket(path);
  cleanups.push(() => client.close());
  const events: PilotEvent[] = [];
  client.subscribe((event) => events.push(event));
  const stale = await oldProbe.promise;
  const [requestForStale] = pilotRequests("/api/capabilities");
  const staleEnded = deferred<void>();
  requestForStale.once("response", (res) => res.once("end", () => staleEnded.resolve()));

  const replacing = client.reconnect();
  const fresh = await newProbe.promise;
  json(stale, { desktopProtocol: 1, surfaceDesktop: false });
  await staleEnded.promise;
  await flush();
  expect(pilotRequests("/api/events")).toHaveLength(0);

  const subscribe = vi.fn();
  client.subscribe(subscribe);
  json(fresh, { desktopProtocol: 1, surfaceDesktop: true });
  await expect(replacing).resolves.toBe(true);
  expect(events).toEqual([{ type: "offline" }, { type: "ready", surfaces: true }]);
  expect(pilotRequests("/api/capabilities")).toHaveLength(2);
  expect(pilotRequests("/api/events?surfaces=1")).toHaveLength(1);
});

it("waits for the replacement core's fresh SSE ready before resolving restart and accepting requests", async () => {
  const firstReady = deferred<void>();
  const newDaemon = deferred<void>();
  const newStream = deferred<ServerResponse>();
  let generation = 0;
  const path = pilotSocket(directory());
  await fixture(path, (req, res) => {
    if (req.url === "/api/capabilities") return json(res, { desktopProtocol: 1 });
    if (req.url === "/api/events") {
      if (generation === 1) return readyStream(res);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders();
      newStream.resolve(res);
      return;
    }
    json(res, [project]);
  });
  const client = new PilotSocket(path);
  const pool = pilotConnections(() => localPilotConnection(client, () => ({
    ready: ++generation === 1 ? Promise.resolve(true) : newDaemon.promise.then(() => true),
    stop: async () => {},
  })), (event) => { if (event.type === "ready") firstReady.resolve(); });
  cleanups.push(pool.close);
  pool.connect("local");
  await firstReady.promise;
  const restarted = vi.fn();
  const restarting = pool.restartLocalSidecar(() => true).then(restarted);
  newDaemon.resolve();
  const res = await Promise.race([newStream.promise, restarting.then(() => { throw new Error("Core restart resolved before SSE"); })]);
  expect(restarted).not.toHaveBeenCalled();
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: false, status: 503 });
  res.write("event: ready\ndata: {}\n\n");
  await restarting;
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: true, value: [project] });
});

it("refuses requests when a connected pilot's state directory becomes shared", async () => {
  const path = pilotSocket(directory());
  const stream = deferred<ServerResponse>();
  const reply = vi.fn((res: ServerResponse) => json(res, [project]));
  const { client, events } = await wireFixture({ path, reply, stream(res) {
    readyStream(res);
    stream.resolve(res);
  } });
  await vi.waitFor(() => expect(events).toContainEqual({ type: "ready" }));

  chmodSync(dirname(path), 0o755);
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: false, status: 503 });
  expect(reply).not.toHaveBeenCalled();

  (await stream.promise).destroy();
  await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: "offline" }));
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: false, status: 503 });
});

it("re-checks the private directory after the capability reply before opening the event stream", async () => {
  const path = pilotSocket(directory());
  const stream = vi.fn(readyStream);
  const { client, events } = await wireFixture({ path, stream, capabilities(res) {
    json(res, { desktopProtocol: 1 });
    chmodSync(dirname(path), 0o755);
  } });
  await vi.waitFor(() => expect(events).toContainEqual({ type: "offline" }));
  expect(stream).not.toHaveBeenCalled();
  expect(events).not.toContainEqual({ type: "ready" });
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: false, status: 503 });
});

it("pins a text note and takes it down through the core's operator frame-records routes", async () => {
  const path = pilotSocket(directory());
  const seen: { url?: string; body: unknown }[] = [];
  await fixture(path, (req, res) => {
    if (req.url === "/api/capabilities") return json(res, { desktopProtocol: 1 });
    if (req.url === "/api/events") return readyStream(res);
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
      json(res, null);
    });
  });
  const client = new PilotSocket(path, 10_000);
  cleanups.push(() => client.close());
  const events: PilotEvent[] = [];
  client.subscribe((event) => events.push(event));
  await vi.waitFor(() => expect(events).toContainEqual({ type: "ready" }));
  const pin = { type: "framePin", id: "demo", pluginId: "botling.board", revision: "1.0.0+sha.abc", contribution: "botling.board.pin",
    frameId: "pin_1", text: "Ship it" } as const;
  await expect(client.post(pin)).resolves.toEqual({ ok: true, value: null });
  await expect(client.post({ type: "frameUnpin", id: "demo", frameId: "pin_1" })).resolves.toEqual({ ok: true, value: null });
  expect(seen).toEqual([
    { url: "/api/bots/demo/frame-records", body: { pluginId: "botling.board", revision: "1.0.0+sha.abc", slot: "pinItems",
      contribution: "botling.board.pin", id: "pin_1", fallback: "Ship it", data: { text: "Ship it" } } },
    { url: "/api/bots/demo/frame-records/remove", body: { id: "pin_1" } },
  ]);
  await expect(client.post({ ...pin, slot: "chatCards" })).resolves.toEqual({ ok: false, status: 400 });
  await expect(client.post({ ...pin, text: "" })).resolves.toEqual({ ok: false, status: 400 });
});

it("pins a plugin card with its own data and refuses what the core could not call", async () => {
  const path = pilotSocket(directory());
  const seen: { url?: string; body: unknown }[] = [];
  await fixture(path, (req, res) => {
    if (req.url === "/api/capabilities") return json(res, { desktopProtocol: 1 });
    if (req.url === "/api/events") return readyStream(res);
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
      json(res, null);
    });
  });
  const client = new PilotSocket(path, 10_000);
  cleanups.push(() => client.close());
  const events: PilotEvent[] = [];
  client.subscribe((event) => events.push(event));
  await vi.waitFor(() => expect(events).toContainEqual({ type: "ready" }));
  const data = { text: "Card note", n: 1, nested: { list: ["a", null, true] } };
  const card = { type: "framePinCard", id: "demo", pluginId: "pilot-sample", revision: "1.0.0+sha.abc",
    contribution: "pilot-sample.pin", frameId: "pin_card", fallback: "A card", data } as const;
  await expect(client.post(card)).resolves.toEqual({ ok: true, value: null });
  expect(seen.at(-1)).toEqual({ url: "/api/bots/demo/frame-records", body: { pluginId: "pilot-sample", revision: "1.0.0+sha.abc",
    slot: "pinItems", contribution: "pilot-sample.pin", id: "pin_card", fallback: "A card", data } });
  const count = seen.length;
  const refused = [
    { ...card, slot: "chatCards" }, { ...card, messageId: 1 }, { ...card, frameId: "a/b" }, { ...card, id: "" },
    { ...card, fallback: "" }, { ...card, fallback: "x\u0000y" }, { ...card, data: "x".repeat(2047) },
    { ...card, contribution: "Not Valid" }, { ...card, revision: "../x" }, { ...card, data: undefined },
  ];
  for (const input of refused) await expect(client.post(input), JSON.stringify(input).slice(0, 80)).resolves.toEqual({ ok: false, status: 400 });
  await expect(client.post({ ...card, data: "x".repeat(2046) })).resolves.toEqual({ ok: true, value: null });
  expect(seen.length).toBe(count + 1);
});

it("rejects a valid snapshot for a different project", async () => {
  const { client, events } = await wireFixture({ reply: (res) => json(res, snapshot()) });
  await vi.waitFor(() => expect(events).toContainEqual({ type: "ready" }));
  await expect(client.post({ type: "snapshot", id: "another-project" })).resolves.toEqual({ ok: false, status: 502 });
});

it.each([
  [302, "application/json"],
  [200, "text/plain"],
  [409, "application/json"],
  [415, "text/plain"],
])("rejects a JSON reply with status %i and type %s", async (status, contentType) => {
  const { client, events } = await wireFixture({ reply(res) {
    res.writeHead(status, { "Content-Type": contentType });
    res.end(JSON.stringify([project]));
  } });
  await vi.waitFor(() => expect(events).toContainEqual({ type: "ready" }));
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: false, status: status >= 400 ? status : 502 });
});

it.each([
  [201, "text/event-stream"],
  [200, "text/plain"],
])("stays offline when the event stream responds with status %i and type %s", async (status, contentType) => {
  const { client, events } = await wireFixture({ stream: (res) => readyStream(res, status, contentType) });
  await vi.waitFor(() => expect(events).toContainEqual({ type: "offline" }));
  expect(events).not.toContainEqual({ type: "ready" });
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: false, status: 503 });
});

it("accepts a valid 8 MiB JSON response and rejects the same response one byte over", async () => {
  const limit = 8 * 1024 * 1024;
  const envelopeBytes = Buffer.byteLength(JSON.stringify([{ id: project.id, name: "" }]));
  let body = JSON.stringify([{ id: project.id, name: "x".repeat(limit - envelopeBytes) }]);
  const { client, events } = await wireFixture({ reply(res) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
  } });
  await vi.waitFor(() => expect(events).toContainEqual({ type: "ready" }));
  await expect(client.post({ type: "bots" })).resolves.toMatchObject({ ok: true });
  body += " ";
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: false, status: 502 });
});

it.each(["complete", "unterminated"])("disconnects on a %s event over 64 KiB", async (frame) => {
  const stream = deferred<ServerResponse>();
  const { client, events } = await wireFixture({ stream(res) {
    readyStream(res);
    stream.resolve(res);
  } });
  await vi.waitFor(() => expect(events).toContainEqual({ type: "ready" }));

  const res = await stream.promise;
  const header = "event: plugins\ndata: ";
  res.write(header + "x".repeat(64 * 1024 - header.length));
  // Cross the limit in one small HTTP chunk with the delimiter for the complete case.
  res.write(frame === "complete" ? "x\n\n" : "x");
  await vi.waitFor(() => expect(events).toContainEqual({ type: "offline" }));
  expect(events).not.toContainEqual({ type: "plugins" });
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: false, status: 503 });
});

it("delivers changed events with 128 project IDs and discards events with 129", async () => {
  const projectIds = Array.from({ length: 128 }, (_, index) => `project-${index}`);
  const { events } = await wireFixture({ stream(res) {
    readyStream(res);
    for (const ids of [projectIds, [...projectIds, "extra"]]) {
      res.write(`event: changed\ndata: ${JSON.stringify({ projectIds: ids })}\n\n`);
    }
    res.write("event: refresh\ndata: {}\n\n");
  } });
  await vi.waitFor(() => expect(events).toContainEqual({ type: "refresh" }));
  expect(events).toEqual([{ type: "ready" }, { type: "changed", projectIds }, { type: "refresh" }]);
});

it("replays the same message body after losing a reply and refreshes the selected snapshot and plugins on reconnection", async () => {
  const path = pilotSocket(directory());
  const calls: { host?: string; url?: string; method?: string }[] = [];
  const payloads: { requestId: string; text: string }[] = [];
  const rows: { id: number; role: "user"; text: string }[] = [];
  let version = "1.0.0";
  let daemonProtocol = 1;
  function handler(req: IncomingMessage, res: ServerResponse) {
    calls.push({ host: req.headers.host, url: req.url, method: req.method });
    switch (req.url) {
      case "/api/capabilities": return json(res, { desktopProtocol: daemonProtocol });
      case "/api/events":
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("event: ready\r\n");
        res.write("data: {}\r\n\r\n");
        return;
      case "/api/bots": return json(res, [project]);
      case "/api/plugins": return json(res, [{ pluginId: "fixture", revision: version, version }]);
      case "/api/bots/constructor/snapshot": return json(res, snapshot(rows));
      case "/api/bots/constructor/messages": {
        const chunks: Buffer[] = [];
        req.on("data", (value: Buffer) => chunks.push(value));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const prior = payloads.find(({ requestId }) => requestId === body.requestId);
          payloads.push(body);
          if (prior) json(res, rows[0], 200);
          else {
            rows.push({ id: 1, role: "user", text: body.text });
            res.destroy();
          }
        });
        return;
      }
      default: return json(res, {}, 404);
    }
  }

  const stop = await fixture(path, handler);
  const client = new PilotSocket(path, 5);
  cleanups.push(() => client.close());
  let receive: Parameters<PilotBridge["subscribe"]>[0] = () => undefined;
  const model = new PilotModel({
    post: (input) => client.post(input),
    subscribe(listener) { receive = listener; return () => undefined; },
    connect: async () => client.subscribe((event) => receive({ ...event, machineId: "local" })),
  });
  const writes = new PilotWrites(model);
  model.connect();
  await vi.waitFor(() => expect(model.get().snapshot?.project).toEqual(project));
  expect(model.get().plugins[0]?.version).toBe("1.0.0");
  const beforeBad = calls.length;
  for (const invalid of [
    { type: "snapshot", id: "../bots" },
    { type: "snapshot", id: project.id, before: 0 },
    { type: "send", id: project.id, text: "x" },
    { type: "send", id: project.id, requestId: "invalid", text: "a\u0000b" },
    { type: "send", id: project.id, requestId: "invalid", text: "\uD801" },
    { type: "bots", socketPath: "/tmp/daily.sock", method: "POST", headers: { Host: "other" } },
    { type: "decide", id: project.id, decision: { kind: "approve", version: 0, decision: "allow" } },
  ]) await expect(client.post(invalid)).resolves.toEqual({ ok: false, status: 400 });
  expect(calls.slice(beforeBad).every(({ method }) => method === "GET")).toBe(true);

  const text = ("\u0001\n中😀").repeat(1638) + "中\u0001";
  expect(text.length).toBe(8192);
  const input = { type: "send", id: project.id, requestId: "__proto__", text } satisfies PilotInput;
  const first = writes.run("send", () => input);
  await expect(writes.run("send", () => input)).resolves.toBeUndefined();
  await expect(first).resolves.toEqual({ ok: false, status: 503 });
  expect(writes.pending("send")).toEqual(input);
  await expect(writes.run("send", () => { throw new Error("retry replaced its request"); })).resolves.toMatchObject({ ok: true });
  expect(payloads).toEqual([{ requestId: "__proto__", text }, { requestId: "__proto__", text }]);
  expect(rows).toHaveLength(1);
  expect(calls.every(({ host }) => host === "localhost")).toBe(true);

  await stop();
  await vi.waitFor(() => expect(model.get().online).toBe(false));
  rows.push({ id: 2, role: "user", text: "written while disconnected" });
  version = "2.0.0";
  daemonProtocol = 9;
  await fixture(path, handler);
  const probes = calls.filter(({ url }) => url === "/api/capabilities").length;
  await vi.waitFor(() => expect(calls.filter(({ url }) => url === "/api/capabilities").length).toBeGreaterThan(probes));
  expect(model.get().online).toBe(false);
  await expect(client.post(input)).resolves.toEqual({ ok: false, status: 503 });
  daemonProtocol = 1;
  await vi.waitFor(() => {
    expect(model.get().online).toBe(true);
    expect(model.get().snapshot?.messages.at(-1)?.text).toBe("written while disconnected");
    expect(model.get().plugins[0]?.version).toBe("2.0.0");
  });
});

it("does not apply a snapshot from an earlier project selection", async () => {
  const next = { id: "next", name: "Next project" };
  const held = deferred<{ ok: true; value: ReturnType<typeof snapshot> }>();
  const started = deferred<void>();
  let receive: Parameters<PilotBridge["subscribe"]>[0] = () => undefined;
  const model = new PilotModel({
    async post(input) {
      if (input.type === "bots") return { ok: true, value: [project, next] };
      if (input.type === "plugins") return { ok: true, value: [] };
      if (input.type === "snapshot" && input.id === project.id) {
        started.resolve();
        return held.promise;
      }
      return { ok: true, value: { ...snapshot(), project: next } };
    },
    subscribe(listener) { receive = listener; return () => undefined; },
    connect: async () => receive({ type: "ready", machineId: "local" }),
  });
  const selected: string[] = [];
  model.listen(() => {
    const shown = model.get().snapshot?.project.id;
    if (shown) selected.push(shown);
  });
  model.connect();
  await started.promise;
  model.select(next.id);
  held.resolve({ ok: true, value: snapshot() });
  await vi.waitFor(() => expect(model.get().snapshot?.project).toEqual(next));
  expect(new Set(selected)).toEqual(new Set([next.id]));
});

it("validates and forwards engine picks and project Surface grants through the Pilot socket", async () => {
  const path = pilotSocket(directory());
  const seen: { url?: string; method?: string; body: unknown }[] = [];
  const models = [{ id: "gpt-example", name: "GPT Example", efforts: ["high"] }];
  await fixture(path, (req, res) => {
    if (req.url === "/api/capabilities") return json(res, { desktopProtocol: 1, surfaceDesktop: true });
    if (req.url === "/api/events?surfaces=1") return readyStream(res);
    if (req.url === "/api/engines/codex/models") return json(res, models);
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ url: req.url, method: req.method, body: JSON.parse(Buffer.concat(chunks).toString()) });
      json(res, null);
    });
  });
  const client = new PilotSocket(path, 10_000);
  cleanups.push(() => client.close());
  const ready = deferred<PilotEvent>();
  client.subscribe((event) => ready.resolve(event));
  expect(await ready.promise).toEqual({ type: "ready", surfaces: true });
  await expect(client.post({ type: "engineModels", engine: "codex" })).resolves.toEqual({ ok: true, value: models });
  const choice = { engine: "codex", model: "gpt-example", effort: "high" };
  const send = { type: "send", id: "test", requestId: "send", text: "Hello", ...choice };
  const grant = { type: "surfaceGrant", id: "test", pluginId: "botling.note", revision: "1", surfaceGranted: true };
  await expect(client.post(send)).resolves.toMatchObject({ ok: true });
  await expect(client.post({ type: "dispatch", id: "test", requestId: "worker", task: "Work", ...choice }))
    .resolves.toMatchObject({ ok: true });
  await expect(client.post(grant)).resolves.toMatchObject({ ok: true });
  const patch = { defaultWorkerEngine: "codex", defaultWorkerModel: "gpt-example", defaultWorkerEffort: "high" };
  const defaults = { type: "workerDefaults", id: "test", patch };
  await expect(client.post(defaults)).resolves.toMatchObject({ ok: true });
  for (const input of [
    { ...defaults, id: ".." }, { ...defaults, patch: {} }, { ...defaults, patch: { cwd: "/tmp" } },
    { ...defaults, patch: { defaultWorkerModel: "a".repeat(201) } },
  ]) {
    await expect(client.post(input)).resolves.toEqual({ ok: false, status: 400 });
  }
  await expect(client.post({ ...send, engine: "mock" })).resolves.toEqual({ ok: false, status: 400 });
  await expect(client.post({ ...send, model: "a".repeat(201) })).resolves.toEqual({ ok: false, status: 400 });
  await expect(client.post({ ...grant, id: ".." })).resolves.toEqual({ ok: false, status: 400 });
  await expect(client.post({ ...grant, capabilities: ["workers"] })).resolves.toEqual({ ok: false, status: 400 });
  expect(seen).toEqual([
    { method: "POST", url: "/api/bots/test/messages", body: { requestId: "send", text: "Hello", ...choice } },
    { method: "POST", url: "/api/bots/test/workers", body: { requestId: "worker", task: "Work", ...choice } },
    { method: "POST", url: "/api/bots/test/plugin-grants", body: { pluginId: "botling.note", revision: "1", surfaceGranted: true } },
    { method: "PATCH", url: "/api/bots/test", body: patch },
  ]);
});

async function settingsFixture(forwarded: boolean) {
  const path = pilotSocket(directory());
  const seen: { url?: string; method?: string; body: unknown }[] = [];
  const state = { reply: null as unknown };
  await fixture(path, (req, res) => {
    if (req.url === "/api/capabilities") return json(res, { desktopProtocol: 1, ...(forwarded && { sshUnix: true }) });
    if (req.url === "/api/events") return readyStream(res);
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ url: req.url, method: req.method, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined });
      json(res, state.reply);
    });
  });
  chmodSync(path, 0o600);
  const client = new PilotSocket(path, 10_000, forwarded ? { available: () => true } : undefined);
  cleanups.push(() => client.close());
  const ready = deferred<PilotEvent>();
  client.subscribe((event) => ready.resolve(event));
  expect(await ready.promise).toEqual({ type: "ready" });
  return { client, seen, state };
}

it("validates project settings, forwards them as one PATCH and returns the core's saved row", async () => {
  const { client, seen, state } = await settingsFixture(false);
  const folder = "/Users/pilot/專案 #1";
  const saved = { id: "test", name: "Renamed", role: "project", cwd: folder, permissionMode: "workspace-write", defaultWorkerEngine: null };
  state.reply = { ...saved, sessionSecret: "dropped" };
  const settings = { type: "projectSettings", id: "test", name: "Renamed", cwd: folder, permissionMode: "workspace-write" };
  await expect(client.post(settings)).resolves.toEqual({ ok: true, value: saved });
  state.reply = { ...saved, cwd: null, permissionMode: "full" };
  await expect(client.post({ type: "projectSettings", id: "test", cwd: null, permissionMode: "full" }))
    .resolves.toEqual({ ok: true, value: { ...saved, cwd: null, permissionMode: "full" } });
  for (const input of [
    { type: "projectSettings", id: "test" }, { ...settings, id: ".." }, { ...settings, id: "constructor/../x" },
    { ...settings, permissionMode: "bypassPermissions" }, { ...settings, permissionMode: null },
    { ...settings, cwd: "relative/path" }, { ...settings, cwd: "" }, { ...settings, cwd: "/a\u0000b" },
    { ...settings, cwd: "/" + "a".repeat(4096) }, { ...settings, name: "" }, { ...settings, name: "界".repeat(129) },
    { ...settings, name: null }, { ...settings, defaultWorkerEngine: "codex" }, { ...settings, role: "main" },
  ]) await expect(client.post(input), JSON.stringify(input).slice(0, 80)).resolves.toEqual({ ok: false, status: 400 });
  await expect(client.post({ ...settings, cwd: "/" + "a".repeat(4095), name: "界".repeat(128) })).resolves.toMatchObject({ ok: true });
  for (const reply of [{ ...saved, id: "other" }, { ...saved, permissionMode: "sudo" }, null]) {
    state.reply = reply;
    await expect(client.post({ type: "projectSettings", id: "test", permissionMode: "ask" })).resolves.toEqual({ ok: false, status: 502 });
  }
  state.reply = { ...snapshot(), project: { ...saved, id: project.id } };
  await expect(client.post({ type: "snapshot", id: project.id })).resolves.toMatchObject({
    ok: true, value: { project: { id: project.id, cwd: folder, permissionMode: "workspace-write" } },
  });
  state.reply = [saved];
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: true, value: [saved] });
  const patch = (body: object) => ({ method: "PATCH", url: "/api/bots/test", body });
  expect(seen).toEqual([
    patch({ name: "Renamed", cwd: folder, permissionMode: "workspace-write" }), patch({ cwd: null, permissionMode: "full" }),
    patch({ name: "界".repeat(128), cwd: "/" + "a".repeat(4095), permissionMode: "workspace-write" }),
    ...Array(3).fill(patch({ permissionMode: "ask" })),
    { method: "GET", url: `/api/bots/${project.id}/snapshot`, body: undefined },
    { method: "GET", url: "/api/bots", body: undefined },
  ]);
});

it("keeps a remote core's project folder off the pilot and refuses folder changes over SSH", async () => {
  const { client, seen, state } = await settingsFixture(true);
  const saved = { id: "test", name: "Remote", role: "project", cwd: "/home/remote/project", permissionMode: "full" };
  for (const cwd of ["/home/remote/other", null]) {
    await expect(client.post({ type: "projectSettings", id: "test", cwd })).resolves.toEqual({ ok: false, status: 403 });
    await expect(client.post({ type: "projectSettings", id: "test", cwd, permissionMode: "full" })).resolves.toEqual({ ok: false, status: 403 });
  }
  expect(seen).toEqual([]);
  state.reply = saved;
  const { cwd: _cwd, ...remote } = saved;
  await expect(client.post({ type: "projectSettings", id: "test", permissionMode: "full" })).resolves.toEqual({ ok: true, value: remote });
  state.reply = { ...snapshot(), project: { ...saved, id: project.id } };
  const view = await client.post({ type: "snapshot", id: project.id });
  expect(view).toMatchObject({ ok: true, value: { project: { ...remote, id: project.id } } });
  expect(view.ok && Object.hasOwn((view.value as { project: object }).project, "cwd")).toBe(false);
  state.reply = [saved, { id: "other", name: "Other", cwd: null }];
  const list = await client.post({ type: "bots" });
  expect(list).toEqual({ ok: true, value: [remote, { id: "other", name: "Other" }] });
  expect(seen).toEqual([
    { method: "PATCH", url: "/api/bots/test", body: { permissionMode: "full" } },
    { method: "GET", url: `/api/bots/${project.id}/snapshot`, body: undefined },
    { method: "GET", url: "/api/bots", body: undefined },
  ]);
});

/** A Core v5 for the Phase 2A inputs: records every request (and its stream URL), answers uploads, sends one live frame. */
async function coreV5Fixture(forwarded: boolean, liveSteps = true) {
  const path = pilotSocket(directory());
  const seen: { url?: string; method?: string; type?: string; body: string }[] = [];
  const streams: string[] = [];
  const state = { upload: null as unknown };
  await fixture(path, (req, res) => {
    if (req.url === "/api/capabilities") return json(res, { desktopProtocol: 1, liveSteps, ...(forwarded && { sshUnix: true }) });
    if (req.url?.startsWith("/api/events")) {
      streams.push(req.url);
      readyStream(res);
      res.write(`event: live\ndata: ${JSON.stringify({ projectId: "p1", lane: "coordinator", id: 5, seq: 1, textDelta: "Hi" })}\n\n`);
      res.write(`event: live\ndata: ${JSON.stringify({ projectId: "p1", lane: "other", id: 5, seq: 2 })}\n\n`);
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ url: req.url, method: req.method, type: req.headers["content-type"], body: Buffer.concat(chunks).toString("utf8") });
      json(res, state.upload);
    });
  });
  chmodSync(path, 0o600);
  const frames: unknown[] = [];
  const client = new PilotSocket(path, 10_000, forwarded ? { available: () => true } : undefined, { onLive: (frame) => frames.push(frame) });
  cleanups.push(() => client.close());
  const ready = deferred<PilotEvent>();
  client.subscribe((event) => ready.resolve(event));
  expect(await ready.promise).toEqual({ type: "ready" });
  for (let i = 0; i < 10; i += 1) await flush();
  return { client, seen, streams, frames, state };
}

const localOnlyInputs = [
  { type: "messageMeta", id: "p1", messageId: 2, meta: { key: "reactions", version: 0, value: [{ emoji: "👍", actor: "user" }] } },
  { type: "workerCancel", id: "p1", workerId: "w1" },
  { type: "workerMessage", id: "p1", workerId: "w1", text: "Follow up" },
  { type: "subBotCreate", id: "p1", childId: "child", name: "Discuss", kind: "discussion" },
  { type: "subBotClose", id: "child" },
  { type: "routineList", id: "p1" },
  { type: "routineCreate", id: "p1", schedule: { kind: "once", requestId: "r1", task: "Remind me", at: "2030-01-01T01:00:00.000Z" } },
  { type: "routineHistory", id: "p1", routineId: "r1" },
  { type: "executionFolder", id: "p1" },
];
const upload = { name: "notes.txt", mimeType: "text/plain", bytes: Buffer.from("hello") };

it("refuses Core v5's local-only inputs and uploads over SSH, and asks a forwarded core for no live frames", async () => {
  const { client, seen, streams, frames } = await coreV5Fixture(true);
  for (const input of localOnlyInputs) await expect(client.post(input), input.type).resolves.toEqual({ ok: false, status: 403 });
  await expect(client.upload("p1", upload)).resolves.toEqual({ ok: false, status: 403 });
  expect(seen).toEqual([]);
  expect(streams).toEqual(["/api/events"]);
  expect(frames).toEqual([]);
});

it("validates the execution folder answer before giving it to the desktop", async () => {
  const { client, seen, state } = await coreV5Fixture(false);
  const command = { type: "executionFolder", id: "p1" };
  state.upload = { folder: "/tmp/project" };
  await expect(client.post(command)).resolves.toEqual({ ok: true, value: state.upload });
  state.upload = { folder: "../another-project" };
  await expect(client.post(command)).resolves.toEqual({ ok: false, status: 502 });
  await expect(client.post({ ...command, id: "../p1" })).resolves.toEqual({ ok: false, status: 400 });
  expect(seen.map(({ url }) => url)).toEqual(["/api/bots/p1/execution-folder", "/api/bots/p1/execution-folder"]);
});

it("routes Core v5's local-only inputs, streams live frames when the core has them, and checks uploads before sending", async () => {
  const { client, seen, streams, frames, state } = await coreV5Fixture(false);
  expect(streams).toEqual(["/api/events?live=1"]);
  // The frame of another lane does not parse and is dropped.
  expect(frames).toEqual([{ projectId: "p1", lane: "coordinator", id: 5, seq: 1, textDelta: "Hi" }]);
  for (const input of localOnlyInputs) await client.post(input);
  expect(seen.map((request) => `${request.method} ${request.url}`)).toEqual([
    "POST /api/bots/p1/messages/2/meta", "POST /api/bots/p1/workers/w1/cancel", "POST /api/bots/p1/workers/w1/messages",
    "POST /api/bots/p1/sub-bots", "POST /api/bots/child/sub-bots/close", "GET /api/bots/p1/routines",
    "POST /api/bots/p1/routines", "GET /api/bots/p1/routines/r1/history", "GET /api/bots/p1/execution-folder",
  ]);
  expect(JSON.parse(seen[3]!.body)).toEqual({ id: "child", name: "Discuss", kind: "discussion" });
  expect(JSON.parse(seen[4]!.body)).toEqual({});
  expect(JSON.parse(seen[6]!.body)).toMatchObject({ kind: "once", request_id: "r1", task: "Remind me" });
  seen.length = 0;
  for (const [projectId, file] of [
    ["../x", upload], ["p1", { ...upload, name: "a/b.txt" }], ["p1", { ...upload, name: "a\"b" }], ["p1", { ...upload, name: "a\nb" }],
    ["p1", { ...upload, name: "" }], ["p1", { ...upload, mimeType: "Text/Plain" }], ["p1", { ...upload, mimeType: "text" }],
  ] as const) await expect(client.upload(projectId, file), `${projectId} ${file.name} ${file.mimeType}`).resolves.toEqual({ ok: false, status: 400 });
  await expect(client.upload("p1", { ...upload, bytes: Buffer.alloc(0) })).resolves.toEqual({ ok: false, status: 413 });
  await expect(client.upload("p1", { ...upload, bytes: Buffer.alloc(16 * 1024 * 1024 + 1) })).resolves.toEqual({ ok: false, status: 413 });
  expect(seen).toEqual([]);
  const answer = { id: "00000000-0000-4000-8000-000000000001", sha256: "a".repeat(64), name: "notes.txt", mimeType: "text/plain", size: 5 };
  state.upload = answer;
  await expect(client.upload("p1", { ...upload, name: "筆記 1.txt" })).resolves.toEqual({ ok: true, value: answer });
  expect(seen[0]).toMatchObject({ method: "POST", url: "/api/bots/p1/attachments", type: expect.stringMatching(/^multipart\/form-data; boundary=/) });
  expect(seen[0]!.body).toContain('Content-Disposition: form-data; name="file"; filename="筆記 1.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n');
  state.upload = { ...answer, id: "not-a-uuid" };
  await expect(client.upload("p1", upload)).resolves.toEqual({ ok: false, status: 502 });
});

it("keeps the sub bot operation receipt and rejects invalid path IDs before sending", async () => {
  const { client, seen, state } = await coreV5Fixture(false);
  await expect(client.post({ type: "subBotClose", id: ".." })).resolves.toEqual({ ok: false, status: 400 });
  expect(seen).toEqual([]);
  state.upload = { id: "child", created: true };
  await expect(client.post(localOnlyInputs[3])).resolves.toEqual({ ok: true, value: state.upload });
  state.upload = { closed: true, parentBotId: "p1", returned: 0, stopped: 0 };
  await expect(client.post(localOnlyInputs[4])).resolves.toEqual({ ok: true, value: state.upload });
});

it("asks a local core without live steps for no live frames", async () => {
  const { streams, frames } = await coreV5Fixture(false, false);
  expect(streams).toEqual(["/api/events"]);
  expect(frames).toEqual([]);
});

it("rejects malformed Note socket paths and accepts Note events only on the local live subscription", async () => {
  const root = directory();
  const path = pilotSocket(root);
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url!);
    if (req.url?.startsWith("/api/events")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('event: ready\ndata: {}\n\nevent: note\ndata: {"botId":"p1","mtime":42}\n\n');
      res.write('event: changed\ndata: {"projectIds":["p1"]}\n\n');
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(req.url === "/api/capabilities"
      ? '{"desktopProtocol":1,"liveSteps":true,"sshUnix":true}' : '{"result":null}');
  });
  server.listen(path);
  await once(server, "listening");
  chmodSync(path, 0o600);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  const client = new PilotSocket(path, 10, undefined, { onLive() {} });
  const forwarded = new PilotSocket(path, 10, { available: () => true });
  cleanups.push(() => { client.close(); forwarded.close(); });
  const observe = (socket: PilotSocket) => {
    const events: PilotEvent[] = [];
    const seen = deferred();
    socket.subscribe((event) => {
      events.push(event);
      if (event.type === "changed") seen.resolve();
    });
    return { events, barrier: seen.promise };
  };
  const local = observe(client);
  const remote = observe(forwarded);
  await Promise.all([local.barrier, remote.barrier]);
  expect(local.events).toContainEqual({ type: "note", note: { botId: "p1", mtime: 42 } });
  expect(remote.events.some(({ type }) => type === "note")).toBe(false);
  expect(await client.note({ id: "p1", method: "read", input: {} })).toMatchObject({ ok: true });
  expect(await client.note({ id: "../p1", method: "read", input: {} })).toMatchObject({ status: 403 });
  expect(await forwarded.note({ id: "p1", method: "write", input: {} })).toMatchObject({ status: 403 });
  expect(await client.noteAsset("p1", "../note.md")).toMatchObject({ status: 403 });
  expect(await forwarded.noteAsset("p1", "fig.v2.png")).toMatchObject({ status: 403 });
  expect(paths.filter((url) => url.includes("/note"))).toEqual(["/api/bots/p1/note"]);
});

const noteSidecarFixture = `
import { createServer } from 'node:http';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
export function runCli(factory) {
  const stateDir = process.env.BOTLING_STATE_DIR;
  const notes = factory?.({ stateDir, bots: () => [{ id: 'p1', name: 'One' }], changed() {} });
  const socket = join(stateDir, 'botling.sock');
  const server = createServer(async (req, res) => {
    if (req.url.startsWith('/api/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: ready\\ndata: {}\\n\\n');
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/capabilities') {
      res.end(JSON.stringify({ desktopProtocol: 1, liveSteps: true }));
      return;
    }
    if (!notes) { res.statusCode = 404; res.end('{}'); return; }
    if (req.url.includes('note-assets')) {
      res.setHeader('content-type', 'application/octet-stream');
      res.end(notes.asset('p1', 'fig.v2.png'));
      return;
    }
    let text = '';
    for await (const chunk of req) text += chunk;
    const { method, input } = JSON.parse(text);
    res.end(JSON.stringify({ result: notes.call('p1', method, input) }));
  });
  server.listen(socket, () => {
    chmodSync(socket, 0o600);
    console.log('Botling core listening on Unix socket');
  });
  process.stdin.on('end', () => { notes?.close(); server.close(); server.closeAllConnections(); });
  process.stdin.resume();
}
if (import.meta.main) runCli();
`;

it("boots the adapter's sidecar with the Note extension and never reads its Notes from an SSH view", async () => {
  await useRealSidecar();
  const root = directory();
  const settings = pilotDirs(join(root, "profile"));
  const fakeCore = join(root, "core");
  mkdirSync(join(fakeCore, "src"), { recursive: true });
  writeFileSync(join(fakeCore, "src", "daemon.ts"), noteSidecarFixture);
  const input = { id: "p1", method: "write", input: { text: "local only" } };
  const { sidecarConnection, machinesFile } = await import("../../src/main-v3/v5-adapter/connection");
  const ssh = await import("../../src/main-v3/pilot/ssh");
  const forward = vi.spyOn(ssh, "startSshForward").mockImplementation(() => { throw new Error("Fixture has no SSH tunnel."); });
  cleanups.push(() => { forward.mockRestore(); });
  machinesFile(settings.profile).add({
    id: "remote", label: "Remote", host: "operator@127.0.0.1", socket: "/tmp/botling.sock", port: "22",
  });
  const ready = deferred();
  const connection = sidecarConnection({
    env: { BOTLING_CORE_V5_ROOT: fakeCore, BOTLING_CORE_V5_DATA_DIR: join(root, "profile"), BOTLING_CORE_V5_NODE: process.execPath },
    out: resolve("out"), dataDir: root, audit() {},
  })((event) => {
    if (event.type === "ready") ready.resolve();
    if (event.type === "offline" && event.reason) ready.reject(new Error(event.reason));
  });
  cleanups.push(connection.close);
  connection.connect();
  await ready.promise;
  expect(await connection.note?.(input)).toMatchObject({ ok: true, value: { saved: true } });
  connection.use?.("remote");
  expect(await connection.note?.(input)).toMatchObject({ ok: false, status: 403 });
  expect(await connection.noteAsset?.("p1", "fig.v2.png")).toMatchObject({ ok: false, status: 403 });
}, 15_000);
