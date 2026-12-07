// @vitest-environment node
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Host } from "../../../Web/host/src/host";
import { activate } from "../../builtin-plugins/botling.board/src/host";
import { Command, type Event } from "../../src/contract";
import type { PilotResult } from "../../src/contract/pilot";
import type { HostLauncher } from "../../src/core/plugins/host-client";
import { BOARD } from "../../src/main-v3/v5-adapter/board-cards";
import { boardComponents } from "../../src/main-v3/v5-adapter/board-components";
import { V5CoreClient, type V5Event } from "../../src/main-v3/v5-adapter/client";
import { LocalStore } from "../../src/main-v3/v5-adapter/local-store";
import { PluginCompat } from "../../src/main-v3/v5-adapter/plugin-compat";
import { SHIPPED_PROGRAM_GRANTS } from "../../src/main-v3/v5-adapter/plugin-data";
import { PluginPrograms } from "../../src/main-v3/v5-adapter/plugin-programs";
import { readBuiltinPlugins } from "../../src/main-v3/v5-adapter/plugins-bridge";

const disposals: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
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
  const launch: HostLauncher = (_script, _cwd, _env, handlers) => {
    const send = (message: unknown) => handlers.data(JSON.stringify(message) + "\n");
    const host = new Host(send, async () => activate);
    queueMicrotask(() => host.notify("ready", { pid: 1 }));
    return { pid: 1, write: (line) => { void host.receive(JSON.parse(line)); }, terminate: async () => undefined };
  };
  const board = boardComponents(root, shipped, runner);
  const scan = () => readBuiltinPlugins(shipped);
  const client = new V5CoreClient({
    store: new LocalStore(null), audit: () => undefined, onEvent: ({ event }) => seen.push(event),
    builtins: scan, board, virtualPlugins: true,
    compat: (changed, program) => new PluginCompat({ dir: shipped, builtins: scan, audit: () => undefined, changed, program }),
    programs: (world, methods) => new PluginPrograms({ shipped, dataRoot, script: "test-host", node: { command: "", launch },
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
            case "snapshot": return { ok: true, value: {
              project, workers: [], approvals: [], nextBefore: null,
              messages: [{ id: 1, role: "coordinator", text: `Current load <show name="${COMPONENT}"/>` }],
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
  return { root, shipped, card, about, folder, runner, client, seen, call, action, pin, ask, approve, executionFolder };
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
