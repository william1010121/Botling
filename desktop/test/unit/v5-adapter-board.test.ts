// @vitest-environment node
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Host } from "../../../Web/host/src/host";
import { activate } from "../../builtin-plugins/botling.board/src/host";
import { Command, type Event } from "../../src/contract";
import type { PilotResult, PilotSnapshot } from "../../src/contract/pilot";
import type { HostLauncher } from "../../src/core/plugins/host-client";
import { processAlive, signalGroup } from "../../src/core/process/kill-tree";
import { BOARD, BoardCards } from "../../src/main-v3/v5-adapter/board-cards";
import { boardComponents, componentLine } from "../../src/main-v3/v5-adapter/board-components";
import { BotTrack } from "../../src/main-v3/v5-adapter/sync";
import { V5_MACHINES } from "../../src/main-v3/v5-adapter/v5-exclusives";
import { rehearsalArgs } from "../../../core-v5/scripts/rehearsal-args";
import { seedBoardLibrary, seedBoardPins } from "../../../core-v5/scripts/seed-board-pins";
import { V5CoreClient, type V5Event } from "../../src/main-v3/v5-adapter/client";
import { LocalStore } from "../../src/main-v3/v5-adapter/local-store";
import { PluginCompat, readCompatPlugin } from "../../src/main-v3/v5-adapter/plugin-compat";
import { SHIPPED_PROGRAM_GRANTS } from "../../src/main-v3/v5-adapter/plugin-data";
import { PluginPrograms } from "../../src/main-v3/v5-adapter/plugin-programs";
import { readBuiltinPlugins } from "../../src/main-v3/v5-adapter/plugins-bridge";

const disposals: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dispose of disposals.splice(0).reverse()) await dispose();
});

const BOT = "p1";
const COMPONENT = "host-load";
const RUN = "printf '%s' '{\"load\":1}'";
const DETAIL = "printf '%s' '{{host}}'";
const SNAPSHOT = { type: "chat.snapshot", botId: BOT } as const;

function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "v5-board-")));
  disposals.push(() => rmSync(root, { recursive: true, force: true }));
  const shipped = join(root, "shipped");
  const plugin = join(shipped, BOARD);
  const dataRoot = join(root, "v5-adapter", "plugin-data");
  const folder = join(root, "folder");
  const card = join(root, "plugins", "ccb-components", "components", COMPONENT);
  mkdirSync(join(plugin, "dist"), { recursive: true });
  mkdirSync(folder);
  mkdirSync(card, { recursive: true });
  cpSync(join(__dirname, "..", "..", "builtin-plugins", BOARD, "package.json"), join(plugin, "package.json"));
  writeFileSync(join(plugin, "dist", "host.mjs"), "/* shipped test host */");
  writeFileSync(join(plugin, "dist", "web.js"), "export function activate() {}");
  writeFileSync(join(plugin, "dist", "board.css"), "");
  writeFileSync(join(card, "template.html"), "<p>Host load</p>");
  const about = (command: string, detail: string) =>
    writeFileSync(join(card, "about.md"), `Host load\nCommand: ${command}\nDetail command: ${detail}\nRefresh: 2s\n`);
  about(RUN, DETAIL);
  let runs = 0;
  const runner = vi.fn(async (_command: string, _folder: string) => ({ data: JSON.stringify({ load: ++runs }), ranAt: Date.now() }));
  const project = { id: BOT, role: "project", name: "Board test", cwd: folder } as const;
  const seen: Event[] = [];
  const executionFolder = vi.fn(async (): Promise<PilotResult> => ({ ok: true, value: { folder } }));
  let emit!: (event: V5Event) => void;
  let active = "local";
  let snapshots = 0;
  let turnSnapshot: Pick<PilotSnapshot, "messages" | "coordinator"> | undefined;
  let projectName = project.name as string;
  let crash = () => {};
  let compat!: PluginCompat;
  let programs!: PluginPrograms;
  const launch: HostLauncher = (_script, _cwd, _env, handlers) => {
    const send = (message: unknown) => handlers.data(JSON.stringify(message) + "\n");
    const host = new Host(send, async () => activate);
    crash = () => handlers.exit(1, null);
    queueMicrotask(() => host.notify("ready", { pid: 1 }));
    return { pid: 1, write: (line) => { void host.receive(JSON.parse(line)); }, terminate: async () => undefined };
  };
  const board = boardComponents(root, shipped, runner);
  const scan = () => readBuiltinPlugins(shipped);
  const client = new V5CoreClient({
    store: new LocalStore(null), audit: () => undefined, onEvent: ({ event }) => seen.push(event),
    builtins: scan, board, virtualPlugins: true,
    compat: (changed, program) => compat = new PluginCompat({ dir: shipped, builtins: scan, audit: () => undefined, changed, program }),
    programs: (world, methods) => programs = new PluginPrograms({ shipped, dataRoot, script: "test-host", node: { command: "", launch },
      grants: SHIPPED_PROGRAM_GRANTS, audit: () => undefined }, world, methods),
    connection: (send) => {
      emit = send;
      return {
        connect() {}, close: async () => undefined,
        upload: async () => ({ ok: false, status: 503 }), download: async () => ({ ok: false, status: 503 }),
        machines: () => ({ active, machines: ["local", "ssh"].map((id) => ({ id, label: id, online: true, removable: false })) }),
        use: (id) => { active = id; },
        post: async (input): Promise<PilotResult> => {
          switch (input.type) {
            case "bots": return { ok: true, value: [project] };
            case "snapshot": snapshots++; return { ok: true, value: {
              project: { ...project, name: projectName }, workers: [], approvals: [], nextBefore: null,
              messages: [{ id: 1, role: "coordinator", text: `Current load <show name="${COMPONENT}"/>` }], ...turnSnapshot,
            } };
            case "executionFolder": return executionFolder();
            case "plugins": return { ok: true, value: [] };
            default: return { ok: false, status: 404 };
          }
        },
      };
    },
  });
  client.start();
  emit({ type: "ready" });
  disposals.push(() => client.stop());

  const call = (method: string, params: unknown, from: "frame" | "chat" = "chat") =>
    client.call(Command.parse({ type: "plugins.call", name: BOARD, from, method, params }) as Extract<Command, { type: "plugins.call" }>);
  const action = (data: unknown) => call("action", { botId: BOT, action: data });
  const pin = () => action({ type: "pin", id: "test-pin", messageID: "1", index: 0, refresh: "interval", minutes: 1, seconds: 2 });
  const ask = { type: "plugins.approvalAsk", name: BOARD, botId: BOT, command: RUN, folder, card: "pin/TEST-PIN", component: COMPONENT } as const;
  const approve = { type: "plugins.approve", name: BOARD, botId: BOT, command: RUN, folder, component: COMPONENT, detail: DETAIL } as const;
  const updateTurn = (snapshot: Pick<PilotSnapshot, "messages" | "coordinator">) => {
    turnSnapshot = snapshot;
    emit({ type: "changed", projectIds: [BOT] });
  };
  return { root, shipped, card, about, folder, runner, client, seen, call, action, pin, ask, approve, executionFolder, updateTurn,
    renameForSnapshot: (name: string) => { projectName = name; }, emit: (event: V5Event) => emit(event), snapshots: () => snapshots, crash: () => crash(), board, compat, programs };
}

it("projects a chat card, pins it, asks the app sheet and refreshes through the shipped Board host", async () => {
  const f = setup();
  const snap = await f.client.call(SNAPSHOT);
  expect(snap.components[COMPONENT]?.template).toContain("Host load");
  expect(snap.chat?.messages[0]).toMatchObject({ text: "Current load", displays: [{ name: COMPONENT, command: RUN, folder: f.folder, status: "approve" }] });
  expect(await f.pin()).toEqual({ result: { pinned: true } });
  expect(await f.action({ type: "pinsVisible", ids: ["TEST-PIN"] })).toEqual({ result: { ran: 0 } });
  expect(f.runner).not.toHaveBeenCalled();
  expect(await f.action({ type: "pinCommand", id: "TEST-PIN", command: RUN, folder: f.folder })).toMatchObject({ result: { accepted: false, needsApproval: { command: RUN } } });
  expect(await f.client.call(f.approve)).toEqual({ accepted: false });
  expect(await f.client.call(f.ask)).toEqual({ needsApproval: { command: RUN, folder: f.folder, detail: DETAIL, card: COMPONENT } });
  expect(await f.client.request(f.approve, "injected", { plugin: BOARD })).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(await f.client.call({ ...f.approve, detail: "changed" })).toEqual({ accepted: false });
  expect(await f.client.call(f.approve)).toEqual({ accepted: true });
  expect(await f.client.call(f.approve)).toEqual({ accepted: false });
  expect(f.runner).not.toHaveBeenCalled();
  expect(await f.action({ type: "pinCommand", id: "TEST-PIN", command: RUN, folder: f.folder })).toMatchObject({ result: { accepted: true } });
  await vi.waitFor(() => expect(f.seen).toContainEqual(expect.objectContaining({
    type: "chat.pluginData", plugin: BOARD, data: expect.objectContaining({ pins: [expect.objectContaining({ display: expect.objectContaining({ data: '{"load":1}' }) })] }),
  })));
  expect(f.runner).toHaveBeenCalledExactlyOnceWith(RUN, f.folder);
  const restored = boardComponents(f.root, f.shipped);
  expect(restored.commands.isApproved(RUN, f.folder)).toBe(true);
  expect(restored.commands.isApproved(`Detail command: ${DETAIL}`, f.folder)).toBe(false);
  expect(restored.commands.isDetailApproved(DETAIL, f.folder)).toBe(true);
  const now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now + 10_000);
  await vi.waitFor(() => expect(f.runner).toHaveBeenCalledTimes(2), { timeout: 5_000 });
  expect((await f.client.call(SNAPSHOT)).chat?.pluginData?.[BOARD]).toBeDefined();
});

it("finishes a reply with its projected card and text after the settled snapshot", async () => {
  const f = setup();
  await f.client.call(SNAPSHOT);
  await f.client.call({ type: "chat.shown", botId: BOT, view: "chat", tab: null });
  const prompt = { id: 5, role: "user", text: "What is the CPU load?" } as const;
  f.updateTurn({
    messages: [prompt],
    coordinator: { halted: false, live: { messageId: 5, text: "Checking", cancelling: false }, recent: [{ messageId: 5, status: "running" }] },
  });
  await vi.waitFor(() => expect(f.seen).toContainEqual(expect.objectContaining({ type: "turn.started", messageId: "r.5" })));
  f.updateTurn({
    messages: [prompt, { id: 6, role: "coordinator", text: `Current load <show name="${COMPONENT}"/>` }],
    coordinator: { halted: false, recent: [{ messageId: 5, status: "completed" }] },
  });
  await vi.waitFor(() => expect(f.seen).toContainEqual(expect.objectContaining({
    type: "message.updated", botId: BOT, message: expect.objectContaining({
      id: "r.5", state: "done", text: "Current load", displays: [expect.objectContaining({ name: COMPONENT })],
    }),
  })));
});

it("closes Board when the v5 client stops", async () => {
  const f = setup();
  const close = vi.spyOn(f.board, "close");
  await f.client.call(SNAPSHOT);
  await f.client.stop();
  expect(close).toHaveBeenCalledOnce();
});

it("refuses stale pin approvals and new commands after a folder lookup loses authority", async () => {
  const f = setup();
  await f.client.call(SNAPSHOT);
  await f.pin();
  expect(await f.client.request({ ...f.ask, card: "pin/OTHER" })).toMatchObject({ ok: false });
  expect(await f.client.request({ ...f.ask, command: "echo changed" })).toMatchObject({ ok: false });
  expect(await f.client.request({ ...f.ask, folder: f.root })).toMatchObject({ ok: false });
  await f.client.call(f.ask);
  f.about(RUN, "echo new detail");
  expect(await f.client.call(f.approve)).toEqual({ accepted: false });
  f.about(RUN, DETAIL);
  await f.client.call(f.ask);
  await f.action({ type: "unpin", id: "TEST-PIN" });
  expect(await f.client.call(f.approve)).toEqual({ accepted: false });
  await f.pin();
  await f.client.call(f.ask);
  let finish!: (result: PilotResult) => void;
  let entered!: () => void;
  const lookup = new Promise<void>((resolve) => { entered = resolve; });
  f.executionFolder.mockImplementationOnce(() => {
    entered();
    return new Promise((resolve) => { finish = resolve; });
  });
  const allowing = f.client.request(f.approve);
  await lookup;
  await f.client.stop();
  finish({ ok: true, value: { folder: f.folder } });
  expect(await allowing).toMatchObject({ ok: false });
  expect(boardComponents(f.root, f.shipped).commands.isApproved(RUN, f.folder)).toBe(false);
  expect(f.runner).not.toHaveBeenCalled();
});

it("checks the chat card and refresh cooldown before running and refuses a plugin caller", async () => {
  const f = setup();
  await f.client.call(SNAPSHOT);
  const run = { type: "component.command", botId: BOT, messageId: "1", index: 0, command: RUN, folder: f.folder } as const;
  const approve = { ...run, type: "component.approve", detail: DETAIL } as const;
  expect(await f.client.call({ ...run, command: "echo other" })).toEqual({ accepted: false });
  expect(await f.client.call(run)).toMatchObject({ accepted: false, needsApproval: { command: RUN, detail: DETAIL } });
  expect(await f.client.request(approve, "injected", { plugin: BOARD })).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(await f.client.call({ ...approve, detail: "changed" })).toEqual({ accepted: false });
  expect(await f.client.call({ ...approve, folder: f.root })).toEqual({ accepted: false });
  expect(await f.client.call(approve)).toEqual({ accepted: true });
  await vi.waitFor(() => expect(f.seen).toContainEqual(expect.objectContaining({
    type: "message.updated", botId: BOT, message: expect.objectContaining({ displays: [expect.objectContaining({ status: "done" })] }),
  })));
  expect(await f.client.call({ ...run, live: true, force: true })).toEqual({ accepted: false });
  expect(f.runner).toHaveBeenCalledTimes(1);
});

it("refuses a linked template, directory or FIFO before projecting a component", async () => {
  const f = setup();
  const template = join(f.card, "template.html");
  const elsewhere = join(f.root, "outside.html");
  writeFileSync(elsewhere, "<p>Outside</p>");
  rmSync(template);
  symlinkSync(elsewhere, template);
  expect(boardComponents(f.root, f.shipped).library.template(COMPONENT)).toBeNull();
  rmSync(template);
  mkdirSync(template);
  expect(boardComponents(f.root, f.shipped).library.template(COMPONENT)).toBeNull();
  rmSync(template, { recursive: true });
  execFileSync("mkfifo", [template]);
  expect(boardComponents(f.root, f.shipped).library.template(COMPONENT)).toBeNull();
});

function folderGate(post: ReturnType<typeof vi.fn<() => Promise<PilotResult>>>, folder: string) {
  let reply!: (result: PilotResult) => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  post.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; entered(); }));
  return { started, succeed: () => reply({ ok: true, value: { folder } }), fail: () => reply({ ok: false, status: 503 }) };
}

it("honors an unchanged snapshot during Allow and recovers from a later temporary Pin Bar refusal", async () => {
  const f = setup();
  await f.client.call(SNAPSHOT);
  await f.pin();
  await f.client.call(f.ask);
  const gate = folderGate(f.executionFolder, f.folder);
  const allowing = f.client.call(f.approve);
  await gate.started;
  const before = f.snapshots();
  f.renameForSnapshot("Refreshed Board");
  f.emit({ type: "changed", projectIds: [BOT] });
  await vi.waitFor(() => expect(f.snapshots()).toBeGreaterThan(before));
  // Wait for the snapshot's application, not just its HTTP read.
  await vi.waitFor(() => expect(f.seen.some((event) => event.type === "bot.updated" && event.bot.name === "Refreshed Board")).toBe(true));
  gate.succeed();
  expect(await allowing).toEqual({ accepted: true });
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
  f.executionFolder.mockResolvedValueOnce({ ok: false, status: 503 });
  await expect(f.call("view", { botId: BOT })).rejects.toThrow("temporarily unavailable");
  await expect(f.call("view", { botId: BOT })).resolves.toEqual({ result: null });
  expect((await f.client.call(SNAPSHOT)).chat?.pluginData?.[BOARD]).toMatchObject({ pins: [{ id: "TEST-PIN" }] });
});

it("blocks ApprovalSheet while the Board host is failed or its web part is revoked", async () => {
  const f = setup();
  await f.client.call(SNAPSHOT);
  await f.pin();
  f.crash();
  await vi.waitFor(() => expect(f.programs.status(BOARD)?.problem).toMatch(/host failed/i));
  await expect(f.client.call(f.ask)).rejects.toThrow("unavailable");
  f.compat.failed(BOARD, "web failed");
  await expect(f.client.call(f.ask)).rejects.toThrow("unavailable");
  expect(f.runner).not.toHaveBeenCalled();
});

it("uses local-only routes and keeps local templates out of a connected SSH view", async () => {
  const f = setup();
  await f.client.call(SNAPSHOT);
  const token = f.board.images.register(join(f.root, "chart.png"), "image/png").split("/").at(-1)!;
  const image = { type: "card.image", token } as const;
  expect(await f.client.call(image)).toMatchObject({ type: "image/png" });
  f.emit({ type: "offline" });
  expect(await f.client.request(image)).toMatchObject({ ok: false });
  await f.client.request({ type: "plugins.call", name: V5_MACHINES, method: "use", params: { id: "ssh" }, from: "frame" },
    undefined, { plugin: V5_MACHINES });
  f.emit({ type: "ready" });
  const remote = await f.client.call(SNAPSHOT);
  expect(remote.components[COMPONENT]).toBeUndefined();
  expect(remote.chat?.messages[0]?.displays).toBeUndefined();
  expect(await f.client.request(image)).toMatchObject({ ok: false });
});

function boundary() {
  const f = setup();
  const project = { id: BOT, name: "Test", cwd: f.folder };
  const track = new BotTrack(project);
  const state = { active: true, served: true, generation: 0, track: track as BotTrack | undefined, command: RUN, pinned: true };
  const posted = vi.fn(async (): Promise<PilotResult> => ({ ok: true, value: { folder: f.folder } }));
  const emitted = vi.fn();
  const shown = vi.fn<() => ReturnType<BoardCards["project"]> | undefined>();
  const cardChanged = vi.fn();
  const service = new BoardCards(f.board, {
    servesNote: () => false,
    active: () => state.active, servesBoard: () => state.served, generation: () => state.generation,
    post: posted, track: () => state.track, emit: emitted, message: shown,
    published: () => ({ pins: state.pinned ? [{ id: "TEST-PIN", name: COMPONENT, display: { command: state.command } }] : [] }),
    cardChanged, componentsChanged: () => {},
  });
  const manifest = readCompatPlugin(f.shipped, BOARD);
  if (typeof manifest === "string") throw new Error(manifest);
  const context = { plugin: BOARD, current: () => true };
  const methods = new Map(service.methods());
  const rpc = (method: string, params: Record<string, unknown>, caller = context) =>
    methods.get(method)!.run({ bot: BOT, plugin: caller.plugin, ...params }, { ...caller, manifest });
  const run = () => rpc("cards.run", { card: "pin/TEST-PIN", command: RUN, force: true });
  const approve = () => f.board.commands.allow(RUN, DETAIL, f.folder);
  const detail = { type: "component.detail", botId: BOT, name: COMPONENT, folder: f.folder, values: { host: "local" } } as const;
  return { ...f, service, posted, state, track, project, rpc, run, approve, detail, shown, emitted, cardChanged, approvePin: f.approve };
}

it("rechecks active machine, grant, track, generation and changed cwd at the RPC use site", async () => {
  const f = boundary();
  f.approve();
  const deny = async (mutate: () => void, restore: () => void) => {
    const gate = folderGate(f.posted, f.folder);
    const waiting = expect(f.run()).rejects.toThrow("temporarily unavailable");
    await gate.started;
    mutate();
    gate.succeed();
    await waiting;
    restore();
    expect(f.runner).not.toHaveBeenCalled();
  };
  await deny(() => { f.state.active = false; }, () => { f.state.active = true; });
  await deny(() => { f.state.served = false; }, () => { f.state.served = true; });
  await deny(() => { f.state.track = undefined; }, () => { f.state.track = f.track; });
  await deny(() => { f.state.generation++; }, () => {});
  await deny(() => { f.track.project = { ...f.project, cwd: f.root }; }, () => { f.track.project = f.project; });
  const linked = join(f.root, "linked-cwd");
  symlinkSync(f.folder, linked);
  f.posted.mockResolvedValueOnce({ ok: true, value: { folder: linked } });
  await expect(f.run()).rejects.toThrow("temporarily unavailable");
  expect(f.runner).not.toHaveBeenCalled();
  expect(await f.run()).toBe(true);
});

it("requires the Board caller, its service grant and the actual pin in cards.* RPC", async () => {
  const f = boundary();
  const params = { card: "pin/TEST-PIN", command: RUN, force: true };
  f.approve();
  expect(() => f.rpc("cards.run", params, { plugin: "botling.pin-area", current: () => true })).toThrow(/shipped Board/);
  f.state.served = false;
  expect(() => f.rpc("cards.run", params)).toThrow(/shipped Board/);
  f.state.served = true;
  let current = true;
  const gate = folderGate(f.posted, f.folder);
  const waiting = expect(f.rpc("cards.run", params, { plugin: BOARD, current: () => current })).rejects.toThrow(/temporarily/);
  await gate.started;
  current = false;
  gate.succeed();
  await waiting;
  f.state.pinned = false;
  expect(await f.run()).toBe(false);
  await expect(f.rpc("cards.ask", { card: "pin/TEST-PIN", command: RUN, name: COMPONENT })).rejects.toThrow(/changed/);
  f.state.pinned = true;
  rmSync(join(f.card, "template.html"));
  expect(await f.run()).toBe(false);
  expect(f.runner).not.toHaveBeenCalled();
});

it("binds Allow to the Board, the current track and generation, and the live request", async () => {
  const f = boundary();
  expect(f.service.request({ ...f.ask, name: "botling.pin-area" })).toBeNull();
  f.state.served = false;
  expect(await f.service.request(f.ask)).toMatchObject({ ok: false });
  f.state.served = true;
  const refuse = async (change: () => void, restore: () => void) => {
    expect(await f.service.request(f.ask)).toMatchObject({ ok: true, result: { needsApproval: { command: RUN } } });
    change();
    expect(await f.service.request(f.approvePin)).toMatchObject({ ok: true, result: { accepted: false } });
    restore();
  };
  await refuse(() => { f.state.track = new BotTrack(f.project); }, () => { f.state.track = f.track; });
  await refuse(() => { f.state.generation++; }, () => {});
  const base = Date.now();
  const clock = vi.spyOn(Date, "now");
  await refuse(() => clock.mockReturnValue(base + 300_001), () => clock.mockRestore());
  expect(f.board.commands.isApproved(RUN, f.folder)).toBe(false);
});

it("gates Detail saves by folder, actual card, and Board availability", async () => {
  const f = boundary();
  f.approve();
  const saving = { ...f.detail, card: "pin/TEST-PIN", command: RUN };
  expect(await f.service.request({ ...saving, folder: f.root })).toMatchObject({ result: { ok: false } });
  expect(await f.service.request({ ...saving, card: "pin/WRONG" })).toMatchObject({ result: { ok: false } });
  f.state.served = false;
  expect(await f.service.request(saving)).toMatchObject({ result: { ok: false } });
  f.state.served = true;
  expect(f.runner).not.toHaveBeenCalled();
  expect(await f.service.request(saving)).toMatchObject({ result: { ok: true } });
  expect(f.runner).toHaveBeenCalledTimes(1);
});

it("keeps other markup and forbids user and remote projection or refresh events", async () => {
  const f = boundary();
  const controls = '<choices question="Keep?">yes</choices> <agent-message to="Main">visible</agent-message> <new-bot name="A"/> <sub-bot name="B"/> <component name="C"/>';
  const line = { id: "1", role: "bot", text: `<show name="${COMPONENT}"/> ${controls}`, time: new Date().toISOString(), state: "done" } as const;
  await f.service.prepare(f.track);
  const own = f.service.project(f.track, line);
  expect(own.text).toBe(controls);
  expect(own.displays).toHaveLength(1);
  f.shown.mockReturnValue({ ...own, state: "failed", text: "Last settled text" });
  f.board.commands.onChange(`${BOT}\0${line.id}/0`);
  expect(f.emitted).toHaveBeenCalledWith(expect.objectContaining({ message: expect.objectContaining({ state: "failed", text: "Last settled text" }) }));
  const authored = { ...line, role: "user" } as const;
  expect(f.service.project(f.track, authored)).toBe(authored);
  expect(componentLine(f.board, authored, f.folder, () => "unused")).toBe(authored);
  const refused = { ...line, id: "2" };
  f.state.active = false;
  expect(f.service.project(f.track, refused)).toBe(refused);
  f.board.commands.onChange(`${BOT}\0pin/TEST-PIN`);
  expect(f.cardChanged).not.toHaveBeenCalled();
  f.state.active = true;
  f.board.commands.onChange(`${BOT}\0pin/TEST-PIN`);
  expect(f.cardChanged).toHaveBeenCalledWith("pin/TEST-PIN");
});

it("preserves a reply with more than twenty show tags", () => {
  const f = setup();
  const line = {
    id: "1", role: "bot", time: new Date().toISOString(),
    text: `Current load ${`<show name="${COMPONENT}"/>`.repeat(21)}`,
  } as const;
  expect(componentLine(f.board, line, f.folder, (index) => String(index))).toBe(line);
});

it("separates exact run and Detail grants by folder and rejects live runs without a refresh", async () => {
  const f = boundary();
  const commands = f.board.commands;
  const same = "printf local";
  commands.allow(RUN, same, f.folder);
  expect(commands.isApproved(same, f.folder)).toBe(false);
  expect(commands.isApproved(RUN, f.root)).toBe(false);
  expect(commands.isDetailApproved(RUN, f.folder)).toBe(false);
  writeFileSync(join(f.card, "about.md"), `Command: ${RUN}\n`);
  await f.service.prepare(f.track);
  f.service.project(f.track, { id: "1", role: "bot", text: `<show name="${COMPONENT}"/>`, time: new Date().toISOString() });
  const run = { type: "component.command", botId: BOT, messageId: "1", index: 0, command: RUN, folder: f.folder, live: true } as const;
  expect(await f.service.request(run)).toMatchObject({ result: { accepted: false } });
  expect(f.runner).not.toHaveBeenCalled();
});

it("validates cached template and about.md paths before serving their bytes", () => {
  const f = setup();
  const library = f.board.library;
  const about = join(f.card, "about.md");
  const outside = join(f.root, "outside.md");
  expect(library.command(COMPONENT)).toBe(RUN);
  writeFileSync(outside, "Command: other");
  rmSync(about);
  symlinkSync(outside, about);
  expect(library.command(COMPONENT)).toBeNull();

});

it("seeds pins by the importer's hashed Main ID and refuses overwrite, symlinks, hard links and linked directories", () => {
  const f = setup();
  const staging = join(f.root, "staging");
  const profile = join(f.root, "profile");
  mkdirSync(staging);
  mkdirSync(profile);
  const staged = join(staging, "staged-board-storage.json");
  writeFileSync(staged, JSON.stringify({ "pins:current": [{ id: "direct", name: "cpu" }],
    "pins:6A0B0000-0000-4000-8000-000000000002": [{ id: "former", name: "gpu", command: RUN }] }));
  const mapping = [{ legacyId: "current", projectId: "v3-abc123" }];
  expect(() => seedBoardPins(staging, profile, mapping, "missing")).toThrow(/not in the import mapping/);
  expect(seedBoardPins(staging, profile, mapping, "current")).toMatchObject({ pins: 2, needsApproval: 1, unmapped: 0 });
  const target = join(profile, "v5-adapter", "plugin-data", BOARD, "storage.json");
  expect(JSON.parse(readFileSync(target, "utf8"))).toMatchObject({ "pins:bots": ["v3-abc123"], "pins:v3-abc123": [{ id: "direct" }, { id: "former" }] });
  expect(() => seedBoardPins(staging, profile, mapping, "current")).toThrow(/EEXIST/);
  const linked = join(f.root, "linked");
  mkdirSync(linked);
  symlinkSync(profile, join(linked, "v5-adapter"));
  expect(() => seedBoardPins(staging, linked, mapping)).toThrow(/isolated real directory/);
  const link = join(f.root, "hard");
  linkSync(staged, link);
  expect(() => seedBoardPins(staging, profile, mapping)).toThrow(/unlinked/);
  rmSync(staged);
  symlinkSync(link, staged);
  expect(() => seedBoardPins(staging, profile, mapping)).toThrow(/ELOOP/);
});

it("rejects staged Board storage over 16 MiB", () => {
  const { root } = setup();
  const profile = join(root, "profile");
  mkdirSync(profile);
  writeFileSync(join(root, "staged-board-storage.json"), "{}" + " ".repeat(16 * 1024 * 1024 - 1));
  expect(() => seedBoardPins(root, profile, [])).toThrow(/unlinked regular staged file/);
  expect(existsSync(join(profile, "v5-adapter"))).toBe(false);
});

it("accepts both rehearsal seed options in one command in either order", () => {
  const pinArea = ["--seed-pin-area", "/isolated/pin-area"];
  const board = ["--board-main", "old-main", "--seed-board", "/isolated/board"];
  for (const flags of [[...pinArea, ...board], [...board, ...pinArea]]) {
    expect(rehearsalArgs(["export.json", "assets", "state", ...flags])).toEqual({
      input: "export.json", assets: "assets", target: "state",
      pinArea: "/isolated/pin-area", board: "/isolated/board", boardMain: "old-main",
    });
  }
});

it("copies only staged components and scripts without following links or overwriting a destination", () => {
  const f = setup();
  const source = join(f.root, "staged-ccb-components");
  const profile = join(f.root, "profile");
  mkdirSync(join(source, "components", "card"), { recursive: true });
  mkdirSync(join(source, "scripts"));
  mkdirSync(profile);
  writeFileSync(join(source, "components", "card", "template.html"), "<p/>");
  writeFileSync(join(source, "scripts", "local.sh"), "#!/bin/sh\n", { mode: 0o700 });
  const linked = join(source, "scripts", "linked");
  symlinkSync(f.folder, linked);
  expect(() => seedBoardLibrary(f.root, profile)).toThrow();
  expect(existsSync(join(profile, "plugins", "ccb-components"))).toBe(false);
  rmSync(linked);
  expect(seedBoardLibrary(f.root, profile)).toMatchObject({ files: 2, references: [] });
  const installed = join(profile, "plugins", "ccb-components", "scripts", "local.sh");
  expect(readFileSync(installed, "utf8")).toBe("#!/bin/sh\n");
  expect(() => seedBoardLibrary(f.root, profile)).toThrow(/EEXIST/);
  expect(readFileSync(installed, "utf8")).toBe("#!/bin/sh\n");
});

function runningCard() {
  vi.stubEnv("BOTLING_PLAIN_SHELL", "1");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "v5-board-ledger-")));
  disposals.push(() => rmSync(root, { recursive: true, force: true }));
  const shipped = join(root, "shipped");
  const board = boardComponents(root, shipped);
  disposals.push(board.close);
  const command = "exec sleep 10";
  board.commands.allow(command, null, root);
  const done = board.commands.run("card", command, root);
  const file = join(root, "v5-adapter", "card-children.json");
  const entries = JSON.parse(readFileSync(file, "utf8")) as { pgid: number; started: string; core: number }[];
  expect(entries).toHaveLength(1);
  const entry = entries[0]!;
  disposals.push(async () => {
    if (processAlive(entry.pgid)) signalGroup(entry.pgid, "SIGKILL");
    await done;
  });
  expect(processAlive(entry.pgid)).toBe(true);
  return { root, shipped, command, board, file, entry, done };
}

it("ends and reaps a running card command when Board closes", async () => {
  const f = runningCard();
  f.board.close();
  await f.done;
  expect(processAlive(f.entry.pgid)).toBe(false);
  expect(f.board.commands.runOf("card", f.command, f.root)?.status).toBe("failed");
});

it("reaps a card command left by a dead app when Board starts", async () => {
  const f = runningCard();
  writeFileSync(f.file, JSON.stringify([{ ...f.entry, core: 2_000_000_000 }]));
  boardComponents(f.root, f.shipped);
  await f.done;
  expect(f.board.commands.runOf("card", f.command, f.root)?.status).toBe("failed");
  await vi.waitFor(() => expect(processAlive(f.entry.pgid)).toBe(false));
});
