// @vitest-environment node
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Host } from "../../../Web/host/src/host";
import { activate as terminal } from "../../builtin-plugins/botling.terminal/src/host";
import { activate as pinArea } from "../../builtin-plugins/botling.pin-area/src/host";
import { Command, type Event } from "../../src/contract";
import type { PilotInput, PilotResult, PilotSnapshot } from "../../src/contract/pilot";
import { PIN_AREA_PLUGIN, TERMINAL_PLUGIN } from "../../src/core/plugins/app-features";
import type { HostLauncher } from "../../src/core/plugins/host-client";
import type { HostSpec } from "../../src/core/plugins/registry";
import { V5CoreClient, type V5Event } from "../../src/main-v3/v5-adapter/client";
import { LocalStore } from "../../src/main-v3/v5-adapter/local-store";
import { PluginCompat } from "../../src/main-v3/v5-adapter/plugin-compat";
import { SHIPPED_PROGRAM_GRANTS } from "../../src/main-v3/v5-adapter/plugin-data";
import { PluginPrograms } from "../../src/main-v3/v5-adapter/plugin-programs";
import { V5_MACHINES } from "../../src/main-v3/v5-adapter/v5-exclusives";
import { readBuiltinPlugins } from "../../src/main-v3/v5-adapter/plugins-bridge";

vi.mock("node-pty", () => ({ spawn: vi.fn(() => { throw new Error("A test must supply the PTY."); }) }));

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup(beforeLoad?: (spec: HostSpec, inject: (message: Record<string, unknown>) => void) => void) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "adapter-programs-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const shipped = join(root, "builtin-plugins");
  const dataRoot = join(root, "storage");
  const folder = join(root, "project");
  mkdirSync(folder);
  const fontFile = join(root, "font");
  writeFileSync(fontFile, "font bytes");
  for (const [name, entry, web] of [[TERMINAL_PLUGIN, "main.js", "ui.js"], [PIN_AREA_PLUGIN, "dist/host.mjs", "dist/web.js"]] as const) {
    const dir = join(shipped, name);
    mkdirSync(join(dir, "dist"), { recursive: true });
    const source = join(__dirname, "..", "..", "builtin-plugins", name);
    cpSync(join(source, "package.json"), join(dir, "package.json"));
    writeFileSync(join(dir, entry), "/* host program */");
    writeFileSync(join(dir, web), "export default function activate() {}");
    if (name === PIN_AREA_PLUGIN) {
      cpSync(join(source, "skills"), join(dir, "skills"), { recursive: true });
      writeFileSync(join(dir, "dist", "pin-area.css"), "");
    }
  }

  const logs: unknown[] = [];
  const pty = {
    write: vi.fn(), resize: vi.fn(), kill: vi.fn(),
    onData: (fn: (output: string) => void) => { output = fn; return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
  };
  let output!: (value: string) => void;
  const spawn = vi.fn(() => pty);
  const seen: Event[] = [];
  const posts: PilotInput[] = [];
  const project = { id: "p1", role: "project", name: "Test project" } as const;
  let sendEvent!: (event: V5Event) => void;
  let onEvent: ((event: Event) => void) | undefined;
  let messages: PilotSnapshot["messages"] = [];
  const launch = vi.fn<HostLauncher>((_script, _cwd, _env, handlers) => {
    const inject = (message: unknown) => handlers.data(JSON.stringify(message) + "\n");
    const host = new Host(inject, async (spec) => spec.name === TERMINAL_PLUGIN
      ? async (api) => { await terminal(api, { spawnPty: spawn as never, fontFile }); }
      : pinArea);
    queueMicrotask(() => host.notify("ready", { pid: 1 }));
    return {
      pid: 1,
      write: (line) => {
        const message = JSON.parse(line);
        logs.push(message);
        if (message.method === "load") beforeLoad?.(message.params.plugins[0], inject);
        void host.receive(message);
      },
      terminate: async () => undefined,
    };
  });
  let active = "local";
  const scan = () => readBuiltinPlugins(shipped);
  const executionFolder = vi.fn(async (): Promise<PilotResult> => ({ ok: true, value: { folder } }));
  const client = new V5CoreClient({
    onEvent: ({ event }) => { seen.push(event); onEvent?.(event); }, audit: () => undefined, builtins: scan,
    store: new LocalStore(null, "en"), virtualPlugins: true,
    compat: (changed, program) => new PluginCompat({ dir: shipped, builtins: scan, audit: () => undefined, changed, program }),
    programs: (world, methods) => new PluginPrograms({
      shipped, dataRoot, script: "test-host", node: { command: "", launch }, grants: SHIPPED_PROGRAM_GRANTS, audit: () => undefined,
    }, world, methods),
    connection: (emit) => {
      sendEvent = emit;
      return {
        connect: () => undefined, upload: async () => ({ ok: false, status: 503 }), download: async () => ({ ok: false, status: 503 }),
        close: async () => undefined, machines: () => ({
          active, machines: ["local", "ssh"].map((id) => ({ id, label: id, online: true, removable: false })),
        }), use: (id) => { active = id; },
        post: async (input): Promise<PilotResult> => {
          posts.push(input);
          switch (input.type) {
            case "bots": return { ok: true, value: [project] };
            case "snapshot": return { ok: true, value: { project, messages, workers: [], approvals: [], nextBefore: null } };
            case "executionFolder": return executionFolder();
            case "plugins": return { ok: true, value: [] };
            case "send": return { ok: true, value: { id: 1 } };
            default: return { ok: false, status: 404 };
          }
        },
      };
    },
  });
  cleanups.push(() => client.stop());
  client.start();
  sendEvent({ type: "ready" });

  const call = (name: string, method: string, params: unknown, from: "frame" | "chat", frameOwner?: string) =>
    client.request(Command.parse({ type: "plugins.call", name, method, params, from }), undefined, frameOwner ? { plugin: frameOwner } : undefined);
  return {
    client, shipped, dataRoot, launch, call, logs, posts, seen, pty, spawn, folder, executionFolder, output: (data: string) => output(data),
    newMessages: (next: PilotSnapshot["messages"]) => { messages = next; sendEvent({ type: "changed", projectIds: [project.id] }); },
    onEvent: (listener: (event: Event) => void) => { onEvent = listener; },
  };
}

const snapshot = { type: "chat.snapshot", botId: "p1" } as const;
const open = { type: "open", botId: "p1" };

it("runs Terminal's actual host methods with a PTY in the project folder and sends output to its own frame", async () => {
  const f = setup();
  await f.client.call(snapshot);
  const frame = (params: unknown) => f.call(TERMINAL_PLUGIN, "terminal", params, "frame", TERMINAL_PLUGIN);
  expect(await frame({ type: "font" })).toMatchObject({ ok: true, result: { result: { font: Buffer.from("font bytes").toString("base64") } } });
  expect(await frame({ ...open, cwd: "/tmp" })).toMatchObject({ ok: false });
  expect(await frame({ ...open, botId: "absent" })).toMatchObject({ ok: false, error: { code: "not_found" } });
  const opened = await frame(open);
  if (!opened.ok) throw new Error(opened.error.message);
  const { sessionId } = (opened.result as { result: { sessionId: string } }).result;
  expect(f.posts).toContainEqual({ type: "executionFolder", id: "p1" });
  expect(f.spawn).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(Array), expect.objectContaining({ cwd: f.folder }));
  expect(await frame({ type: "list", botId: "p1" })).toMatchObject({ ok: true, result: { result: [{ sessionId }] } });
  expect(await frame({ type: "input", botId: "p1", sessionId, data: "pwd\r" })).toMatchObject({ ok: true });
  expect(f.pty.write).toHaveBeenCalledWith("pwd\r");
  f.output("hello");
  expect(f.seen).toContainEqual({
    type: "plugins.emit", plugin: TERMINAL_PLUGIN, name: "terminal", forBot: "p1",
    data: { type: "data", botId: "p1", sessionId, offset: 5, data: "hello" },
  });
  expect(await frame({ type: "attach", botId: "p1", sessionId })).toMatchObject({ result: { result: { output: "hello" } } });
  await f.client.stop();
  expect(f.pty.kill).toHaveBeenCalled();
});

it("persists Pin Area task cards across host sessions and publishes repin and unpin to the chat", async () => {
  const f = setup();
  await f.client.call(snapshot);
  const pin = (method: string, params: Record<string, unknown> = {}) => f.call(PIN_AREA_PLUGIN, method, { botId: "p1", ...params }, "chat");
  const made = await pin("pinMessage", { text: "Keep this task", messageId: "m1" });
  if (!made.ok) throw new Error(made.error.message);
  const { id } = (made.result as { result: { id: string } }).result;
  expect(f.seen).toContainEqual(expect.objectContaining({ type: "chat.pluginData", botId: "p1", plugin: PIN_AREA_PLUGIN }));
  expect(await pin("pinMessage", { text: "Keep this task", messageId: "m1" })).toMatchObject({ result: { result: { id, duplicate: true } } });
  expect(await pin("unpin", { id })).toMatchObject({ ok: true });
  expect(await pin("repin", { id })).toMatchObject({ ok: true });
  const chat = await f.client.call(snapshot);
  expect(chat.chat?.pluginData?.[PIN_AREA_PLUGIN]).toMatchObject({ pins: [expect.objectContaining({ id })] });
  await f.client.stop();
  const stored: unknown = JSON.parse(readFileSync(join(f.dataRoot, PIN_AREA_PLUGIN, "storage.json"), "utf8"));
  expect(stored).toMatchObject({ "pins:p1": { pins: [expect.objectContaining({ id })] } });
  const again = setup();
  const pluginDir = join(again.dataRoot, PIN_AREA_PLUGIN);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, "storage.json"), JSON.stringify(stored));
  await again.client.call(snapshot);
  expect(await again.call(PIN_AREA_PLUGIN, "view", { botId: "p1" }, "chat")).toMatchObject({
    result: { result: { pins: [expect.objectContaining({ id })] } },
  });
});

it("denies cross-owner and unauthenticated frame calls before starting a host", async () => {
  const f = setup();
  await f.client.call(snapshot);
  for (const [from, owner] of [["chat", undefined], ["frame", undefined], ["frame", PIN_AREA_PLUGIN]] as const) {
    await expect(f.call(TERMINAL_PLUGIN, "terminal", open, from, owner)).resolves.toMatchObject({ ok: false, error: { code: "forbidden" } });
  }
  expect(f.launch).not.toHaveBeenCalled();
});

it("requires the shipped manifest permissions and refuses a linked program entry", async () => {
  const f = setup();
  await f.client.call(snapshot);
  const root = join(f.shipped, TERMINAL_PLUGIN);
  const manifestPath = join(root, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.ccb.permissions = [];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const call = () => f.call(TERMINAL_PLUGIN, "terminal", open, "frame", TERMINAL_PLUGIN);
  expect(await call()).toMatchObject({ ok: false, error: { message: expect.stringContaining("permissions") } });
  manifest.ccb.permissions = ["exec"];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  rmSync(join(root, "main.js"));
  symlinkSync(join(f.shipped, PIN_AREA_PLUGIN, "dist", "host.mjs"), join(root, "main.js"));
  expect(await call()).toMatchObject({ ok: false });
  expect(f.launch).not.toHaveBeenCalled();
});

it("binds host RPC to its owner and code, denies missing capability and missing method", async () => {
  const f = setup((spec, send) => {
    for (const [id, method, params] of [
      [901, "bots.folder", { plugin: spec.name, code: spec.fingerprint, bot: "p1" }],
      [902, "chat.setData", { plugin: TERMINAL_PLUGIN, code: spec.fingerprint, bot: "p1", data: "forged" }],
      [903, "chat.setData", { plugin: spec.name, bot: "p1", data: "forged" }],
      [904, "constructor", { plugin: spec.name, code: spec.fingerprint }],
      [905, "chat.setData", { plugin: spec.name, code: "old", bot: "p1", data: "forged" }],
    ] as const) send({ id, method, params });
    send({ method: "ui.emit", params: { plugin: TERMINAL_PLUGIN, botId: "p1", name: "terminal", data: "forged" } });
  });
  await f.client.call(snapshot);
  expect(await f.call(PIN_AREA_PLUGIN, "view", { botId: "p1" }, "chat")).toMatchObject({ ok: true });
  for (const id of [901, 902, 903, 904, 905]) expect(f.logs).toContainEqual(expect.objectContaining({ id, error: { message: expect.any(String) } }));
  expect(f.posts).not.toContainEqual({ type: "executionFolder", id: "p1" });
  expect(f.seen).not.toContainEqual(expect.objectContaining({ type: "plugins.emit", plugin: TERMINAL_PLUGIN }));
});

it("drops a folder lookup that settles after the web part failed and retires that host", async () => {
  const f = setup();
  await f.client.call(snapshot);
  let finish!: (answer: PilotResult) => void;
  let ready!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  f.executionFolder.mockImplementation(() => new Promise((resolve) => { finish = resolve; ready(); }));
  const pending = f.call(TERMINAL_PLUGIN, "terminal", open, "frame", TERMINAL_PLUGIN);
  await started;
  const failed = f.client.request({ type: "plugins.failed", name: TERMINAL_PLUGIN, message: "disabled" });
  finish({ ok: true, value: { folder: f.folder } });
  expect(await pending).toMatchObject({ ok: false });
  expect(await failed).toMatchObject({ ok: true });
  expect(f.spawn).not.toHaveBeenCalled();
});

it("does not open a local PTY from the SSH machine's view", async () => {
  const f = setup();
  await f.client.call(snapshot);
  expect(await f.client.request({
    type: "plugins.call", name: V5_MACHINES, method: "use", params: { id: "ssh" }, from: "frame",
  }, undefined, { plugin: V5_MACHINES })).toMatchObject({ ok: true });
  expect(await f.call(TERMINAL_PLUGIN, "terminal", open, "frame", TERMINAL_PLUGIN)).toMatchObject({
    ok: false, error: { code: "forbidden", message: expect.stringContaining("this machine") },
  });
  expect(f.launch).not.toHaveBeenCalled();
});

it("updates an open Pin Area task card when a real bot reply names it", async () => {
  const f = setup();
  await f.client.call(snapshot);
  const made = await f.call(PIN_AREA_PLUGIN, "pinMessage", { botId: "p1", text: "Follow this task" }, "chat");
  if (!made.ok) throw new Error(made.error.message);
  const { id } = (made.result as { result: { id: string } }).result;
  const updated = new Promise<unknown>((resolve) => f.onEvent((event) => {
    if (event.type === "chat.pluginData" && event.plugin === PIN_AREA_PLUGIN) resolve(event.data);
  }));
  f.newMessages([{ id: 1, role: "coordinator", text: `<pin-card id="${id}" state="wait">Waiting for review</pin-card>` }]);
  expect(await updated).toMatchObject({ pins: [expect.objectContaining({ id, state: "wait", status: "Waiting for review" })] });
});
