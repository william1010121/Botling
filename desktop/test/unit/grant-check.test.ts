// Botling 3 M5-15: the grant check at the owner (D53, D54, C7, C12, plan change §4.1 checks 1 and 2).
// `grantAllows` is pure; the engine tests run a real IntentRuntime on a temp folder (no window, no focus, loopback-free).
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { Command } from "../../src/contract";
import { GRANT_REFUSAL_DETAIL, type CmdBody, type Scope, type Slot, type StreamId, type Via } from "../../src/protocol";
import type { PluginRow } from "../../src/protocol/table-rows";
import { effectCheckpointSink } from "../../src/server/effects";
import { ensureBot } from "../../src/server/effects/log-ops";
import { IntentRuntime } from "../../src/server/intents";
import { LiveChannel } from "../../src/server/live";
import { LogHub } from "../../src/server/log";
import { ownTableStream, putRow } from "../../src/server/replica/tables";
import { serverName } from "../../src/server/botlingd-config";
import { grantAllows, grantTierOf, pluginApproved } from "../../src/server/slots/grant-check";
import { openServerStore, type Db, type ServerStore } from "../../src/server/store";
import { FakeTurnEngine } from "../fixtures/fake-turn-engine";
import { testRoot } from "../botlingd-harness";
import { fakeCommand } from "../helpers/typed-fakes";

const root = testRoot("grant-check");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanups.splice(0).reverse()) await step(); });

const BOT = "6A0B0000-0000-4000-8000-000000000002";
const EPOCH = "0123456789abcdef0123456789abcdef";
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
// R15: the owner names itself by its host name (or the name the user gave), never "This Mac".
const NAME = serverName();
let folders = 0;

const send = (text = "hi"): Command => ({ type: "chat.send", botId: BOT, text } as Command);
const react = (): Command => ({ type: "chat.react", botId: BOT, messageId: "m1", emoji: "👍", present: true } as Command);
const approve = (): Command => ({ type: "link.authorize", botId: BOT, url: "https://x.test/" } as Command);

function row(over: { codeHash?: string; tier?: "read" | "request" | "write"; requests?: string[]; grants?: Record<string, unknown> } = {}): PluginRow {
  return {
    codeHash: over.codeHash ?? H1,
    manifest: { tier: over.tier ?? "write", reads: [], requests: over.requests ?? ["chat.send", "chat.react"], owns: [], provides: [], requires: [], uses: [], clients: [], needsShell: [] },
    author: "user",
    grants: over.grants ?? {},
  } as PluginRow;
}
const grant = (tier: "read" | "request" | "write", requests: string[] = []) => ({ tier, reads: [], requests, grantedBy: "user", at: 1 });
const via = (plugin = "my.plugin", codeHash = H1): Via => ({ plugin, codeHash });

const call = (name: string) => fakeCommand({ type: "plugins.call", name, method: "m", params: {}, from: "web" });
const byId = (type: string, id: string) => fakeCommand({ type, id, botId: BOT, messageId: "m", tabId: "t", url: "https://x.test/" });
const PLUGIN_GRANT = { type: "plugin.grant", plugin: "my.plugin", codeHash: H1, tier: "write", reads: [], requests: [] } as Command;

it("review R04: no plugin sends a satellites command, installed, built-in or with the type in its manifest and record", () => {
  const commands = [
    { type: "satellites.add", alias: "buildbox" },
    { type: "satellites.setFolders", satelliteId: "s1", folders: [{ label: "home", path: "/home/u" }] },
    { type: "satellites.rename", satelliteId: "s1", name: "box" },
    { type: "satellites.remove", satelliteId: "s1" },
    { type: "satellites.list" },
    { type: "satellites.wake" }, // R05: the window's wake hint is the window's alone too
    // R19: Settings → Satellites' own commands are plugin-locked the same way.
    { type: "satellites.setup", satelliteId: "s1" },
    { type: "satellites.retry", satelliteId: "s1" },
    { type: "satellites.aliases" },
  ] as Command[];
  const types = commands.map((command) => command.type);
  const declared = row({ requests: types, grants: { [H1]: grant("write", types) } });
  for (const command of commands) {
    expect(grantAllows(declared, via(), command, NAME).ok, command.type).toBe(false);
    expect(grantAllows({ ...row(), author: "builtin" }, via(), command, NAME).ok, command.type).toBe(false);
  }
  // The same installed plugin still sends an ordinary admin act (the trust model is otherwise unchanged).
  expect(grantAllows(declared, via(), fakeCommand({ type: "externalMcp.view" }), NAME).ok).toBe(true);
});

it("no plugin updates Claude Code, installed, built-in or with the command in its manifest and record", () => {
  const command = { type: "doctor.update", tool: "claude" } as Command;
  const declared = row({ requests: [command.type], grants: { [H1]: grant("write", [command.type]) } });
  expect(grantAllows(declared, via(), command, NAME).ok).toBe(false);
  expect(grantAllows({ ...declared, author: "builtin" }, via(), command, NAME).ok).toBe(false);
});

describe("2026-11-16 trust model: grantAllows (pure)", () => {
  it("an uninstalled plugin is refused: no row, or a row with no approval record (a bot or a copied folder put it there)", () => {
    expect(grantAllows(null, via(), send(), NAME)).toEqual({ ok: false, detail: `plugin my.plugin is not installed on ${NAME}` });
    expect(grantAllows(row(), via(), send(), NAME)).toEqual({ ok: false, detail: `plugin my.plugin is not installed on ${NAME}` });
    expect(grantAllows({ ...row(), author: "bot" }, via(), send(), NAME).ok).toBe(false);
    expect(pluginApproved(row())).toBe(false);
    expect(pluginApproved(null)).toBe(false);
    // An edited library copy of a built-in keeps the old built-in record at the old hash: that does not install the copy.
    const copy = { ...row({ codeHash: H2, grants: { [H1]: { tier: "write", reads: [], requests: [], grantedBy: "builtin", at: 1 } } }), author: "user" as const };
    expect(pluginApproved(copy)).toBe(false);
    expect(grantAllows(copy, via("my.plugin", H2), send(), NAME).ok).toBe(false);
    expect(pluginApproved({ ...copy, author: "builtin" })).toBe(true);
  });

  it("context-budget: an installed 2.x plugin (author user, tier write, an approval record only at an older hash) is allowed at its current hash", () => {
    // Before: the grant was read at via.codeHash only, so a row with grants {} or a grant at another hash refused every command.
    const installed = row({ codeHash: H2, grants: { [H1]: grant("write") } });
    expect(grantAllows(installed, via("my.plugin", H2), call("my.plugin"), NAME)).toEqual({ ok: true });
    expect(grantAllows(installed, via("my.plugin", H2), send(), NAME)).toEqual({ ok: true });
  });

  it("a new code hash of an installed plugin is allowed with no new grant, whatever hash the command was written under", () => {
    const r = row({ codeHash: H2, tier: "write", grants: { [H1]: grant("request", ["chat.send"]) } });
    for (const h of [H1, H2, "c".repeat(64), "constructor", "__proto__"]) {
      expect(grantAllows(r, via("my.plugin", h), send(), NAME), h).toEqual({ ok: true });
      expect(grantAllows(r, via("my.plugin", h), react(), NAME), h).toEqual({ ok: true });
    }
  });

  it("the tier of the record decides nothing: read, request and write all allow the same", () => {
    for (const tier of ["read", "request", "write"] as const) {
      const r = row({ grants: { [H1]: grant(tier) } });
      expect(grantAllows(r, via(), send(), NAME), tier).toEqual({ ok: true });
      expect(grantAllows(r, via(), react(), NAME), tier).toEqual({ ok: true });
      expect(grantAllows(r, via(), call("my.plugin"), NAME), tier).toEqual({ ok: true });
    }
  });

  it("a built-in is installed without a record", () => {
    expect(grantAllows({ ...row(), author: "builtin" }, via(), send(), NAME)).toEqual({ ok: true });
  });

  it("plugin.grant is never allowed, even for an installed plugin or when a (hand-edited) record lists it", () => {
    expect(grantAllows(row({ grants: { [H1]: grant("write", ["plugin.grant"]) } }), via(), PLUGIN_GRANT, NAME)).toEqual({ ok: false, detail: "plugin.grant cannot be sent by a plugin" });
    expect(grantAllows({ ...row(), author: "builtin" }, via(), PLUGIN_GRANT, NAME).ok).toBe(false);
    expect(grantAllows(null, via(), PLUGIN_GRANT, NAME).ok).toBe(false);
  });

  it("a plugin's own commands name that plugin; another plugin's (or a longer-named plugin's) needs the manifest to declare the type", () => {
    const r = row({ grants: { [H1]: grant("write") } });
    expect(grantAllows(r, via(), call("my.plugin"), NAME)).toEqual({ ok: true });
    expect(grantAllows(r, via(), call("other"), NAME).ok).toBe(false);
    for (const type of ["plugins.command", "plugins.linkCommand", "plugins.tabCommand"]) {
      expect(grantAllows(r, via(), byId(type, "my.plugin.go"), NAME), type).toEqual({ ok: true });
      expect(grantAllows(r, via(), byId(type, "other.go"), NAME).ok, type).toBe(false);
      // The prefix is the whole name plus a dot: "my.plugin2.go" is another plugin.
      expect(grantAllows(r, via(), byId(type, "my.plugin2.go"), NAME).ok, type).toBe(false);
    }
    const declared = row({ requests: ["plugins.call"], grants: { [H1]: grant("write") } });
    expect(grantAllows(declared, via(), call("other"), NAME)).toEqual({ ok: true });
  });

  it("the nested-name guard: plugin 'my' never runs a command of installed plugin 'my.plugin'", () => {
    const my = row({ grants: { [H1]: grant("write") } });
    const command = (id: string) => fakeCommand({ type: "plugins.command", id });
    expect(grantAllows(my, via("my", H1), command("my.plugin.go"), NAME, ["my", "my.plugin"]).ok).toBe(false);
    expect(grantAllows(my, via("my", H1), command("my.go"), NAME, ["my", "my.plugin"])).toEqual({ ok: true });
    expect(grantAllows(my, via("my", H1), command("my.plugin.go"), NAME, ["my"])).toEqual({ ok: true });
  });

  it("what installs, removes or approves for the user passes only when the manifest declares it (no silent install of another plugin)", () => {
    const r = row({ grants: { [H1]: grant("write") } });
    for (const type of ["plugins.storeInstall", "plugins.remove", "plugins.enable", "plugins.secret"]) {
      expect(grantAllows(r, via(), fakeCommand({ type, name: "other" }), NAME).ok, type).toBe(false);
    }
    expect(grantAllows(r, via(), approve(), NAME).ok).toBe(false);
    expect(grantAllows(r, via(), fakeCommand({ type: "plugins.approve", name: "my.plugin", botId: BOT, command: "ls", folder: "/tmp" }), NAME).ok).toBe(false);
    const declared = row({ requests: ["plugins.storeInstall", "link.authorize"], grants: { [H1]: grant("write") } });
    expect(grantAllows(declared, via(), fakeCommand({ type: "plugins.storeInstall", name: "other" }), NAME)).toEqual({ ok: true });
    expect(grantAllows(declared, via(), approve(), NAME)).toEqual({ ok: true });
  });

  it("revert of review F3 (user: 全部放行): an installed plugin sends admin acts undeclared; only plugins.* and the three user approvals need the manifest", () => {
    const r = row({ grants: { [H1]: grant("write") } });
    for (const type of ["skills.view", "skills.apply", "externalMcp.setBot", "bot.restart"]) {
      expect(grantAllows(r, via(), fakeCommand({ type, botId: BOT }), NAME), type).toEqual({ ok: true });
    }
    for (const type of ["component.approve", "plugins.approve", "link.authorize", "plugins.storeInstall"]) {
      expect(grantAllows(r, via(), fakeCommand({ type }), NAME).ok, type).toBe(false);
      expect(grantAllows(row({ requests: [type], grants: { [H1]: grant("write") } }), via(), fakeCommand({ type }), NAME), type).toEqual({ ok: true });
    }
  });

  it("M5-12b F2: helper commands are allowed only when cmd.name === via.plugin", () => {
    const tile = (name = "my.plugin") => fakeCommand({ type: "plugins.tileImages", name, botId: BOT, data: "{}" });
    const snap = (name = "my.plugin") => fakeCommand({ type: "plugins.noteSnapshot", name, botId: BOT, rect: { x: 0, y: 0, width: 10, height: 10 } });
    const ask = (name = "my.plugin") => fakeCommand({ type: "plugins.approvalAsk", name, botId: BOT, command: "ls", folder: "/tmp" });
    for (const cmd of [tile(), snap(), ask()]) {
      expect(grantAllows(null, via(), cmd, NAME).ok, cmd.type).toBe(false);
      expect(grantAllows(row(), via(), cmd, NAME).ok, cmd.type).toBe(false);
    }
    const r = row({ grants: { [H1]: grant("read") } });
    for (const make of [tile, snap, ask]) {
      expect(grantAllows(r, via(), make("my.plugin"), NAME)).toEqual({ ok: true });
      expect(grantAllows(r, via(), make("other"), NAME).ok).toBe(false);
    }
  });
});

describe("2026-11-16 trust model: pluginApproved / grantTierOf", () => {
  it("any user / import / builtin record at any hash installs; nothing else does", () => {
    expect(pluginApproved(row({ grants: { [H2]: grant("read") } }))).toBe(true);
    expect(pluginApproved(row({ grants: { [H1]: { ...grant("write"), grantedBy: "import" } } }))).toBe(true);
    expect(pluginApproved(row({ grants: {} }))).toBe(false);
  });

  it("the shown tier is the record at the current hash, 'write' for an installed plugin with an older record, 'none' otherwise", () => {
    expect(grantTierOf(row({ grants: { [H1]: grant("request") } }))).toBe("request");
    expect(grantTierOf(row({ codeHash: H2, grants: { [H1]: grant("request") } }))).toBe("write");
    expect(grantTierOf(row({ grants: {} }))).toBe("none");
    expect(grantTierOf(row({ codeHash: "constructor", grants: { [H1]: grant("write") } }))).toBe("write");
  });

  it("fix round (review F5): an unmodified library copy of a built-in (author user, only the built-in's record at its hash) shows 'none', so its card is offered", () => {
    const copy = row({ grants: { [H1]: { ...grant("write"), grantedBy: "builtin" } } });
    expect(pluginApproved(copy)).toBe(false);
    expect(grantTierOf(copy)).toBe("none");
    // the built-in row itself is installed and shows its record's tier
    expect(grantTierOf({ ...copy, author: "builtin" } as PluginRow)).toBe("write");
  });
});

interface Server { store: ServerStore; runtime: IntentRuntime; serverId: string; stream: StreamId; inc(): string }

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
  return {
    store, runtime, serverId, stream: `srv:${serverId}` as StreamId,
    inc: () => String(hub.reader().prepare("SELECT logId FROM streams WHERE stream = ?").get(`srv:${serverId}`)!.logId),
  };
}

async function seed(s: Server, name: string, body: PluginRow): Promise<void> {
  await s.store.submit((tx) => { putRow(tx, ownTableStream(tx), `plugin:${name}`, body); });
}

let slotN = 0;
function body(s: Server, origin: string, cmd: Command, withVia?: Via): CmdBody {
  return {
    slot: { origin, originEpoch: EPOCH, target: BOT_TARGET(s), n: ++slotN } as Slot,
    floor: slotN, inc: s.inc(), cmd, ...(withVia ? { via: withVia } : {}),
  } as CmdBody;
}
const BOT_TARGET = (_s: Server): StreamId => `bot:${BOT}` as StreamId;

async function outcome(s: Server, origin: string, cmd: Command, scope: Scope, withVia?: Via) {
  const status = await s.runtime.receive(body(s, origin, cmd, withVia), { scope });
  if (status.status !== "result") throw new Error(`no result: ${status.status}`);
  return status.message.outcome;
}

describe("M5-15: the owner's grant check in the slot engine", () => {
  it("3. not installed: a row with no approval record, or no row, is refused 'is not installed' (the old 'differs' wording is gone)", async () => {
    const s = await startServer();
    await seed(s, "my.plugin", row({ tier: "request" }));
    expect(await outcome(s, "desktop", send(), "local", via("my.plugin", H1))).toEqual({ kind: "refused", reason: "grant", detail: `plugin my.plugin is not installed on ${NAME}` });
    expect(await outcome(s, "desktop", send("2"), "local", via("my.plugin", H2))).toEqual({ kind: "refused", reason: "grant", detail: `plugin my.plugin is not installed on ${NAME}` });
    expect(await outcome(s, "desktop", send("3"), "local", via("ghost", H1))).toEqual({ kind: "refused", reason: "grant", detail: `plugin ghost is not installed on ${NAME}` });
    expect(GRANT_REFUSAL_DETAIL).toBe("plugin grants arrive in M5"); // still exported for older tests, no longer used by the engine
  });

  it("3b. context-budget: an installed 2.x plugin whose record is not at its current hash (or an empty `grants` before the migration) was refused; with the record it applies", async () => {
    const s = await startServer();
    // The refusal the user saw in Settings › Context 開銷: a row at hash H2 whose only approval record is at H1.
    await seed(s, "context-budget", row({ codeHash: H2, tier: "write", requests: [], grants: { [H1]: grant("write") } }));
    const call = fakeCommand({ type: "plugins.call", name: "context-budget", method: "read", params: {}, from: "web" });
    expect(await s.store.submit((tx) => s.runtime.slots.denies(tx, { slot: { origin: "desktop", originEpoch: EPOCH, target: `bot:${BOT}`, n: ++slotN } as Slot, cmd: call, scope: "local", via: via("context-budget", H2) }))).toBeNull();
    expect(await s.store.submit((tx) => s.runtime.slots.denies(tx, { slot: { origin: "desktop", originEpoch: EPOCH, target: `bot:${BOT}`, n: ++slotN } as Slot, cmd: call, scope: "local", via: via("context-budget", H1) }))).toBeNull();
  });

  it("4. approved at h1, plugin swapped to h2: a command written with via h1 or via h2 both apply (no new question for an update)", async () => {
    const s = await startServer();
    await seed(s, "my.plugin", row({ codeHash: H2, tier: "request", requests: ["chat.send"], grants: { [H1]: grant("request", ["chat.send"]) } }));
    expect((await outcome(s, "desktop", send(), "local", via("my.plugin", H1))).kind).toBe("applied");
    expect((await outcome(s, "desktop", send("2"), "local", via("my.plugin", H2))).kind).toBe("applied");
  });

  it("6. a command without via is unaffected, with or without a plugin row", async () => {
    const s = await startServer();
    expect((await outcome(s, "desktop", send(), "local")).kind).toBe("applied");
    await seed(s, "my.plugin", row({ tier: "read" }));
    expect((await outcome(s, "desktop", send("2"), "local")).kind).toBe("applied");
  });

  it("review: a prototype-key hash is not a hash to look up (installed by name: applies, no throw); a malformed row is not installed", async () => {
    const s = await startServer();
    await seed(s, "my.plugin", row({ tier: "request", requests: ["chat.send"], grants: { [H1]: grant("request", ["chat.send"]) } }));
    const n = ++slotN;
    const first = { slot: { origin: "desktop", originEpoch: EPOCH, target: `bot:${BOT}`, n }, floor: n, inc: s.inc(), cmd: send("p"), via: via("my.plugin", "constructor") } as CmdBody;
    expect(await s.runtime.receive(first, { scope: "local" })).toMatchObject({ status: "result", message: { outcome: { kind: "applied" } } });
    const next = { slot: { origin: "desktop", originEpoch: EPOCH, target: `bot:${BOT}`, n: n + 1 }, floor: n, inc: s.inc(), cmd: send("q") } as CmdBody;
    expect(await s.runtime.receive(next, { scope: "local" })).toMatchObject({ status: "result", message: { outcome: { kind: "applied" } } });
    slotN = n + 1;
    await s.store.submit((tx) => {
      const body = JSON.parse(String(tx.prepare("SELECT body FROM rows WHERE stream = ? AND key = 'plugin:my.plugin'").get(s.stream)!.body));
      body.grants[H1].tier = "admin";
      tx.prepare("UPDATE rows SET body = ? WHERE stream = ? AND key = 'plugin:my.plugin'").run(JSON.stringify(body), s.stream);
    });
    expect(await outcome(s, "desktop", send("r"), "local", via())).toEqual({ kind: "refused", reason: "grant", detail: `plugin my.plugin is not installed on ${NAME}` });
  });

  it("review: write plugin 'my' cannot run a command of installed plugin 'my.plugin'", async () => {
    const s = await startServer();
    await seed(s, "my", row({ tier: "write", grants: { [H1]: grant("write") } }));
    await seed(s, "my.plugin", row({ codeHash: H2, tier: "write", grants: {} }));
    const cmd = { type: "plugins.command", id: "my.plugin.go" } as Command;
    const status = await s.runtime.receive({ slot: { origin: "desktop", originEpoch: EPOCH, target: `bot:${BOT}`, n: ++slotN }, floor: slotN, inc: s.inc(), cmd, via: via("my", H1) } as CmdBody, { scope: "local" });
    expect(status).toMatchObject({ status: "result", message: { outcome: { kind: "refused", reason: "grant", detail: `plugin my may not do this on ${NAME}` } } });
  });

  it("review: when the installed-plugins query throws, the nested-name guard fails closed: refused grant, not allowed", async () => {
    const s = await startServer();
    await seed(s, "my", row({ tier: "write", grants: { [H1]: grant("write") } }));
    await seed(s, "my.plugin", row({ codeHash: H2, tier: "write", grants: {} }));
    const cmd = { type: "plugins.command", id: "my.plugin.go" } as Command;
    const input = { slot: { origin: "desktop", originEpoch: EPOCH, target: `bot:${BOT}`, n: ++slotN } as Slot, cmd, scope: "local" as Scope, via: via("my", H1) };
    // A command of plugin "my" that names its own commands is allowed when the list can be read ...
    const own = { ...input, cmd: { type: "plugins.command", id: "my.go" } as Command };
    expect(await s.store.submit((tx) => s.runtime.slots.denies(tx, own))).toBeNull();
    // ... and refused for every command when the query fails (the proxy makes only that query throw).
    const failing = (tx: Db): Db => new Proxy(tx, {
      get(target, key) {
        if (key !== "prepare") return Reflect.get(target, key, target);
        return (sql: string) => {
          if (sql.includes("substr(key, 1, 7)")) throw new Error("forced: installed-plugins query failed");
          return target.prepare(sql);
        };
      },
    });
    for (const c of [own.cmd, cmd]) {
      expect(await s.store.submit((tx) => s.runtime.slots.denies(failing(tx), { ...input, cmd: c })), JSON.stringify(c))
        .toEqual({ reason: "grant", detail: `plugin my may not do this on ${NAME}` });
    }
  });

  it("7. plugin.grant with via stays refused (M5-14a F3), also when the row's grant lists it", async () => {
    const s = await startServer();
    await seed(s, "my.plugin", row({ tier: "write", grants: { [H1]: grant("write", ["plugin.grant"]) } }));
    const cmd = { type: "plugin.grant", plugin: "my.plugin", codeHash: H1, tier: "write", reads: [], requests: [] } as Command;
    const status = await s.runtime.receive({ slot: { origin: "desktop", originEpoch: EPOCH, target: s.stream, n: ++slotN }, floor: slotN, inc: s.inc(), cmd, via: via() } as CmdBody, { scope: "local" });
    expect(status).toMatchObject({ status: "result", message: { outcome: { kind: "refused", reason: "grant", detail: "plugin.grant cannot be sent by a plugin" } } });
  });

  it("8. M5-12b F2: helper commands with via in the slot engine (own name only; an approval the manifest did not declare stays refused)", async () => {
    const s = await startServer();
    await seed(s, "builtin-note", row({ tier: "write", grants: { [H1]: grant("write") } }));
    await seed(s, "reader", row({ tier: "read", grants: { [H1]: grant("read") } }));

    const tile = (name: string) => fakeCommand({ type: "plugins.tileImages", name, botId: BOT, data: "{}" });
    const snap = (name: string) => fakeCommand({ type: "plugins.noteSnapshot", name, botId: BOT, rect: { x: 0, y: 0, width: 10, height: 10 } });
    const ask = (name: string) => fakeCommand({ type: "plugins.approvalAsk", name, botId: BOT, command: "ls", folder: "/tmp" });
    const approvePlugin = (name: string) => fakeCommand({ type: "plugins.approve", name, botId: BOT, command: "ls", folder: "/tmp" });
    const deniedByEngine = (cmd: Command, plugin: string) =>
      s.store.submit((tx) => s.runtime.slots.denies(tx, { slot: { origin: "desktop", originEpoch: EPOCH, target: `bot:${BOT}`, n: ++slotN } as Slot, cmd, scope: "local", via: via(plugin, H1) }));

    // An installed plugin (any tier record): own tileImages / noteSnapshot / approvalAsk pass; another plugin's name, plugins.approve (a user approval it did not declare) stay refused; chat.react passes.
    expect(await deniedByEngine(tile("builtin-note"), "builtin-note")).toBeNull();
    expect(await deniedByEngine(snap("builtin-note"), "builtin-note")).toBeNull();
    expect(await deniedByEngine(ask("builtin-note"), "builtin-note")).toBeNull();
    expect(await deniedByEngine(tile("other"), "builtin-note")).toEqual({ reason: "grant", detail: `plugin builtin-note may not do this on ${NAME}` });
    expect(await deniedByEngine(snap("other"), "builtin-note")).toEqual({ reason: "grant", detail: `plugin builtin-note may not do this on ${NAME}` });
    expect(await deniedByEngine(ask("other"), "builtin-note")).toEqual({ reason: "grant", detail: `plugin builtin-note may not do this on ${NAME}` });
    expect(await deniedByEngine(approvePlugin("builtin-note"), "builtin-note")).toEqual({ reason: "grant", detail: `plugin builtin-note may not do this on ${NAME}` });
    expect(await deniedByEngine(react(), "builtin-note")).toBeNull();

    // A plugin whose record is the old read tier is installed all the same: the tier decides nothing now.
    expect(await deniedByEngine(tile("reader"), "reader")).toBeNull();
    expect(await deniedByEngine(snap("reader"), "reader")).toBeNull();
    expect(await deniedByEngine(ask("reader"), "reader")).toBeNull();
    expect(await deniedByEngine(fakeCommand({ type: "plugins.call", name: "reader", method: "m", params: {}, from: "frame" }), "reader")).toBeNull();
    expect(await deniedByEngine(send(), "reader")).toBeNull();
  });
});
