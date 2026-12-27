// The local window can submit directly. Plugin frames carry via and use the installed plugin grant.
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { Command } from "../../src/contract";
import { COMMAND_SCOPES, type CmdBody, type Scope, type Slot, type Via } from "../../src/protocol";
import type { PluginRow } from "../../src/protocol/table-rows";
import { effectCheckpointSink } from "../../src/server/effects";
import { ensureBot } from "../../src/server/effects/log-ops";
import { IntentRuntime } from "../../src/server/intents";
import { LiveChannel } from "../../src/server/live";
import { LogHub } from "../../src/server/log";
import { ownTableStream, putRow } from "../../src/server/replica/tables";
import { PLUGIN_COMMAND_NEEDS_GRANT, PLUGIN_FRAME_COMMANDS, grantAllows, pluginCommandNeedsGrant } from "../../src/server/slots/grant-check";
import { openServerStore, type ServerStore } from "../../src/server/store";
import { testRoot } from "../botlingd-harness";
import { FakeTurnEngine } from "../fixtures/fake-turn-engine";
import { FeLink, MemoryFeStorage } from "../../src/fe-link";
import { RendererAdapter } from "../../src/main-v3/renderer-adapter";
import { FakeClock, FakeServer, flush, SRV_STREAM } from "./fe-link-harness";
import { fakeCommand } from "../helpers/typed-fakes";

const root = testRoot("plugin-rescope");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanups.splice(0).reverse()) await step(); });

const BOT = "6A0B0000-0000-4000-8000-000000000002";
const EPOCH = "0123456789abcdef0123456789abcdef";
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const PLUGIN_COMMANDS = ["plugins.command", "plugins.linkCommand", "plugins.tabCommand", "plugins.call"] as const;
let folders = 0;

const link = (id: string) => fakeCommand({ type: "plugins.linkCommand", id, botId: BOT, messageId: "m1", url: "https://x.test/a.pdf" });
const tab = (id: string) => fakeCommand({ type: "plugins.tabCommand", id, botId: BOT, tabId: "t1", url: "https://x.test/a.pdf" });
const pcommand = (id: string, extra: object = {}) => fakeCommand({ type: "plugins.command", id, ...extra });
const pcall = (name: string) => fakeCommand({ type: "plugins.call", name, method: "start", params: {}, from: "web" });
/** One command of each of the four types that names plugin `plugin`. */
const own = (plugin: string): Command[] => [pcommand(`${plugin}.go`), link(`${plugin}.go`), tab(`${plugin}.go`), pcall(plugin)];

function row(over: { codeHash?: string; tier?: "read" | "request" | "write"; requests?: string[]; grants?: Record<string, unknown> } = {}): PluginRow {
  return {
    codeHash: over.codeHash ?? H1,
    manifest: { tier: over.tier ?? "write", reads: [], requests: over.requests ?? [], owns: [], provides: [], requires: [], uses: [], clients: [], needsShell: [] },
    author: "user",
    grants: over.grants ?? {},
  } as PluginRow;
}
const grant = (tier: "read" | "request" | "write", requests: string[] = []) => ({ tier, reads: [], requests, grantedBy: "user", at: 1 });
const via = (plugin = "note", codeHash = H1): Via => ({ plugin, codeHash });

// --- the scope table -------------------------------------------------------------------------------------------------
describe("M5-16: the scope table (nothing but the four moved)", () => {
  it("the four plugin commands need `reply`; the rest of the plugin family still needs `manage`", () => {
    for (const type of PLUGIN_COMMANDS) expect(COMMAND_SCOPES[type], type).toBe("reply");
    for (const type of ["plugins.enable", "plugins.storeInstall", "plugins.storeDismiss", "plugins.revert", "plugins.remove", "plugins.setting", "plugins.approvalAsk", "plugins.tileImages", "plugin.grant"] as const) {
      expect(COMMAND_SCOPES[type], type).toBe("manage");
    }
    // M6-06 F1: a secret goes only from the local desktop window, so `admin` (not part of M5-16).
    expect(COMMAND_SCOPES["plugins.secret"]).toBe("admin");
    expect(COMMAND_SCOPES["plugins.approve"]).toBe("approve");
  });

  it("every other command keeps the scope it had at the base (hash of the table without the four, taken at bb212ac7; plugins.secret is admin since M6-06 F1)", () => {
    // Commands added after the base are left out of the hash and checked on their own (N2: `slot.result`, a read).
    const added: Record<string, string> = {
      "slot.result": "read", "card.redo": "manage", "skills.view": "admin", "skills.setBot": "admin", "skills.common": "admin", "skills.apply": "admin",
      "externalMcp.view": "admin", "externalMcp.setBot": "admin", "subbot.discuss": "manage",
      "tabs.list": "read", "tabs.bind": "manage",
      // 2026-12-10: the narrow bot-switch reads and the inline chart read (reads, like chat.snapshot).
      "chat.open": "read", "chat.meta": "read", "chat.htmlRender": "read",
      // 2026-12-24: a chat card's data file, a read like chat.htmlRender.
      "chat.htmlData": "read",
      // 2026-12-24: the phone page's message search, a read.
      "chat.search": "read",
      // 2026-12-15: 「這張不好」 sends the user's redraw request into that chat, a `reply` like chat.send (decision pinned below).
      "chat.badChart": "reply",
      // 2026-12-15: design P's peer commands (R01), asked only on a peer link.
      "peer.worker.start": "peer", "peer.worker.send": "peer", "peer.worker.cancel": "peer", "peer.worker.status": "peer", "peer.worker.approve": "peer",
      "peer.content.read": "peer",
      // R04: the satellite registry, the local window only.
      "satellites.list": "admin", "satellites.add": "admin", "satellites.rename": "admin", "satellites.setFolders": "admin", "satellites.remove": "admin", "satellites.wake": "admin",
      // R19: Settings → Satellites (alias picker, setup run, retry on a stop state), the local window only.
      "satellites.aliases": "admin", "satellites.setup": "admin", "satellites.retry": "admin",
      // R18: a preview's bytes from a satellite folder.
      "satellites.content.read": "admin", "satellites.content.cancel": "admin",
      // 2026-12-22: Settings updates Claude Code on request, a machine command like doctor.run.
      "doctor.updateClaude": "machine",
      // 2026-12-23: a bot's Always allow entries, the local window only.
      "bot.alwaysAllowed": "admin", "bot.alwaysAllowed.remove": "admin",
      // 2026-12-24: ticket mode's pane (在跑): the user's page only (USER_ONLY_COMMAND_TYPES).
      "tickets.pane": "manage",
      // 2026-12-26: the right pane's "what is at work now" rows, a read like task.output.
      "waits.view": "read",
      // 2026-12-27: the sidebar's Update button, the user's window only (USER_ONLY_COMMAND_TYPES: no plugin is granted them).
      "devInstall.view": "machine", "devInstall.install": "machine",
      // 2026-12-28: the per-machine instructions, the local window only.
      "machinePrompts.get": "admin", "machinePrompts.set": "admin",
    };
    for (const [type, scope] of Object.entries(added)) expect(COMMAND_SCOPES[type as keyof typeof COMMAND_SCOPES], type).toBe(scope);
    const rest = Object.entries(COMMAND_SCOPES).filter(([type]) => !(PLUGIN_COMMANDS as readonly string[]).includes(type) && !Object.hasOwn(added, type)).map(([type, scope]) => `${type}:${scope}`).sort();
    // 2a93ac895 (sub-bots phase 2) removed `agent.group` (manage) with the sub-bot runtime; nothing else moved (the base's 103
    // without it hash to the value below).
    expect(Object.hasOwn(COMMAND_SCOPES, "agent.group")).toBe(false);
    expect(rest).toHaveLength(102);
    expect(createHash("sha256").update(rest.join("\n")).digest("hex")).toBe("e22dd860d8f501b8c8023a55aedabd817eb2c0ca16dec094209a809d381b88fc");
    // The `reply` list read as words, so a diff is readable: the old reply commands plus exactly the four.
    const reply = Object.entries(COMMAND_SCOPES).filter(([, scope]) => scope === "reply").map(([type]) => type).sort();
    expect(reply).toEqual([
      "agent.message", "chat.answer", "chat.badChart", "chat.choose", "chat.ignoreQuestion", "chat.react", "chat.send", "files.data", "files.remove", "handoff.stop",
      "plugins.call", "plugins.command", "plugins.linkCommand", "plugins.tabCommand", "rounds.stop", "turn.stop", "waiting.ignore",
    ]);
  });

  it("the commands added after the base reach a plugin exactly as their peers do: no frame sends them, an installed plugin's via passes as for chat.send / chat.snapshot, an uninstalled one is refused", () => {
    const badChart: Command = { type: "chat.badChart", botId: BOT, messageId: "m1", renderId: "0".repeat(64), text: "" };
    const reads: Command[] = [
      { type: "chat.open", botId: BOT },
      { type: "chat.meta", botId: BOT },
      { type: "chat.htmlRender", botId: BOT, messageId: "m1", renderId: "0".repeat(64) },
    ];
    const send: Command = { type: "chat.send", botId: BOT, text: "x" };
    const installed = row({ grants: { [H1]: grant("write") } });
    for (const cmd of [badChart, ...reads]) {
      // A plugin frame has no helper that sends one (the window's own chat frame does, without via).
      expect(PLUGIN_FRAME_COMMANDS.has(cmd.type), cmd.type).toBe(false);
      // Not one of the four plugin commands: the device scope alone decides without via.
      expect(pluginCommandNeedsGrant(cmd, "reply"), cmd.type).toBeNull();
      expect(grantAllows(installed, via(), cmd, "here", ["note"]), cmd.type).toEqual(grantAllows(installed, via(), send, "here", ["note"]));
      expect(grantAllows(installed, via(), cmd, "here", ["note"]), cmd.type).toEqual({ ok: true });
      expect(grantAllows(row(), via(), cmd, "here", ["note"]), cmd.type).toEqual({ ok: false, detail: "plugin note is not installed on here" });
      expect(grantAllows(null, via(), cmd, "here", []), cmd.type).toEqual({ ok: false, detail: "plugin note is not installed on here" });
    }
  });
});

describe("M5-16: pluginCommandNeedsGrant (pure)", () => {
  it("only a plugin command, and only from a scope other than the local window, needs the grant; fail closed on anything unknown", () => {
    for (const cmd of own("note")) {
      for (const scope of ["read", "reply", "approve", "manage", "admin"] as Scope[]) {
        expect(pluginCommandNeedsGrant(cmd, scope), `${cmd.type} ${scope}`).toEqual({ reason: "grant", detail: PLUGIN_COMMAND_NEEDS_GRANT });
      }
      expect(pluginCommandNeedsGrant(cmd, "local")).toBeNull();
      expect(pluginCommandNeedsGrant(cmd, undefined as never)).not.toBeNull();
      expect(pluginCommandNeedsGrant(cmd, "LOCAL" as never)).not.toBeNull();
    }
    expect(PLUGIN_COMMAND_NEEDS_GRANT).toBe("plugin commands from a device need the plugin's grant");
    // Not a plugin command of the four: untouched (their own scope rules apply).
    for (const type of ["chat.send", "plugins.enable", "plugins.remove", "plugins.approve", "plugin.grant"]) {
      expect(pluginCommandNeedsGrant(fakeCommand({ type }), "reply"), type).toBeNull();
    }
  });
});

// --- the owner in a real slot engine -----------------------------------------------------------------------------------
interface Server { store: ServerStore; runtime: IntentRuntime; engine: FakeTurnEngine; serverId: string; inc(): string }

async function startServer(): Promise<Server> {
  const dir = `${root}/d${++folders}`;
  const store = await openServerStore(dir);
  const serverId = store.meta("serverId")!;
  const engine = new FakeTurnEngine({ bots: [BOT] });
  const hub = new LogHub(store, { serverStreams: true });
  const live = new LiveChannel({ sink: effectCheckpointSink(store), checkpointIntervalMs: 5 });
  const runtime = new IntentRuntime({ store, engine, hub, live, log: () => {}, serverEvents: "all", mirrorBotUpdates: true });
  await runtime.start();
  await store.submit((tx) => {
    ensureBot(tx, BOT);
  });
  cleanups.push(async () => {
    await runtime.scope.submit(() => undefined);
    engine.close();
    runtime.close();
    live.close();
    hub.close();
    await store.close();
  });
  return { store, runtime, engine, serverId, inc: () => String(hub.reader().prepare("SELECT logId FROM streams WHERE stream = ?").get(`srv:${serverId}`)!.logId) };
}

const seed = (s: Server, name: string, body: PluginRow) => s.store.submit((tx) => { putRow(tx, ownTableStream(tx), `plugin:${name}`, body); });

let slotN = 0;
function body(s: Server, origin: string, cmd: Command, withVia?: Via): CmdBody {
  // A command about a bot goes to that bot's stream; the others (plugins.command, plugins.call) go to this server's.
  const target = "botId" in cmd ? `bot:${BOT}` : `srv:${s.serverId}`;
  return { slot: { origin, originEpoch: EPOCH, target, n: ++slotN } as Slot, floor: slotN, inc: s.inc(), cmd, ...(withVia ? { via: withVia } : {}) } as CmdBody;
}
/** The owner's outcome for a command sent from `origin` under the scope a remote session states for it. */
async function outcome(s: Server, origin: string, cmd: Command, scope: Scope, withVia?: Via) {
  const status = await s.runtime.receive(body(s, origin, cmd, withVia), { scope });
  if (status.status !== "result") throw new Error(`no result: ${status.status}`);
  return status.message.outcome;
}
const ran = (s: Server) => s.engine.runs.map((cmd) => cmd.type);
describe("local plugin commands", () => {
  it("the local window without via keeps working for all four (2.x buttons); a local command with via is still grant-checked", async () => {
    const s = await startServer();
    for (const cmd of own("note")) expect((await outcome(s, "desktop", cmd, "local")).kind, cmd.type).toBe("applied");
    expect(ran(s)).toEqual(["plugins.command", "plugins.linkCommand", "plugins.tabCommand", "plugins.call"]);
    s.engine.runs.length = 0;
    expect(await outcome(s, "desktop", pcall("note"), "local", via())).toMatchObject({ kind: "refused", reason: "grant" });
    expect(ran(s)).toEqual([]);
  });

});

describe("M5-12b: frame commands from the real FeLink at the owner", () => {
  const HC = "sha256:" + "cd".repeat(32);
  const frameCmds = (name: string): Command[] => [
    { type: "plugins.call", name, method: "start", params: {}, from: "frame" },
    { type: "plugins.command", id: `${name}.go`, from: "frame", name },
    { type: "plugins.tileImages", name, botId: BOT, data: "{}" },
    { type: "plugins.noteSnapshot", name, botId: BOT, rect: { x: 0, y: 0, width: 10, height: 10 } },
    { type: "plugins.approvalAsk", name, botId: BOT, command: "ls", folder: "/tmp" },
  ].map(fakeCommand);
  let epoch = 0;
  async function copiesFromFrame(name: string): Promise<Array<{ cmd: Command; via: Via }>> {
    const server = new FakeServer();
    const clock = new FakeClock();
    const fe = await FeLink.open({ storage: new MemoryFeStorage(), dial: server.dial, deviceId: "desktop", feVersion: "3.0.0", clock, newEpoch: () => (++epoch).toString(16).padStart(32, "0"), local: true });
    const adapter = new RendererAdapter({ link: fe, clock, emit: () => undefined });
    fe.start();
    adapter.start();
    cleanups.push(async () => { adapter.stop(); await fe.stop(); });
    await flush();
    server.sendWire({ t: "rows", stream: SRV_STREAM, logId: "incown01", after: 0, to: 1, rows: [{ key: `plugin:${name}`, rev: 1, body: row({ codeHash: HC }) }], more: false });
    await flush();
    for (const cmd of frameCmds(name)) await adapter.request(cmd, { plugin: name });
    await flush();
    return server.copies.map((copy) => ({ cmd: copy.cmd as Command, via: copy.via as Via }));
  }

  it("a built-in (write grant, no requests): all five apply from the local window, and a resend gives the same outcome", async () => {
    const copies = await copiesFromFrame("note");
    expect(copies.map((c) => [c.cmd.type, c.via])).toEqual(frameCmds("note").map((cmd) => [cmd.type, { plugin: "note", codeHash: HC }]));
    const s = await startServer();
    await seed(s, "note", { ...row({ codeHash: HC, grants: { [HC]: { ...grant("write"), grantedBy: "builtin" } } }), author: "builtin" });
    for (const { cmd, via: v } of copies) {
      const sent = body(s, "desktop", cmd, v);
      const first = await s.runtime.receive(sent, { scope: "local" });
      const again = await s.runtime.receive(sent, { scope: "local" });
      expect(first.status === "result" && first.message.outcome.kind, cmd.type).toBe("applied");
      expect(again.status === "result" && again.message, cmd.type).toEqual(first.status === "result" && first.message);
    }
  });

  it("a read-tier record installs the plugin: all five of its own apply; a helper via naming another plugin is refused grant", async () => {
    const copies = await copiesFromFrame("reader");
    const s = await startServer();
    await seed(s, "reader", row({ codeHash: HC, tier: "read", grants: { [HC]: grant("read") } }));
    await seed(s, "note", row({ codeHash: HC, grants: { [HC]: grant("write") } }));
    const kinds: string[] = [];
    for (const { cmd, via: v } of copies) kinds.push((await outcome(s, "desktop", cmd, "local", v)).kind);
    expect(kinds).toEqual(["applied", "applied", "applied", "applied", "applied"]);
    for (const cmd of frameCmds("note").slice(2)) expect(await outcome(s, "desktop", cmd, "local", via("reader", HC)), cmd.type).toMatchObject({ kind: "refused", reason: "grant" });
  });
});
