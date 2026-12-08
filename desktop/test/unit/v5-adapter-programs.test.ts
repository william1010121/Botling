// @vitest-environment node
import { cpSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Host } from "../../../Web/host/src/host";
import { activate as note } from "../../builtin-plugins/botling.note/src/host";
import { NOTE_PLUGIN } from "../../src/contract/pilot-note";
import { desktopNotes } from "../../src/main-v3/v5-note/storage";
import { activate as terminal } from "../../builtin-plugins/botling.terminal/src/host";
import { activate as pinArea } from "../../builtin-plugins/botling.pin-area/src/host";
import * as PinArea from "../../builtin-plugins/botling.pin-area/src/model";
import { hasBriefing, stripBriefing } from "../../plugin-sdk/pin-area-briefing";
import { seedPinArea } from "../../../core-v5/scripts/seed-pin-area";
import type { Runner } from "../../src/core/components/commands";
import { noteCards } from "../../src/core/note-format";
import { boardComponents } from "../../src/main-v3/v5-adapter/board-components";
import { Command, type Event } from "../../src/contract";
import { pilotInput, type PilotInput, type PilotResult, type PilotSnapshot } from "../../src/contract/pilot";
import { PIN_AREA_PLUGIN, TERMINAL_PLUGIN } from "../../src/core/plugins/app-features";
import type { HostLauncher } from "../../src/core/plugins/host-client";
import type { HostSpec } from "../../src/core/plugins/registry";
import { V5CoreClient, type V5Event } from "../../src/main-v3/v5-adapter/client";
import { InstalledPlugins } from "../../src/main-v3/v5-adapter/installed-plugins";
import { LocalStore } from "../../src/main-v3/v5-adapter/local-store";
import { PluginCompat } from "../../src/main-v3/v5-adapter/plugin-compat";
import { ProgramData, SHIPPED_PROGRAM_GRANTS } from "../../src/main-v3/v5-adapter/plugin-data";
import { dispatchProgram } from "../../src/main-v3/v5-adapter/plugin-dispatch";
import { PluginPrograms } from "../../src/main-v3/v5-adapter/plugin-programs";
import { V5_MACHINES } from "../../src/main-v3/v5-adapter/v5-exclusives";
import { readBuiltinPlugins } from "../../src/main-v3/v5-adapter/plugins-bridge";
import { deferred, flush } from "../kernel-driver";

vi.mock("node-pty", () => ({ spawn: vi.fn(() => { throw new Error("A test must supply the PTY."); }) }));

const fixedStamps = vi.hoisted(() => new Map<string, BigIntStats>());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    lstatSync: (path: string, options?: { bigint?: boolean }) =>
      (options?.bigint ? fixedStamps.get(path) : undefined) ?? Reflect.apply(fs.lstatSync, fs, [path, options]),
  };
});

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  fixedStamps.clear();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Inject = (message: Record<string, unknown>) => void;
interface Outgoing { id?: number; method?: string; params: unknown }

function setup(beforeLoad?: (spec: HostSpec, inject: Inject) => void, options?: {
  beforeStart?(dataRoot: string): void;
  cardRunner?: Runner;
  installed?: readonly string[];
}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "adapter-programs-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const shipped = join(root, "builtin-plugins");
  const dataRoot = join(root, "storage");
  const folder = join(root, "project");
  mkdirSync(folder);
  const noteStore = join(root, "state");
  mkdirSync(noteStore, { mode: 0o700 });
  const fontFile = join(root, "font");
  writeFileSync(fontFile, "font bytes");
  for (const [name, entry, web] of [[TERMINAL_PLUGIN, "main.js", "ui.js"], [PIN_AREA_PLUGIN, "dist/host.mjs", "dist/web.js"], [NOTE_PLUGIN, "dist/host.js", "dist/web.js"]] as const) {
    const dir = join(shipped, name);
    mkdirSync(join(dir, "dist"), { recursive: true });
    const source = join(__dirname, "..", "..", "builtin-plugins", name);
    cpSync(join(source, "package.json"), join(dir, "package.json"));
    writeFileSync(join(dir, entry), "/* host program */");
    writeFileSync(join(dir, web), "export default function activate() {}");
    if (name === PIN_AREA_PLUGIN || name === NOTE_PLUGIN) {
      cpSync(join(source, "skills"), join(dir, "skills"), { recursive: true });
      if (name === PIN_AREA_PLUGIN) writeFileSync(join(dir, "dist", "pin-area.css"), "");
    }
  }

  const installed = new InstalledPlugins(root, () => new Set([TERMINAL_PLUGIN, PIN_AREA_PLUGIN, NOTE_PLUGIN]));
  if (options?.installed?.length) {
    mkdirSync(join(root, "v5-adapter"));
    for (const name of options.installed) {
      const dir = join(installed.dir, name);
      mkdirSync(join(dir, "dist"), { recursive: true });
      cpSync(join(__dirname, "../fixtures/v5-installed-plugins", name + ".json"), join(dir, "package.json"));
      writeFileSync(join(dir, "dist", "web.js"), "export default function activate() {}");
      writeFileSync(join(dir, "dist", "host.mjs"), "// synthetic host");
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
  const notes = desktopNotes({
    stateDir: noteStore, bots: () => [project],
    changed: (event) => sendEvent({ type: "note", note: event }),
  });
  cleanups.push(notes.close);
  let onEvent: ((event: Event) => void) | undefined;
  let messages: PilotSnapshot["messages"] = [];
  let coordinator: PilotSnapshot["coordinator"];
  const hosts = new Map<string, { spec: HostSpec; logs: Outgoing[]; inject: Inject; crash: () => void; terminate: () => Promise<void> }>();
  const launches: { plugin?: string; messages: Outgoing[] }[] = [];
  const activationGates = new Map<string, Promise<void>>();
  let nextReady: ReturnType<typeof deferred<() => void>> | undefined;
  const state = {
    projectPresent: true,
    denied: new Set<string>(), intercept: (_message: Outgoing, _inject: Inject, _plugin?: string) => false,
  };
  const launch: HostLauncher = (_script, _cwd, _env, handlers) => {
    // Count the process before its load arrives, so an extra unregistered host still fails.
    const started: (typeof launches)[number] = { messages: [] };
    launches.push(started);
    const inject = (message: unknown) => handlers.data(JSON.stringify(message) + "\n");
    const host = new Host(inject, async (spec) => {
      const gate = activationGates.get(spec.name);
      if (gate) await gate;
      if (spec.name === TERMINAL_PLUGIN) {
        return async (api) => { await terminal(api, { spawnPty: spawn as never, fontFile }); };
      }
      if (spec.name === NOTE_PLUGIN) return note;
      if (spec.name === PIN_AREA_PLUGIN) return pinArea;
      return (api) => {
        const manifest = JSON.parse(readFileSync(join(installed.dir, spec.name, "package.json"), "utf8"));
        const view: string = manifest.ccb.contributes.views[0].id;
        const open = async () => {
          const bot = (await api.workspace.current())?.botId;
          if (!bot) throw new Error("No active chat.");
          await api.ui.showTab(bot, view, true, { open: true });
          return view;
        };
        for (const { id } of manifest.ccb.contributes.commands ?? []) api.commands.register(id, open);
        api.web.handle("open", open);
        api.web.handle("send", () => api.bots.send("p1", "plugin message"));
        api.hooks.beforeSend(({ text }) => text);
        api.web.handle("crossPluginTab", () => api.ui.showTab("p1", "another.tab", true, { open: true }));
      };
    });
    const ready = () => host.notify("ready", { pid: 1 });
    if (nextReady) {
      const held = nextReady;
      nextReady = undefined;
      held.resolve(ready);
    } else queueMicrotask(ready);
    const terminate = vi.fn(async () => { await host.receive({ method: "load", params: { plugins: [] } }); });
    return {
      pid: 1,
      write: (line) => {
        const message = JSON.parse(line);
        logs.push(message);
        started.messages.push(message);
        if (message.method === "load") {
          const spec: HostSpec = message.params.plugins[0];
          started.plugin = spec.name;
          hosts.set(spec.name, { spec, logs: started.messages, inject, terminate, crash: () => handlers.exit(1, null) });
          beforeLoad?.(spec, inject);
        }
        if (!state.intercept(message, inject, started.plugin)) void host.receive(message);
      },
      terminate,
    };
  };
  let active = "local";
  const scan = () => readBuiltinPlugins(shipped);
  const executionFolder = vi.fn(async (): Promise<PilotResult> => ({ ok: true, value: { folder } }));
  const send = vi.fn(async (): Promise<PilotResult> => ({ ok: true, value: { id: 1 } }));
  const link = vi.fn(async (): Promise<PilotResult> => ({ ok: true, value: null }));
  const keep = vi.fn(() => join(root, "note-image"));
  const noteAsset = vi.fn(async (): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }> =>
    ({ ok: true, bytes: Buffer.from("picture") }));
  const store = new LocalStore(null, "en");
  const component = join(root, "plugins", "ccb-components", "components", "report-test");
  if (options?.cardRunner) {
    mkdirSync(component, { recursive: true });
    writeFileSync(join(component, "template.html"), "<p>Test card</p>");
  }
  let programs!: PluginPrograms;
  const client = new V5CoreClient({
    onEvent: ({ event }) => { seen.push(event); onEvent?.(event); }, audit: () => undefined, builtins: scan,
    store, files: { keep }, virtualPlugins: true,
    board: options?.cardRunner && boardComponents(root, shipped, options.cardRunner),
    compat: (changed, program, local, marked) =>
      new PluginCompat({ dir: shipped, builtins: scan, audit: () => undefined, changed, program, local, marked, installed }),
    programs: (world, methods) => programs = new PluginPrograms({
      shipped, dataRoot, script: "test-host", node: { command: "", launch }, grants: SHIPPED_PROGRAM_GRANTS, installed, audit: () => undefined,
    }, { ...world, serves: (name) => !state.denied.has(name) && world.serves(name) }, methods),
    connection: (emit) => {
      sendEvent = emit;
      return {
        noteAsset,
        note: async ({ id, method, input }) => ({ ok: true, value: notes.call(id, method, input) }),
        connect: () => undefined, upload: async () => ({ ok: false, status: 503 }), download: async () => ({ ok: false, status: 503 }),
        close: async () => undefined, machines: () => ({
          active, machines: ["local", "ssh"].map((id) => ({ id, label: id, online: true, removable: false })),
        }), use: (id) => { active = id; },
        post: async (input): Promise<PilotResult> => {
          posts.push(input);
          switch (input.type) {
            case "bots": return { ok: true, value: state.projectPresent ? [project] : [] };
            case "snapshot": return { ok: true, value: { project, messages, workers: [], approvals: [], nextBefore: null, coordinator } };
            case "executionFolder": return executionFolder();
            case "plugins": return { ok: true, value: [] };
            case "send": return send();
            case "messageMeta": return link();
            default: return { ok: false, status: 404 };
          }
        },
      };
    },
  });
  cleanups.push(() => client.stop());
  options?.beforeStart?.(dataRoot);
  client.start();
  sendEvent({ type: "ready" });

  const call = (name: string, method: string, params: unknown, from: "frame" | "chat", frameOwner?: string) =>
    client.request(Command.parse({ type: "plugins.call", name, method, params, from }), undefined, frameOwner ? { plugin: frameOwner } : undefined);
  const use = async (id: "local" | "ssh") => {
    await expect(client.request({ type: "plugins.call", name: V5_MACHINES, method: "use", params: { id }, from: "frame" },
      undefined, { plugin: V5_MACHINES })).resolves.toMatchObject({ ok: true });
    sendEvent({ type: "ready" });
    await client.call(snapshot);
  };
  const remove = async () => {
    state.projectPresent = false;
    sendEvent({ type: "refresh" });
    await vi.waitFor(() => expect(seen).toContainEqual(expect.objectContaining({ type: "bot.removed", botId: "p1" })));
  };
  const hold = (method: string, plugin?: string) => {
    const blocked = deferred<(result: unknown) => void>();
    state.intercept = (message, inject, name) => {
      if (message.method !== method || (plugin !== undefined && name !== plugin)) return false;
      blocked.resolve((result) => inject({ id: message.id, result }));
      return true;
    };
    return blocked.promise;
  };
  const holdNextReady = () => {
    nextReady = deferred<() => void>();
    return nextReady.promise;
  };
  const holdActivation = (plugin: string) => {
    const gate = deferred();
    activationGates.set(plugin, gate.promise);
    cleanups.push(() => gate.resolve());
    return () => gate.resolve();
  };
  return {
    holdActivation, holdNextReady, notes, store, sendEvent, noteAsset, keep, client, installed, programs: () => programs, hosts, state, use, remove, hold, send, link, shipped, dataRoot, call,
    launches, activationGates,
    logs, posts, seen, pty, spawn, folder, executionFolder, output: (data: string) => output(data),
    newMessages: (next: PilotSnapshot["messages"], head?: PilotSnapshot["coordinator"]) => {
      messages = next; coordinator = head; sendEvent({ type: "changed", projectIds: [project.id] });
    },
    onEvent: (listener: (event: Event) => void) => { onEvent = listener; },
  };
}

function expectProgramLaunches(f: ReturnType<typeof setup>, ...onDemand: string[]) {
  expect(f.launches.map(({ plugin }) => plugin).sort()).toEqual([NOTE_PLUGIN, PIN_AREA_PLUGIN, ...onDemand].sort());
}

const snapshot = { type: "chat.snapshot", botId: "p1" } as const;
const open = { type: "open", botId: "p1" };
const sendChat = (f: ReturnType<typeof setup>, text: string) => f.client.request({ type: "chat.send", botId: "p1", text });
const terminalCall = (f: ReturnType<typeof setup>, params: unknown = open) =>
  f.call(TERMINAL_PLUGIN, "terminal", params, "frame", TERMINAL_PLUGIN);
const pin = (f: ReturnType<typeof setup>) =>
  f.call(PIN_AREA_PLUGIN, "pinMessage", { botId: "p1", text: "Keep this task", messageId: "m1" }, "chat");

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
  expectProgramLaunches(f);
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
  expectProgramLaunches(f);
  manifest.ccb.permissions = ["exec"];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  rmSync(join(root, "main.js"));
  symlinkSync(join(f.shipped, PIN_AREA_PLUGIN, "dist", "host.mjs"), join(root, "main.js"));
  expect(await call()).toMatchObject({ ok: false, error: { message: expect.stringContaining("program entry") } });
  expectProgramLaunches(f);
});

it("binds host RPC to its owner and code, denies missing capability and missing method", async () => {
  const f = setup((spec, send) => {
    if (spec.name !== PIN_AREA_PLUGIN) return;
    for (const [id, method, params] of [
      [901, "bots.folder", { plugin: spec.name, code: spec.fingerprint, bot: "p1" }],
      [902, "chat.setData", { plugin: TERMINAL_PLUGIN, code: spec.fingerprint, bot: "p1", data: "forged" }],
      [903, "chat.setData", { plugin: spec.name, bot: "p1", data: "forged" }],
      [904, "constructor", { plugin: spec.name, code: spec.fingerprint }],
      [905, "chat.setData", { plugin: spec.name, code: "old", bot: "p1", data: "forged" }],
    ] as const) send({ id, method, params });
  });
  await f.client.call(snapshot);
  expect(await f.call(PIN_AREA_PLUGIN, "view", { botId: "p1" }, "chat")).toMatchObject({ ok: true });
  for (const id of [901, 902, 903, 904, 905]) expect(f.logs).toContainEqual(expect.objectContaining({ id, error: { message: expect.any(String) } }));
  expect(f.posts).not.toContainEqual({ type: "executionFolder", id: "p1" });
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
  expectProgramLaunches(f);
  expect(f.spawn).not.toHaveBeenCalled();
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

it("acknowledges a Core-accepted send across a machine switch without delivering local plugin events", async () => {
  const f = setup();
  await f.client.call(snapshot);
  const accepted = deferred<PilotResult>();
  f.send.mockReturnValueOnce(accepted.promise);
  const sending = sendChat(f, "hello");
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
  await f.use("ssh");
  const logStart = f.logs.length;
  accepted.resolve({ ok: true, value: { id: 1 } });
  expect(await sending).toMatchObject({ ok: true });
  expect(f.logs.slice(logStart)).toEqual([]);
});

it("sends the original valid text when Pin Area's briefing would exceed the Core limit", async () => {
  const f = setup();
  await f.client.call(snapshot);
  expect(await pin(f)).toMatchObject({ ok: true });
  await expect(sendChat(f, "short")).resolves.toMatchObject({ ok: true });
  const short = f.posts.find((input) => input.type === "send");
  expect(short?.text).toContain("〔Pin 區現況〕");
  expect(short?.text).toContain("<pin-card");
  expect(short?.text).toContain("<pin-say");
  if (!short) throw new Error("The short message did not reach Core.");
  f.newMessages([{ id: 1, role: "user", text: short.text }]);
  await vi.waitFor(() => expect(f.seen).toContainEqual(expect.objectContaining({
    type: "message.updated", message: expect.objectContaining({
      role: "user", text: "short",
    }),
  })));
  const text = "y".repeat(8_192);
  await expect(sendChat(f, text)).resolves.toMatchObject({ ok: true });
  expect(f.posts).toContainEqual(expect.objectContaining({ type: "send", text }));
});

it("rejects a valid host folder RPC in an SSH view before it can post to Core", async () => {
  const f = setup();
  await f.client.call(snapshot);
  expect(await terminalCall(f, { type: "font" })).toMatchObject({ ok: true });
  const host = f.hosts.get(TERMINAL_PLUGIN)!;
  await f.use("ssh");
  host.inject({ id: 910, method: "bots.folder", params: { plugin: host.spec.name, code: host.spec.fingerprint, bot: "p1" } });
  await vi.waitFor(() => expect(f.logs).toContainEqual({ id: 910, error: { message: expect.stringContaining("authorized") } }));
  expect(f.executionFolder).not.toHaveBeenCalled();
});

it("denies a manifest capability absent from the adapter grant", async () => {
  const f = setup();
  const path = join(f.shipped, PIN_AREA_PLUGIN, "package.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.ccb.permissions.push("exec");
  writeFileSync(path, JSON.stringify(manifest));
  await f.client.call(snapshot);
  expect(await f.call(PIN_AREA_PLUGIN, "view", { botId: "p1" }, "chat")).toMatchObject({ ok: true });
  const host = f.hosts.get(PIN_AREA_PLUGIN)!;
  host.inject({ id: 911, method: "bots.folder", params: { plugin: host.spec.name, code: host.spec.fingerprint, bot: "p1" } });
  await vi.waitFor(() => expect(f.logs).toContainEqual({ id: 911, error: { message: expect.stringContaining("permission") } }));
  expect(f.executionFolder).not.toHaveBeenCalled();
});

it("refuses a symlink at the shipped root even when its plugin entries are regular files", async () => {
  const f = setup();
  await f.client.call(snapshot);
  renameSync(f.shipped, f.shipped + "-contents");
  symlinkSync(f.shipped + "-contents", f.shipped);
  await expect(terminalCall(f)).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining("shipped plugin directory") } });
  expectProgramLaunches(f);
});

it.each(["changed", "revoked"])("never loads the program when its entry is %s before the host is ready", async (how) => {
  const f = setup();
  await f.client.call(snapshot);
  await vi.waitFor(() => expectProgramLaunches(f));
  const held = f.holdNextReady();
  const pending = terminalCall(f);
  const ready = await held;
  if (how === "changed") writeFileSync(join(f.shipped, TERMINAL_PLUGIN, "main.js"), "/* replacement */");
  else f.state.denied.add(TERMINAL_PLUGIN);
  ready();
  expect(await pending).toMatchObject({ ok: false });
  expect(f.hosts.has(TERMINAL_PLUGIN)).toBe(false);
});

async function crashTerminal(f: ReturnType<typeof setup>) {
  const host = f.hosts.get(TERMINAL_PLUGIN)!;
  host.crash();
  await flush();
  await vi.advanceTimersByTimeAsync(500);
}

it("checks the grant before a crash restart", async () => {
  const f = setup();
  await f.client.call(snapshot);
  expect(await terminalCall(f, { type: "font" })).toMatchObject({ ok: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    f.state.denied.add(TERMINAL_PLUGIN);
    await crashTerminal(f);
    expect(await terminalCall(f, { type: "font" })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expectProgramLaunches(f, TERMINAL_PLUGIN);
  } finally { vi.useRealTimers(); }
});

it("disables a host that crashes three times in ten minutes", async () => {
  const f = setup();
  await f.client.call(snapshot);
  expect(await terminalCall(f, { type: "font" })).toMatchObject({ ok: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    for (let number = 0; number < 3; number += 1) await crashTerminal(f);
    expectProgramLaunches(f, TERMINAL_PLUGIN, TERMINAL_PLUGIN, TERMINAL_PLUGIN);
    expect(f.programs().status(TERMINAL_PLUGIN)).toMatchObject({ problem: expect.stringContaining("disabled") });
  } finally { vi.useRealTimers(); }
});

it("only emits for the local host's own plugin, a known bot and an in-budget payload", async () => {
  const f = setup();
  await f.client.call(snapshot);
  expect(await terminalCall(f, { type: "font" })).toMatchObject({ ok: true });
  const host = f.hosts.get(TERMINAL_PLUGIN)!;
  const emit = (name: string, fields: Record<string, unknown>) =>
    host.inject({ method: "ui.emit", params: { plugin: TERMINAL_PLUGIN, botId: "p1", name, data: name, ...fields } });
  emit("valid", {});
  expect(f.seen).toContainEqual(expect.objectContaining({ type: "plugins.emit", plugin: TERMINAL_PLUGIN, name: "valid" }));
  emit("wrong-owner", { plugin: PIN_AREA_PLUGIN });
  emit("unknown-bot", { botId: "absent" });
  emit("too-large", { data: "界".repeat(333_334) });
  await f.use("ssh");
  emit("ssh-view", {});
  expect(f.seen.filter((event) => event.type === "plugins.emit")).toEqual([
    { type: "plugins.emit", plugin: TERMINAL_PLUGIN, name: "valid", forBot: "p1", data: "valid" },
  ]);
});

it("discards a web reply delivered after switching away and back to the same bot id", async () => {
  const f = setup();
  await f.client.call(snapshot);
  const held = f.hold("web");
  const pending = terminalCall(f, { type: "font" });
  const reply = await held;
  await f.use("ssh");
  await f.use("local");
  reply("stale");
  expect(await pending).toMatchObject({ ok: false, error: { code: "conflict" } });
});

it("checks authorization after waiting for load, before writing the web call", async () => {
  const f = setup();
  await f.client.call(snapshot);
  await vi.waitFor(() => expectProgramLaunches(f));
  const held = f.holdNextReady();
  const pending = terminalCall(f, { type: "font" });
  const ready = await held;
  await f.use("ssh");
  ready();
  expect(await pending).toMatchObject({ ok: false });
  expect(f.hosts.has(TERMINAL_PLUGIN)).toBe(true);
  expect(f.logs).not.toContainEqual(expect.objectContaining({ method: "web" }));
});

it("withholds a folder from a running plugin when its bot was removed while Core looked it up", async () => {
  const f = setup();
  await f.client.call(snapshot);
  expect(await terminalCall(f, { type: "font" })).toMatchObject({ ok: true });
  const host = f.hosts.get(TERMINAL_PLUGIN)!;
  const folder = deferred<PilotResult>();
  const started = deferred();
  f.executionFolder.mockImplementationOnce(() => { started.resolve(); return folder.promise; });
  host.inject({ id: 912, method: "bots.folder", params: { plugin: host.spec.name, code: host.spec.fingerprint, bot: "p1" } });
  await started.promise;
  await f.remove();
  folder.resolve({ ok: true, value: { folder: f.folder } });
  await vi.waitFor(() => expect(f.logs).toContainEqual({ id: 912, result: null }));
});

it("does not show local plugin data on SSH or clear it when the SSH bot is removed", async () => {
  const f = setup();
  await f.client.call(snapshot);
  expect(await pin(f)).toMatchObject({ ok: true });
  const before = (await f.client.call(snapshot)).chat?.pluginData?.[PIN_AREA_PLUGIN];
  expect(before).toMatchObject({ pins: [expect.objectContaining({ title: "Keep this task" })] });
  await f.use("ssh");
  expect((await f.client.call(snapshot)).chat?.pluginData?.[PIN_AREA_PLUGIN]).toBeUndefined();
  await f.remove();
  f.state.projectPresent = true;
  await f.use("local");
  expect((await f.client.call(snapshot)).chat?.pluginData?.[PIN_AREA_PLUGIN]).toEqual(before);
});

it("terminates an already open PTY and clears Pin Area data when their web parts fail", async () => {
  const f = setup();
  await f.client.call(snapshot);
  expect(await terminalCall(f)).toMatchObject({ ok: true });
  expect(await pin(f)).toMatchObject({ ok: true });
  expect(f.pty.kill).not.toHaveBeenCalled();
  for (const name of [TERMINAL_PLUGIN, PIN_AREA_PLUGIN]) {
    await expect(f.client.request({ type: "plugins.failed", name, message: "disabled" })).resolves.toMatchObject({ ok: true });
    expect(f.hosts.get(name)?.terminate).toHaveBeenCalledOnce();
  }
  expect(f.pty.kill).toHaveBeenCalledOnce();
  expect((await f.client.call(snapshot)).chat?.pluginData?.[PIN_AREA_PLUGIN]).toBeUndefined();
});

it("rejects authorized chat plugin data larger than one MB before publishing it", async () => {
  const f = setup();
  await f.client.call(snapshot);
  expect(await f.call(PIN_AREA_PLUGIN, "view", { botId: "p1" }, "chat")).toMatchObject({ ok: true });
  const before = (await f.client.call(snapshot)).chat?.pluginData?.[PIN_AREA_PLUGIN];
  const host = f.hosts.get(PIN_AREA_PLUGIN)!;
  host.inject({ id: 913, method: "chat.setData", params: {
    plugin: host.spec.name, code: host.spec.fingerprint, bot: "p1", data: "界".repeat(350_000),
  } });
  await vi.waitFor(() => expect(f.logs).toContainEqual({ id: 913, error: { message: expect.stringContaining("1 MB") } }));
  expect((await f.client.call(snapshot)).chat?.pluginData?.[PIN_AREA_PLUGIN]).toEqual(before);
});

it("does not post a send after its bot track changed while the plugin rewrote the text", async () => {
  const f = setup();
  await f.client.call(snapshot);
  const held = f.hold("beforeSend");
  const pending = sendChat(f, "hello");
  const reply = await held;
  await f.use("ssh");
  await f.use("local");
  reply({ text: "rewrite" });
  expect(await pending).toMatchObject({ ok: false, error: { code: "not_found" } });
  expect(f.send).not.toHaveBeenCalled();
});

it("ignores the outcome of a beforeSend hook revoked during the call", async () => {
  const f = setup();
  await f.client.call(snapshot);
  const held = f.hold("beforeSend");
  const pending = sendChat(f, "hello");
  const reply = await held;
  f.state.denied.add(PIN_AREA_PLUGIN);
  reply({ cancel: true, by: PIN_AREA_PLUGIN });
  expect(await pending).toMatchObject({ ok: true });
  expect(f.posts).toContainEqual(expect.objectContaining({ type: "send", text: "hello" }));
});

it("never delivers events or reply tags from SSH to a running local program", async () => {
  const f = setup();
  await f.client.call(snapshot);
  await f.call(PIN_AREA_PLUGIN, "view", { botId: "p1" }, "chat");
  const programs = f.programs();
  const bot = { id: "p1", role: "bot", name: "Project", awake: true } as const;
  const tell = () => {
    programs.event("turnStarted", { botId: "p1" });
    programs.replyTags(bot, '<pin-card id="work" state="wait" title="Local task">Wait</pin-card>');
  };
  const logStart = f.logs.length;
  tell();
  await flush();
  expect(f.logs.slice(logStart)).toEqual(expect.arrayContaining([
    expect.objectContaining({ method: "event" }), expect.objectContaining({ method: "replyTag" }),
  ]));
  await f.use("ssh");
  const sshStart = f.logs.length;
  tell();
  await flush();
  expect(f.logs.slice(sshStart)).not.toContainEqual(expect.objectContaining({ method: "event" }));
  expect(f.logs.slice(sshStart)).not.toContainEqual(expect.objectContaining({ method: "replyTag" }));
});

it("queues Pin Area replies during startup and strips markup while keeping the answer in chat", { repeats: 9 }, async () => {
  const f = setup();
  const pinReady = deferred();
  f.activationGates.set(PIN_AREA_PLUGIN, pinReady.promise);
  cleanups.push(() => pinReady.resolve());
  await f.client.call(snapshot);
  await vi.waitFor(() => expectProgramLaunches(f));
  const content = 'Hi. <pin-card id="work" title="Local task" state="wait">Wait</pin-card> <pin-say id="work">Answer</pin-say>';
  f.newMessages([{ id: 2, role: "coordinator", text: content }]);
  await vi.waitFor(() => expect(f.seen).toContainEqual(expect.objectContaining({
    type: "message.added", message: expect.objectContaining({ text: "Hi.  Answer" }),
  })));
  expect(f.logs).not.toContainEqual(expect.objectContaining({ method: "web" }));
  expect(f.logs).not.toContainEqual(expect.objectContaining({ method: "replyTag" }));
  pinReady.resolve();
  await vi.waitFor(() => expect(f.seen).toContainEqual(expect.objectContaining({
    type: "chat.pluginData", plugin: PIN_AREA_PLUGIN, data: expect.objectContaining({
      pins: expect.arrayContaining([expect.objectContaining({ title: "Local task", state: "wait" })]),
    }),
  })));
  expect(f.logs).toContainEqual(expect.objectContaining({
    method: "replyTag", params: expect.objectContaining({ tag: "pin-say", body: "Answer" }),
  }));
});

it("waits no longer than the hook budget for a host that never becomes ready, then sends subsequent messages immediately", async () => {
  const f = setup();
  f.holdActivation(PIN_AREA_PLUGIN);
  await f.client.call(snapshot);
  await vi.waitFor(() => expectProgramLaunches(f));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const pending = sendChat(f, "first");
    const done = vi.fn();
    void pending.then(done);
    await vi.advanceTimersByTimeAsync(5_020);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    expect(f.programs().status(PIN_AREA_PLUGIN)?.problem).toContain("did not load in time");
    const next = sendChat(f, "second");
    const nextDone = vi.fn();
    void next.then(nextDone);
    await flush();
    expect(nextDone).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    expect(f.posts.filter((post) => post.type === "send").map((post) => post.text)).toEqual(["first", "second"]);
  } finally { vi.useRealTimers(); }
});

it.each(["RPC error", "activation failure"])("retires a host on %s and passes messages through", async (failure) => {
  const f = setup();
  f.state.intercept = (message, inject, plugin) => {
    if (message.method !== "load" || plugin !== PIN_AREA_PLUGIN) return false;
    const id = message.id;
    inject(failure === "RPC error"
      ? { id, error: { message: "load broke" } }
      : { id, result: { failed: [{ name: PIN_AREA_PLUGIN, message: "activation broke" }] } });
    return true;
  };
  await f.client.call(snapshot);
  await vi.waitFor(() => expect(f.hosts.get(PIN_AREA_PLUGIN)?.terminate).toHaveBeenCalledOnce());
  expect(f.programs().status(PIN_AREA_PLUGIN)?.problem).toContain("disabled");
  await expect(sendChat(f, "one")).resolves.toMatchObject({ ok: true });
  await expect(sendChat(f, "two")).resolves.toMatchObject({ ok: true });
  expect(f.posts.filter((post) => post.type === "send").map((post) => post.text)).toEqual(["one", "two"]);
});

it("never dispatches a beforeSend hook for a track switched away while the host was loading", async () => {
  const f = setup();
  const activate = f.holdActivation(PIN_AREA_PLUGIN);
  await f.client.call(snapshot);
  await vi.waitFor(() => expectProgramLaunches(f));
  const pending = sendChat(f, "@card answer");
  await flush();
  await f.use("ssh");
  await f.use("local");
  activate();
  await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
  expect(f.logs).not.toContainEqual(expect.objectContaining({ method: "beforeSend" }));
  expect(f.send).not.toHaveBeenCalled();
});

it.each(["ssh", "switched back", "revoked", "removed"] as const)("rechecks queued reply actions when %s before registration", async (how) => {
  const f = setup();
  const loaded = f.hold("load", PIN_AREA_PLUGIN);
  await f.client.call(snapshot);
  const finish = await loaded;
  const programs = f.programs();
  const bot = { id: "p1", role: "bot", name: "Project", awake: true } as const;
  programs.event("messagePosted", { botId: "p1", role: "bot", text: "old queued event", id: "55" });
  programs.replyTags(bot, '<pin-card id="old" title="Old task" state="wait">Wait</pin-card>');
  if (how === "ssh" || how === "switched back") await f.use("ssh");
  if (how === "switched back") await f.use("local");
  if (how === "revoked") f.state.denied.add(PIN_AREA_PLUGIN);
  if (how === "removed") await f.remove();
  const host = f.hosts.get(PIN_AREA_PLUGIN)!;
  host.inject({ method: "registered", params: { events: ["messagePosted"] } });
  finish({ failed: [] });
  await flush();
  const pinMessages = f.launches.find(({ plugin }) => plugin === PIN_AREA_PLUGIN)!.messages;
  expect(pinMessages).not.toContainEqual(expect.objectContaining({ method: "replyTag" }));
  if (how !== "removed") expect(pinMessages).not.toContainEqual(expect.objectContaining({ method: "event", params: expect.objectContaining({ name: "messagePosted" }) }));
});

it.each(["accepted", "refused", "link pending"] as const)("won't write or emit follow-ups for a %s send after switching machines", async (stage) => {
  const f = setup();
  f.newMessages([{ id: 1, role: "user", text: "prior message" }]);
  await f.client.call(snapshot);
  const sendResult = deferred<PilotResult>();
  const linkResult = deferred<PilotResult>();
  if (stage === "link pending") {
    f.send.mockResolvedValueOnce({ ok: true, value: { id: 2 } });
    f.link.mockReturnValueOnce(linkResult.promise);
  } else f.send.mockReturnValueOnce(sendResult.promise);
  const pending = f.client.request({ type: "chat.send", botId: "p1", text: "reply", replyTo: "1" });
  await vi.waitFor(() => expect(stage === "link pending" ? f.link : f.send).toHaveBeenCalledOnce());
  await f.use("ssh");
  const eventStart = f.seen.length;
  const postStart = f.posts.length;
  if (stage === "link pending") linkResult.resolve({ ok: false, status: 503 });
  else sendResult.resolve(stage === "refused" ? { ok: false, status: 503 } : { ok: true, value: { id: 2 } });
  expect(await pending).toMatchObject({ ok: stage !== "refused" });
  await flush();
  expect(f.posts.slice(postStart)).not.toContainEqual(expect.objectContaining({ type: "messageMeta" }));
  expect(f.posts.slice(postStart)).not.toContainEqual(expect.objectContaining({ type: "snapshot" }));
  expect(f.seen.slice(eventStart).filter((event) => event.type === "message.removed" || event.type === "message.updated")).toEqual([]);
});

it("sends unchanged text for an empty Pin Area and falls back from unsafe plugin rewrites", async () => {
  const f = setup();
  await f.client.call(snapshot);
  await expect(sendChat(f, "no pins")).resolves.toMatchObject({ ok: true });
  const held = f.hold("beforeSend");
  const waiting = sendChat(f, "safe original");
  const done = await held;
  done({ text: "bad\0rewrite" });
  await expect(waiting).resolves.toMatchObject({ ok: true });
  expect(f.posts.filter((post) => post.type === "send").map((post) => post.text)).toEqual(["no pins", "safe original"]);
});

it("uses visible text for stored and optimistic reply previews", async () => {
  const f = setup();
  f.newMessages([
    { id: 1, role: "user", text: "user words\n\n〔Pin 區現況〕\nprivate briefing" },
    { id: 2, role: "coordinator", text: '<pin-say id="p-0001">answer words</pin-say>', meta: { replyTo: { version: 1, value: 1 } } },
  ]);
  const chat = await f.client.call(snapshot);
  expect(chat.chat?.messages).toContainEqual(expect.objectContaining({ id: "2", text: "answer words", replyPreview: "user words" }));
  await f.client.request({ type: "chat.send", botId: "p1", text: "follow-up", replyTo: "2" });
  expect(f.seen).toContainEqual(expect.objectContaining({
    type: "message.added", message: expect.objectContaining({ text: "follow-up", replyPreview: "answer words" }),
  }));
});

it("removes the streaming bubble when the settled reply contains only pin actions", async () => {
  const f = setup();
  const user = { id: 1, role: "user", text: "hello" } as const;
  const tag = '<pin-card id="work" title="Task" state="wait">Waiting</pin-card>';
  f.newMessages([user], { halted: false, live: { messageId: 1, text: tag, cancelling: false }, recent: [{ messageId: 1, status: "running" }] });
  const start = await f.client.call(snapshot);
  const id = start.chat?.running?.messageId;
  expect(id).toBeTruthy();
  f.newMessages([user, { id: 2, role: "coordinator", text: tag }], { halted: false, recent: [{ messageId: 1, status: "completed" }] });
  await vi.waitFor(() => expect(f.seen).toContainEqual(expect.objectContaining({ type: "message.removed", messageId: id })));
  expect((await f.client.call(snapshot)).chat?.messages.some((message) => message.id === id)).toBe(false);
  await vi.waitFor(() => expect(f.seen).toContainEqual(expect.objectContaining({ type: "chat.pluginData", plugin: PIN_AREA_PLUGIN })));
});

it("recognizes the briefing the bundled Pin Area plugin appends without stripping a bare marker", () => {
  const original = "User text";
  const rewritten = PinArea.withBriefing(original, PinArea.BRIEF + "\nCard state");
  expect(hasBriefing(rewritten)).toBe(true);
  expect(stripBriefing(rewritten)).toBe(original);
  for (const text of [original, original + " " + PinArea.BRIEF, rewritten]) {
    expect(hasBriefing(text)).toBe(PinArea.hasBriefing(text));
    expect(stripBriefing(text)).toBe(PinArea.stripBriefing(text));
  }
});

it("includes seeded pins published after the mirror chat is built and before the first snapshot", async () => {
  const staging = realpathSync.native(mkdtempSync(join(tmpdir(), "adapter-pin-seed-")));
  cleanups.push(() => rmSync(staging, { recursive: true, force: true }));
  const profile = join(staging, "profile");
  mkdirSync(profile);
  const book = PinArea.readBook(null);
  expect(PinArea.addPin(book, { origin: "user", title: "Seeded card", status: "kept", state: "wait", source: "user" }, Date.now()))
    .toMatchObject({ pin: { handle: expect.any(String) } });
  writeFileSync(join(staging, "staged-pin-area-storage.json"), JSON.stringify({ "pins:old": book, "pins:bots": ["old"] }));
  seedPinArea(staging, profile, [{ legacyId: "old", projectId: "p1" }]);
  const f = setup(undefined, {
    beforeStart(dataRoot) {
      const target = join(dataRoot, PIN_AREA_PLUGIN);
      mkdirSync(target, { recursive: true });
      cpSync(join(profile, "v5-adapter", "plugin-data", PIN_AREA_PLUGIN, "storage.json"), join(target, "storage.json"));
    },
  });
  const activate = f.holdActivation(PIN_AREA_PLUGIN);
  await vi.waitFor(() => expect(f.posts).toContainEqual({ type: "snapshot", id: "p1" }));
  await flush();
  activate();
  // Wait for both activation and the view re-ask. Their identical publications are deduplicated.
  const expected = { pins: [expect.objectContaining({ title: "Seeded card" })] };
  await expect(f.call(PIN_AREA_PLUGIN, "view", { botId: "p1" }, "chat")).resolves.toMatchObject({ ok: true, result: { result: expected } });
  expect(f.seen).not.toContainEqual(expect.objectContaining({ type: "chat.pluginData" }));
  expect((await f.client.call(snapshot)).chat?.pluginData?.[PIN_AREA_PLUGIN]).toMatchObject(expected);
});

it("opens the shipped Note program and forwards an edit, quote anchor, live change and margin question", async () => {
  const f = setup();
  await f.client.call(snapshot);
  const frame = (method: string, params = {}) => f.call(NOTE_PLUGIN, method, { botId: "p1", ...params }, "frame", NOTE_PLUGIN);
  expect(await f.call(NOTE_PLUGIN, "read", { botId: "p1" }, "frame", TERMINAL_PLUGIN)).toMatchObject({ ok: false });
  expect(await f.client.call({ type: "plugins.panel", name: NOTE_PLUGIN, panel: "botling.note.tab" }))
    .toMatchObject({ title: "Note" });
  const read = await frame("read");
  if (!read.ok) throw new Error(read.error.message);
  const { mtime } = (read.result as { result: { mtime: number } }).result;
  expect(await frame("write", { text: "# A section", base: mtime })).toMatchObject({ ok: true, result: { result: { saved: true } } });
  const outline = await frame("outline");
  if (!outline.ok) throw new Error(outline.error.message);
  const { cells: [cell] } = (outline.result as { result: { cells: { id: string }[] } }).result;
  expect(cell.id).toBeTruthy();
  expect(f.seen).toContainEqual({
    type: "plugins.emit", plugin: NOTE_PLUGIN, name: "noteChanged", forBot: "p1",
    data: { botId: "p1", mtime: expect.any(Number) },
  });
  f.store.setChoices("p1", { primary: "codex", codexModel: "gpt-6", efforts: { codex: "high" } });
  f.send.mockResolvedValueOnce({ ok: true, value: null });
  const ask = { rid: "q1", question: "問".repeat(4000),
    anchor: { cell: cell.id, label: `Note #${cell.id}`.padEnd(400, "界"),
      kind: "cell", scope: "cell", quote: "字\n".repeat(1999) + "字字" } };
  expect(await frame("marginAsk", ask)).toMatchObject({ ok: true });
  expect(await frame("marginAsk", ask)).toMatchObject({ ok: true, result: { result: { duplicate: true } } });
  const messages = f.posts.filter(({ type }) => type === "send");
  const message = pilotInput.parse(messages[0]);
  if (message.type !== "send") throw new Error("Expected a send.");
  expect(message.text.length).toBeGreaterThan(8192);
  expect(messages).toEqual([
    expect.objectContaining({ id: "p1", engine: "codex", model: "gpt-6", effort: "high",
      text: expect.stringContaining(`> 〔Note #${cell.id}`) }),
  ]);
});

it("refuses Note events, cached image URLs and in-flight asset results across machine changes", async () => {
  const f = setup();
  await f.client.call(snapshot);
  const args = { botId: "p1", data: Buffer.from("picture").toString("base64"), name: "fig.v2.png" };
  const importImage = () => f.call(NOTE_PLUGIN, "importAsset", args, "frame", NOTE_PLUGIN);
  const image = await importImage();
  if (!image.ok) throw new Error(image.error.message);
  const { url } = (image.result as { result: { url: string } }).result;
  const token = url.split("/").at(-1)!;
  const open = () => f.client.request({ type: "card.image", token });
  expect(await open()).toMatchObject({ ok: true });
  vi.spyOn(f.programs(), "status").mockReturnValue({ problem: null, commands: [] });

  const started = deferred();
  const finish = deferred<{ ok: true; bytes: Buffer }>();
  f.noteAsset.mockImplementationOnce(() => { started.resolve(); return finish.promise; });
  const pending = importImage();
  await started.promise;
  await f.use("ssh");
  finish.resolve({ ok: true, bytes: Buffer.from("other bytes") });
  expect(await pending).toMatchObject({ ok: false });
  expect(f.keep).toHaveBeenCalledTimes(1);
  expect(await open()).toMatchObject({ ok: false });
  f.sendEvent({ type: "note", note: { botId: "p1", mtime: 1999 } });
  expect(f.seen).not.toContainEqual(expect.objectContaining({ type: "plugins.emit", plugin: NOTE_PLUGIN,
    name: "noteChanged", data: { botId: "p1", mtime: 1999 } }));
});

it("uses Board state and the native approval for commands requested by the shipped Note", async () => {
  const runner = vi.fn<Runner>(async () => ({ data: '{"value":7}', ranAt: Date.now() }));
  const f = setup(undefined, { cardRunner: runner });
  await f.client.call(snapshot);
  const text = '<show name="report-test" command="printf test"></show>';
  const [{ key }] = noteCards(text).cards;
  const frame = (method: string, params: Record<string, unknown> = {}) =>
    f.call(NOTE_PLUGIN, method, { botId: "p1", ...params }, "frame", NOTE_PLUGIN);
  const approve = { type: "plugins.approve", name: NOTE_PLUGIN, botId: "p1", folder: f.folder, command: "printf test" } as const;
  const ask = { ...approve, type: "plugins.approvalAsk", card: "report-test" } as const;
  const via = { plugin: NOTE_PLUGIN };
  expect(await frame("components")).toMatchObject({ ok: true, result: { result: {
    components: [expect.objectContaining({ name: "report-test" })],
  } } });
  expect(await f.client.request(ask, undefined, via)).toMatchObject({ ok: false });
  expect(await frame("runCard", { key, text })).toMatchObject({ ok: true, result: { result: {
    started: false, needsApproval: { command: approve.command, folder: f.folder, card: "report-test" },
  } } });
  expect(runner).not.toHaveBeenCalled();
  expect(await f.client.request({ ...ask, folder: "/" }, undefined, via)).toMatchObject({ ok: false });
  expect(await f.client.request(ask, undefined, via)).toMatchObject({ ok: true });
  expect(await f.client.request(approve, undefined, via)).toMatchObject({ ok: false });
  expect(await f.client.call(approve)).toEqual({ accepted: true });
  expect(await f.client.request(approve)).toMatchObject({ ok: false });
  expect(await frame("runCard", { key, text })).toMatchObject({ ok: true, result: { result: { started: true } } });
  await vi.waitFor(async () => expect(await frame("cards", { text })).toMatchObject({ ok: true, result: { result: [
    expect.objectContaining({ key, status: "done", data: '{"value":7}' }),
  ] } }));
  expect(runner).toHaveBeenCalledExactlyOnceWith(approve.command, f.folder);
  await f.use("ssh");
  expect(await frame("runCard", { key, text })).toMatchObject({ ok: false });
  expect(runner).toHaveBeenCalledOnce();
});

const installedViews = [
  ["card-bench", "card-bench.tab", "card-bench.open"],
  ["component-board", "component-board.tab", null],
  ["design-duel", "design-duel.arena", "design-duel.open"],
  ["local-whiteboard", "local-whiteboard.tab", null],
  ["progress-tab", "progress-tab.tab", "progress-tab.open"],
] as const;

it("holds installed manifests for user approval, then serves their actual tab declarations and dispatches commands", async () => {
  const f = setup(undefined, { installed: installedViews.map(([name]) => name) });
  await f.client.call(snapshot);
  await f.client.call({ type: "chat.shown", botId: "p1", view: "chat", tab: null });
  for (const [name, view, command] of installedViews) {
    const before = await f.client.call({ type: "plugins.list" });
    const row = before.plugins.find((item) => item.name === name);
    expect(row).toMatchObject({ builtIn: false, enabled: false, grant: "none" });
    expect(row?.asks?.reads).toContain("native code with your OS account's file, process and network access");
    expect(f.hosts.has(name)).toBe(false);
    expect(before.mainTabs?.some((tab) => tab.plugin === name) ?? false).toBe(false);
    await expect(f.client.request({ type: "plugins.panel", name, panel: view })).resolves.toMatchObject({ ok: false });
    const grant = { type: "plugin.grant", plugin: name, ...row!.asks! } as const;
    await expect(f.client.request(grant, undefined, { plugin: name })).resolves.toMatchObject({ ok: false });
    await expect(f.client.request({ ...grant, reads: [] })).resolves.toMatchObject({ ok: false, error: { code: "forbidden" } });
    await expect(f.client.request(grant)).resolves.toMatchObject({ ok: true });
    const panel = await f.client.call({ type: "plugins.panel", name, panel: view });
    expect(panel.source).toContain("activate()");
    await expect(f.call(name, "open", { botId: "p1" }, "frame", "another")).resolves.toMatchObject({ ok: false });
    const opened = command
      ? await f.client.request({ type: "plugins.command", id: command })
      : await f.call(name, "open", { botId: "p1" }, "frame", name);
    expect(opened).toMatchObject({ ok: true, result: { result: view } });
    expect(f.seen).toContainEqual({ type: "plugins.openTab", plugin: name, view, botId: "p1" });
    expect(await f.client.call({ type: "plugins.list" })).toMatchObject({
      mainTabs: expect.arrayContaining([expect.objectContaining({ plugin: name, id: view, bots: ["p1"] })]),
    });
    expect(f.hosts.get(name)?.spec.storageDir).toBe(join(f.dataRoot, name));
    await expect(f.call(name, "crossPluginTab", {}, "frame", name)).resolves.toMatchObject({ ok: false });
  }
});

it("refuses stale approvals, linked packages and linked program storage", async () => {
  const name = "card-bench";
  const f = setup(undefined, { installed: [name] });
  await f.client.call(snapshot);
  const old = f.installed.asks(name)!;
  const dir = join(f.installed.dir, name);
  writeFileSync(join(dir, "dist", "host.mjs"), "// changed");
  await expect(f.client.request({ type: "plugin.grant", plugin: name, ...old })).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
  symlinkSync(join(dir, "dist", "host.mjs"), join(dir, "helper.mjs"));
  expect(f.installed.asks(name)).toBeNull();
  rmSync(join(dir, "helper.mjs"));
  mkdirSync(f.dataRoot, { recursive: true });
  symlinkSync(f.folder, join(f.dataRoot, name), "dir");
  const approved = f.installed.asks(name)!;
  await expect(f.client.request({ type: "plugin.grant", plugin: name, ...approved })).resolves.toMatchObject({ ok: true });
  await expect(f.call(name, "open", {}, "frame", name)).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining("storage") } });
  expect(f.hosts.has(name)).toBe(false);
});

it("invalidates approval for a same-size rewrite with the original modification time restored", async () => {
  const plugin = "card-bench";
  const f = setup(undefined, { installed: [plugin] });
  await f.client.call(snapshot);
  const entry = join(f.installed.dir, plugin, "dist", "host.mjs");
  utimesSync(entry, 1_000, 1_000);
  const original = lstatSync(entry, { bigint: true });
  const asks = f.installed.asks(plugin)!;
  await expect(f.client.request({ type: "plugin.grant", plugin, ...asks })).resolves.toMatchObject({ ok: true });
  expect(f.installed.approved(plugin)).toBe(true);

  // CS-08: fixed delay kept to separate ctime on filesystems with coarse timestamp updates.
  await new Promise((resolve) => setTimeout(resolve, 30));
  writeFileSync(entry, "// synthetic HOST");
  utimesSync(entry, 1_000, 1_000);
  expect(lstatSync(entry, { bigint: true })).toMatchObject({ size: original.size, mtimeNs: original.mtimeNs, ino: original.ino });
  expect(f.installed.approved(plugin)).toBe(false);
});

it.each(["approval", "launch"] as const)("re-hashes bytes at %s even when file metadata is unchanged", async (boundary) => {
  const plugin = "card-bench";
  const f = setup(undefined, { installed: [plugin] });
  await f.client.call(snapshot);
  await vi.waitFor(() => expectProgramLaunches(f));
  const entry = join(f.installed.dir, plugin, "dist", "host.mjs");
  fixedStamps.set(entry, lstatSync(entry, { bigint: true }));
  const asks = f.installed.asks(plugin)!;
  const grant = { type: "plugin.grant", plugin, ...asks } as const;
  if (boundary === "launch") {
    // Record the grant without the client's eager-start pass so the first call starts the host.
    expect(f.installed.decide(grant)).toMatchObject({ ok: true });
  }

  writeFileSync(entry, "// synthetic HOST");
  expect(f.installed.asks(plugin)?.codeHash).toBe(asks.codeHash);
  if (boundary === "approval") {
    await expect(f.client.request(grant)).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.installed.approved(plugin)).toBe(false);
  } else {
    expect(f.installed.approved(plugin)).toBe(true);
    await expect(f.call(plugin, "open", {}, "frame", plugin)).resolves.toMatchObject({
      ok: false, error: { message: "The installed plugin changed before launch." },
    });
  }
  expectProgramLaunches(f);
});

it("refuses calls when approved code changes and retires the host when approval is revoked", async () => {
  const name = "progress-tab";
  const f = setup(undefined, { installed: [name] });
  await f.client.call(snapshot);
  await f.client.call({ type: "chat.shown", botId: "p1", view: "chat", tab: null });
  const asks = f.installed.asks(name)!;
  await f.client.request({ type: "plugin.grant", plugin: name, ...asks });
  await expect(f.call(name, "open", {}, "frame", name)).resolves.toMatchObject({ ok: true });
  const entry = join(f.installed.dir, name, "dist", "host.mjs");
  writeFileSync(entry, "// replacement");
  await expect(f.call(name, "open", {}, "frame", name)).resolves.toMatchObject({ ok: false });
  writeFileSync(entry, "// synthetic host");
  await expect(f.client.request({ type: "plugin.grant", plugin: name, codeHash: asks.codeHash, tier: "none", reads: [], requests: [] }))
    .resolves.toMatchObject({ ok: true });
  expect(f.hosts.get(name)?.terminate).toHaveBeenCalledTimes(1);
  await expect(f.call(name, "open", {}, "frame", name)).resolves.toMatchObject({ ok: false });
});

const installGrant = (f: ReturnType<typeof setup>, name: string) =>
  ({ type: "plugin.grant" as const, plugin: name, ...f.installed.asks(name)! });

async function approvedProgram(name = "progress-tab") {
  const f = setup(undefined, { installed: [name] });
  await f.client.call(snapshot);
  await f.client.call({ type: "chat.shown", botId: "p1", view: "chat", tab: null });
  await expect(f.client.request(installGrant(f, name))).resolves.toMatchObject({ ok: true });
  await expect(f.call(name, "open", {}, "frame", name)).resolves.toMatchObject({ ok: true });
  return { f, name, host: f.hosts.get(name)!, dir: join(f.installed.dir, name) };
}

it.each(["plugins.enable", "plugins.remove"] as const)("revokes approval and the marked tab through %s", async (type) => {
  const { f, name, host } = await approvedProgram();
  const cmd = type === "plugins.enable" ? { type, name, enabled: false } : { type, name };
  await expect(f.client.request(cmd, undefined, { plugin: name })).resolves.toMatchObject({ ok: false });
  expect(f.installed.approved(name)).toBe(true);
  await expect(f.client.request(cmd)).resolves.toMatchObject({ ok: true, result: { plugins: expect.arrayContaining([
    expect.objectContaining({ name, grant: "none", enabled: false, approvalScope: "package" }),
  ]) } });
  expect(f.installed.approved(name)).toBe(false);
  expect(host.terminate).toHaveBeenCalledTimes(1);
  await expect(f.client.request(cmd)).resolves.toMatchObject({ ok: true });
  expect(host.terminate).toHaveBeenCalledTimes(1);
  expect((await f.client.call({ type: "plugins.list" })).mainTabs?.some((tab) => tab.plugin === name)).not.toBe(true);
});

it.each(["call", "event", "beforeSend", "status"] as const)("retires a stale host on %s after an installed helper changes", async (entry) => {
  const { f, name, host, dir } = await approvedProgram();
  writeFileSync(join(dir, "dist", "helper.mjs"), "// new helper");
  if (entry === "call") await expect(f.call(name, "open", {}, "frame", name)).resolves.toMatchObject({ ok: false });
  if (entry === "event") f.programs().event("workspace.changed", {});
  if (entry === "beforeSend") {
    await expect(f.programs().beforeSend({ id: "p1", name: "Test", role: "manager", awake: true }, "original")).resolves.toBe("original");
    expect(host.logs).not.toContainEqual(expect.objectContaining({ method: "beforeSend" }));
  }
  if (entry === "status") expect(f.programs().status(name)).toBeNull();
  await vi.waitFor(() => expect(host.terminate).toHaveBeenCalledTimes(1));
});

it("requires an exact tier, empty request list and current hash, then limits bots.send by permission", async () => {
  const restricted = "local-whiteboard", allowed = "card-bench";
  const f = setup(undefined, { installed: [restricted, allowed] });
  await f.client.call(snapshot);
  const grant = installGrant(f, restricted);
  await expect(f.client.request({ ...grant, tier: "read" })).resolves.toMatchObject({ ok: false, error: { code: "forbidden" } });
  await expect(f.client.request({ ...grant, requests: ["chat.send"] })).resolves.toMatchObject({ ok: false, error: { code: "forbidden" } });
  await expect(f.client.request(grant)).resolves.toMatchObject({ ok: true });
  await expect(f.call(restricted, "send", {}, "frame", restricted)).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining("permission") } });
  expect(f.send).not.toHaveBeenCalled();
  await expect(f.client.request(installGrant(f, allowed))).resolves.toMatchObject({ ok: true });
  await expect(f.call(allowed, "send", {}, "frame", allowed)).resolves.toMatchObject({ ok: true, result: { result: { messageId: "1" } } });
  expect(f.send).toHaveBeenCalledTimes(1);
});

it("keeps the dispatcher grant gate at the local user boundary", async () => {
  const f = setup(undefined, { installed: ["progress-tab"] });
  const programs = f.programs();
  const decide = vi.spyOn(programs, "decide");
  const host = { programs, compat: null, data: new ProgramData({
    track: () => undefined, tracks: () => [], chat: () => undefined, post: async () => ({ ok: false, status: 404 }), emit: () => undefined,
    noteEngine: () => ({}), note: async () => ({ ok: false, status: 404 }), noteAsset: async () => null,
  }), local: true, plugins: () => { throw new Error("Unexpected view read"); } };
  const cmd = installGrant(f, "progress-tab");
  await expect(dispatchProgram(cmd, { plugin: cmd.plugin }, host)).resolves.toBeNull();
  await expect(dispatchProgram(cmd, undefined, { ...host, local: false })).resolves.toBeNull();
  expect(decide).not.toHaveBeenCalled();
});

it("hides unapproved skills and refuses both reserved namespaces", async () => {
  const name = "card-bench";
  const f = setup(undefined, { installed: [name] });
  const root = join(f.installed.dir, name);
  const skill = join(root, "claude", "skills", "bench");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "# Bench");
  for (const alias of ["botling.unlisted", "reserved-name"]) {
    const dir = join(f.installed.dir, alias);
    mkdirSync(dir);
    writeFileSync(join(dir, "web.js"), "// test");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: alias, version: "1.0.0", ccb: { web: "web.js" } }));
  }
  const installed = new InstalledPlugins(join(f.installed.dir, ".."), () => new Set(["reserved-name"]));
  expect(installed.scan().plugins.map((plugin) => plugin.name)).toEqual([name]);
  expect(installed.asks("botling.unlisted")).toBeNull();
  expect(installed.asks("reserved-name")).toBeNull();
  expect(f.installed.skillRoots()).toEqual([]);
  await expect(f.client.request(installGrant(f, name))).resolves.toMatchObject({ ok: true });
  expect(f.installed.skillRoots()).toEqual([{ plugin: name, root: join(root, "claude", "skills") }]);
});

it("invalidates cached approval on same-size content and hashes dotfiles", async () => {
  const { f, name, dir } = await approvedProgram();
  const entry = join(dir, "dist", "host.mjs");
  const before = f.installed.approvedHash(name);
  expect(before).toBeDefined();
  writeFileSync(entry, "// synthetic HOST");
  utimesSync(entry, 1, 1);
  expect(f.installed.approvedHash(name)).toBeUndefined();
  expect(f.installed.asks(name)?.codeHash).not.toBe(before);
  writeFileSync(entry, "// synthetic host");
  expect(f.installed.approvedHash(name)).toBe(before);
  writeFileSync(join(dir, ".helper"), "new");
  expect(f.installed.approvedHash(name)).toBeUndefined();
});

it.each(["hard link", "entries", "depth", "bytes"] as const)("denies a package beyond the %s boundary", (kind) => {
  const name = "card-bench";
  const f = setup(undefined, { installed: [name] });
  const root = join(f.installed.dir, name);
  if (kind === "hard link") linkSync(join(root, "dist", "host.mjs"), join(root, "alias.mjs"));
  if (kind === "entries") for (let i = 0; i < 2_000; ++i) mkdirSync(join(root, String(i)));
  if (kind === "depth") mkdirSync(join(root, ...Array<string>(25).fill("d")), { recursive: true });
  if (kind === "bytes") for (let i = 0; i < 7; ++i) {
    const file = join(root, `large-${i}`);
    writeFileSync(file, "");
    truncateSync(file, 5_000_000);
  }
  expect(f.installed.asks(name)).toBeNull();
});

it("refuses hard-linked installed storage.json before launching the host", async () => {
  const name = "card-bench";
  const f = setup(undefined, { installed: [name] });
  await f.client.call(snapshot);
  const dir = join(f.dataRoot, name);
  mkdirSync(dir, { recursive: true });
  const outside = join(f.folder, "outside");
  writeFileSync(outside, "{}");
  linkSync(outside, join(dir, "storage.json"));
  await expect(f.client.request(installGrant(f, name))).resolves.toMatchObject({ ok: true });
  await expect(f.call(name, "open", {}, "frame", name)).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining("storage") } });
  expect(f.hosts.has(name)).toBe(false);
});

it("retires a running host on a direct tier-none grant and clears its marked tabs", async () => {
  const { f, name, host } = await approvedProgram();
  const grant = { ...installGrant(f, name), tier: "none" as const, reads: [], requests: [] };
  await expect(f.client.request({ ...grant, reads: ["unexpected"] })).resolves.toMatchObject({ ok: false });
  expect(f.installed.approved(name)).toBe(true);
  await expect(f.client.request(grant)).resolves.toMatchObject({ ok: true });
  expect(host.terminate).toHaveBeenCalledTimes(1);
  await expect(f.client.request(installGrant(f, name))).resolves.toMatchObject({ ok: true });
  expect((await f.client.call({ type: "plugins.list" })).mainTabs?.find((tab) => tab.plugin === name)?.bots).toEqual([]);
});
