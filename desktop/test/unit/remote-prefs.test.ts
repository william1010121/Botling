// Remote v1, one bot's settings (src/remote/prefs.ts, docs/remote-v1.md "One bot's settings") over a scripted botlingd:
// only a device paired and with the bot in scope reads or changes them, checked again right before the write; values
// only from what the engine offers for the bot; strict shapes; another value on the computer is `changed`; a pin or
// Idle change keeps every other id; the Mac's rules for the Main bot, Maintainer, sub bots and idle bots. And the
// daemon link: a change botlingd does not answer is given up, and one left by a stopped agent is never sent.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotSettingsView } from "../../src/contract";
import type { ModelDiscovery } from "../../src/contract/model-discovery";
import { MemoryFeStorage, type Dial, type SocketHandlers } from "../../src/fe-link";
import { DaemonLink } from "../../src/remote/daemon-port";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { MODEL_FAILED_MS, MODEL_FRESH_MS, type PrefsCommand } from "../../src/remote/prefs";
import { MAX_D_BYTES, type RemoteBotSettings } from "../../src/remote/wire";
import { HostConnection } from "../../web-remote/src/client";
import { FakeDaemon, fakeBot, gate } from "../remote-fakes";
import { until } from "../helpers";

const models = (...ids: string[]): ModelDiscovery => ({
  status: "ready", source: "test", message: "",
  models: ids.map((id, i) => ({ id, name: id.toUpperCase(), description: "secret words", isDefault: i === 0, efforts: id.endsWith("lite") ? ["low"] : null })),
}) as ModelDiscovery;

const view = (over: Partial<BotSettingsView> = {}): BotSettingsView => ({
  botId: "B1", engines: ["claude"], primaryEffective: "claude", model: "opus", effort: null, subagentModel: null, codexModel: null, ...over,
});

class PrefsDaemon extends FakeDaemon {
  view_ = view();
  models_: Record<string, ModelDiscovery> = { claude: models("opus", "sonnet", "lite"), codex: models("gpt-a", "gpt-b"), agy: models("gem") };
  writes: PrefsCommand[] = [];
  writeGate: Promise<void> | null = null;
  async botSettings(botId: string): Promise<BotSettingsView> { return { ...this.view_, botId }; }
  async engineModels(_botId: string, engine: string): Promise<ModelDiscovery> { return this.models_[engine]!; }
  async write(command: PrefsCommand, allowed: () => boolean) {
    await this.writeGate;
    if (!allowed()) return { state: "failed" as const, error: { code: "revoked" as const, message: "" } };
    this.writes.push(command);
    if (command.type === "settings.set") {
      const { key, value } = command.change as { key: "pinnedBots" | "idleBots"; value: string[] };
      this.look_ = { ...this.look_, [key === "pinnedBots" ? "pinned" : "idle"]: value };
    } else if (command.type === "bot.configure") {
      const { type: _type, botId: _bot, efforts, ...fields } = command;
      this.view_ = { ...this.view_, ...fields, ...(efforts ? { efforts: { claude: null, codex: null, agy: null, ...this.view_.efforts, ...efforts } } : {}) } as BotSettingsView;
    }
    return { state: "done" as const };
  }
}

function setup(scope: DeviceScope = { bots: "*", project: null }, hooks: { beforeDispatch?: () => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "remote-prefs-"));
  let now = Date.now();
  const devices = new DeviceStore(dir, () => now);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new PrefsDaemon();
  daemon.bots_ = [
    fakeBot("B1", "alpha"), fakeBot("B2", "beta"), fakeBot("MAIN", "main", { role: "main" }),
    fakeBot("MT", "maintainer", { maintainer: true }), fakeBot("SUB", "sub", { parent: "B1" }),
  ];
  daemon.look_ = { pinned: ["B2", "GONE"], idle: ["OTHER"], colors: {} };
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon, now: () => now, ...hooks });
  const call = (op: string, args: unknown) => gateway.call(device.id, op, args);
  return { dir, devices, device, daemon, gateway, call, later: (ms: number) => { now += ms; } };
}

const code = (answer: CallResult) => answer.ok ? "ok" : answer.error.code;
const settings = (answer: CallResult) => { expect(answer).toMatchObject({ ok: true }); return (answer as { result: RemoteBotSettings }).result; };
const set = (field: string, value: unknown, was: unknown, over: Record<string, unknown> = {}) => ({ botId: "B1", engine: "claude", field, value, was, ...over });

describe("remote v1 bot settings: gateway", () => {
  it("gives a fixed narrow copy, the primary engine first, and nothing else of the bot", async () => {
    const { call, daemon } = setup();
    daemon.view_ = view({ engines: ["claude", "codex"], primaryEffective: "codex", codexModel: "gpt-a", codexWorkers: { model: null, effort: "high", fast: true } });
    const out = settings(await call("bot.settings", { botId: "B1" }));
    expect(out.engines.map((engine) => engine.engine)).toEqual(["codex", "claude"]);
    expect(out.engines[0]).toMatchObject({ model: "gpt-a", workerModel: null, workerEffort: { value: "high" }, models: [{ id: "gpt-a", name: "GPT-A" }, { id: "gpt-b", name: "GPT-B" }] });
    expect(out.list).toEqual({ pinned: false, idle: false });
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/folder|\/work\/|secret words|source|fast|workerRoute/);
    expect(Buffer.byteLength(text)).toBeLessThan(MAX_D_BYTES);
  });

  it("offers no pin or Idle for the Main bot, Maintainer or a sub bot, and refuses one asked for anyway", async () => {
    const { call, daemon } = setup();
    for (const botId of ["MAIN", "MT", "SUB"]) {
      expect(settings(await call("bot.settings", { botId })).list, botId).toBeUndefined();
      expect(code(await call("bot.pin", { botId, value: true, was: false })), botId).toBe("forbidden");
      expect(code(await call("bot.idle", { botId, value: true, was: false })), botId).toBe("forbidden");
    }
    expect(daemon.writes).toEqual([]);
  });

  it("adds and takes out this bot's id only, keeping every other, also ids outside the device's scope", async () => {
    const { call, daemon } = setup({ bots: ["B1"], project: null });
    expect(code(await call("bot.pin", { botId: "B1", value: true, was: false }))).toBe("ok");
    expect(daemon.look_.pinned).toEqual(["B2", "GONE", "B1"]);
    expect(code(await call("bot.idle", { botId: "B1", value: true, was: false }))).toBe("ok");
    expect(daemon.look_.idle).toEqual(["OTHER", "B1"]);
    // The Mac's idle row has no pin: neither on nor off while there.
    expect(code(await call("bot.pin", { botId: "B1", value: false, was: true }))).toBe("forbidden");
    expect(code(await call("bot.idle", { botId: "B1", value: false, was: true }))).toBe("ok");
    expect(code(await call("bot.pin", { botId: "B1", value: false, was: true }))).toBe("ok");
    expect(code(await call("bot.idle", { botId: "B1", value: true, was: false }))).toBe("ok");
    expect(code(await call("bot.pin", { botId: "B1", value: true, was: false }))).toBe("forbidden");
    expect([daemon.look_.pinned, daemon.look_.idle]).toEqual([["B2", "GONE"], ["OTHER", "B1"]]);
  });

  it("answers `changed` when the computer's value is not what the page showed, and writes nothing for the value already there", async () => {
    const { call, daemon } = setup();
    expect(code(await call("bot.configure", set("model", "sonnet", "lite")))).toBe("changed");
    expect(code(await call("bot.configure", set("model", "opus", "lite")))).toBe("ok");
    expect(code(await call("bot.pin", { botId: "B2", value: true, was: false }))).toBe("ok");
    expect(code(await call("bot.configure", set("model", "gem", null, { engine: "agy" })))).toBe("changed"); // not on for the bot
    daemon.look_ = { pinned: ["B1"], colors: {} };
    expect(code(await call("bot.idle", { botId: "B1", value: true, was: false }))).toBe("unavailable"); // no Idle group
    expect(daemon.writes).toEqual([]);
  });

  it("takes only values the engine offers for the bot now, and only strict shapes", async () => {
    const { call, daemon } = setup();
    for (const args of [set("model", "gpt-a", "opus"), set("model", "x y", "opus"), set("workerModel", "nope", null), set("effort", "huge", null), set("workerEffort", "opus", null)]) {
      expect(code(await call("bot.configure", args)), JSON.stringify(args)).toBe("bad_request");
    }
    for (const [op, args] of [
      ["bot.configure", set("graphicMode", "true", null)], ["bot.configure", set("model", 3, "opus")], ["bot.configure", { ...set("model", "sonnet", "opus"), codexModel: "x" }],
      ["bot.configure", { botId: "B1", engine: "claude", field: "model", value: "sonnet" }], ["bot.configure", set("model", "sonnet", "opus", { engine: "other" })],
      ["bot.pin", { botId: "B1", value: "true", was: false }], ["bot.idle", { botId: "B1", value: true, was: false, ids: [] }],
      ["bot.settings", { botId: "B1", cmd: { type: "settings.set" } }],
    ] as const) expect(code(await call(op, args)), JSON.stringify(args)).toBe("bad_request");
    for (const op of ["settings.set", "settings.get", "engine.models", "bot.restart"]) expect(code(await call(op, {})), op).toBe("forbidden");
    // A model that takes one level narrows the levels.
    daemon.view_ = view({ model: "lite" });
    expect(code(await call("bot.configure", set("effort", "high", null)))).toBe("bad_request");
    expect(daemon.writes).toEqual([]);
    // Models that could not be read: only the default can be chosen.
    const unread = setup();
    unread.daemon.models_.claude = { status: "error", models: [], source: "", message: "/Users/x" } as ModelDiscovery;
    expect(code(await unread.call("bot.configure", set("model", "sonnet", "opus")))).toBe("bad_request");
    expect(JSON.stringify(settings(await unread.call("bot.settings", { botId: "B1" })))).not.toContain("/Users/x");
    expect(unread.daemon.writes).toEqual([]);
  });

  it("builds the one command of each field", async () => {
    const { call, daemon } = setup();
    daemon.view_ = view({ engines: ["claude", "codex", "agy"], codexWorkers: { model: null, effort: "high", fast: true } });
    const sent = async (args: Record<string, unknown>) => { expect(code(await call("bot.configure", args))).toBe("ok"); return daemon.writes.at(-1); };
    const base = { type: "bot.configure", botId: "B1" };
    expect(await sent(set("model", "sonnet", "opus"))).toEqual({ ...base, model: "sonnet" });
    expect(await sent(set("workerModel", "sonnet", null))).toEqual({ ...base, subagentModel: "sonnet" });
    expect(await sent(set("workerEffort", "low", null))).toEqual({ ...base, subagentEffort: "low" });
    expect(await sent(set("effort", "low", null))).toEqual({ ...base, efforts: { claude: "low" } });
    expect(await sent(set("model", "gpt-b", null, { engine: "codex" }))).toEqual({ ...base, codexModel: "gpt-b" });
    expect(await sent(set("workerModel", "gpt-a", null, { engine: "codex" }))).toEqual({ ...base, codexWorkers: { model: "gpt-a", effort: "high", fast: true } });
    expect(await sent(set("model", "gem", null, { engine: "agy" }))).toEqual({ ...base, agyModel: "gem" });
    expect(await sent(set("workerModel", "gem", null, { engine: "agy" }))).toEqual({ ...base, agyWorkerModel: "gem" });
  });

  it("says a routed worker model and changes it only on the computer", async () => {
    const { call, daemon } = setup();
    daemon.view_ = view({ workerRoute: { engine: "codex", model: "gpt-b" } as never });
    const claude = settings(await call("bot.settings", { botId: "B1" })).engines[0]!;
    expect(claude.routed?.engine).toBe("codex");
    expect([claude.workerModel, claude.workerEffort]).toEqual([undefined, undefined]);
    expect(code(await call("bot.configure", set("workerModel", "sonnet", null)))).toBe("forbidden");
    expect(code(await call("bot.configure", set("workerEffort", "low", null)))).toBe("forbidden");
    expect(daemon.writes).toEqual([]);
  });

  it("refuses a bot outside the scope, a revoked device and an expired one", async () => {
    const out = setup({ bots: ["B2"], project: null });
    for (const [op, args] of [["bot.settings", { botId: "B1" }], ["bot.configure", set("model", "sonnet", "opus")], ["bot.pin", { botId: "B1", value: true, was: false }]] as const) {
      expect(code(await out.call(op, args)), op).toBe("not_found");
    }
    const revoked = setup();
    revoked.devices.revoke(revoked.device.id);
    expect(code(await revoked.call("bot.settings", { botId: "B1" }))).toBe("revoked");
    const old = setup();
    old.later(400 * 24 * 3600_000);
    expect(code(await old.call("bot.pin", { botId: "B1", value: true, was: false }))).toBe("revoked");
    expect([...out.daemon.writes, ...revoked.daemon.writes, ...old.daemon.writes]).toEqual([]);
  });

  it("holds each list: later openings start nothing, an old one is answered at once and read again behind", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { call, daemon } = setup();
      let reads = 0;
      let answer: Promise<ModelDiscovery> | null = null;
      daemon.engineModels = async () => { reads++; return answer ?? daemon.models_.claude!; };
      const shown = async () => settings(await call("bot.settings", { botId: "B1" })).engines[0]!;
      const first = (await shown()).models;
      for (let i = 0; i < 5; i++) expect((await shown()).models).toEqual(first);
      expect(reads).toBe(1);
      // Old: the answer does not wait for the engine.
      const slow = gate();
      answer = slow.wait.then(() => models("new"));
      vi.setSystemTime(Date.now() + MODEL_FRESH_MS);
      expect((await shown()).models).toEqual(first);
      expect(reads).toBe(2);
      slow.open();
      await until(async () => (await shown()).models[0]?.id === "new");
      expect(reads).toBe(2);
      // A failure does not replace the list; a sign-out takes it.
      answer = Promise.resolve({ status: "error", models: [], source: "", message: "" } as ModelDiscovery);
      vi.setSystemTime(Date.now() + MODEL_FRESH_MS);
      await shown();
      expect((await shown()).models[0]?.id).toBe("new");
      answer = Promise.resolve({ status: "signed-out", models: [], source: "", message: "" } as ModelDiscovery);
      vi.setSystemTime(Date.now() + MODEL_FRESH_MS);
      await shown();
      expect(await shown()).toMatchObject({ noModels: true, models: [] });
    } finally { vi.useRealTimers(); }
  });

  it("asks again for a list it could not read only after a while, so the page's re-reads end", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { call, daemon } = setup();
      let reads = 0;
      daemon.engineModels = async () => { reads++; return { status: "error", models: [], source: "", message: "" } as ModelDiscovery; };
      const shown = async () => settings(await call("bot.settings", { botId: "B1" })).engines[0]!;
      for (let i = 0; i < 3; i++) expect(await shown()).toMatchObject({ noModels: true });
      expect((await shown()).loading).toBeUndefined();
      expect(reads).toBe(1);
      vi.setSystemTime(Date.now() + MODEL_FAILED_MS);
      await shown();
      expect(reads).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it("does not wait for a slow engine: it says `loading`, and the next read joins the one out", async () => {
    const { call, daemon } = setup();
    daemon.view_ = view({ engines: ["claude", "codex"] });
    const slow = gate();
    let reads = 0;
    daemon.engineModels = async (_botId, engine) => {
      reads++;
      if (engine === "codex") await slow.wait;
      return daemon.models_[engine]!;
    };
    const first = settings(await call("bot.settings", { botId: "B1" }));
    expect(first.engines.map((engine) => [engine.engine, engine.loading, engine.models.length > 0])).toEqual([["claude", undefined, true], ["codex", true, false]]);
    expect(settings(await call("bot.settings", { botId: "B1" })).engines[1]!.loading).toBe(true);
    expect(reads).toBe(2);
    slow.open();
    const after = settings(await call("bot.settings", { botId: "B1" })).engines[1]!;
    expect([after.loading, after.noModels, after.models.map((model) => model.id)]).toEqual([undefined, undefined, ["gpt-a", "gpt-b"]]);
    expect(reads).toBe(2);
  });

  it("shows a held list to no device that may not read the bot", async () => {
    const s = setup();
    await s.call("bot.settings", { botId: "B1" });
    s.devices.revoke(s.device.id);
    expect(code(await s.call("bot.settings", { botId: "B1" }))).toBe("revoked");
  });

  it("writes nothing for a device revoked between the check and the write", async () => {
    for (const [op, args] of [["bot.configure", set("model", "sonnet", "opus")], ["bot.pin", { botId: "B1", value: true, was: false }], ["bot.idle", { botId: "B1", value: true, was: false }]] as const) {
      let revoke = () => {};
      const s = setup(undefined, { beforeDispatch: () => revoke() });
      revoke = () => s.devices.revoke(s.device.id);
      expect(code(await s.call(op, args)), op).toBe("revoked");
      expect(s.daemon.writes, op).toEqual([]);
    }
    // And while the write waits for its turn at botlingd.
    const s = setup();
    const held = gate();
    s.daemon.writeGate = held.wait;
    const asked = s.call("bot.pin", { botId: "B1", value: true, was: false });
    await until(() => true);
    s.devices.revoke(s.device.id);
    held.open();
    expect(code(await asked)).toBe("revoked");
    expect(s.daemon.writes).toEqual([]);
  });

  it("says revoked, not done or changed, to a device revoked while it was being asked", async () => {
    // Also when nothing would be written (the value is already there), and for a plain read.
    for (const [op, args] of [["bot.configure", set("model", "opus", "opus")], ["bot.pin", { botId: "B2", value: true, was: false }]] as const) {
      let revoke = () => {};
      const s = setup(undefined, { beforeDispatch: () => revoke() });
      revoke = () => s.devices.revoke(s.device.id);
      expect(code(await s.call(op, args)), op).toBe("revoked");
    }
    const s = setup();
    const read = s.daemon.engineModels.bind(s.daemon);
    s.daemon.engineModels = async (botId, engine) => { s.devices.revoke(s.device.id); return read(botId, engine); };
    expect(code(await s.call("bot.settings", { botId: "B1" }))).toBe("revoked");
  });

  it("writes nothing for a bot taken out of the device's scope while it was being asked", async () => {
    let narrow = () => {};
    const s = setup({ bots: ["B1"], project: null }, { beforeDispatch: () => narrow() });
    narrow = () => {
      const file = join(s.dir, "devices.json");
      // Another size, so the store reads it again also where two writes share a timestamp.
      writeFileSync(file, readFileSync(file, "utf8").replace(/"B1"/g, '"B-other"'));
    };
    expect(code(await s.call("bot.configure", set("model", "sonnet", "opus")))).toBe("revoked");
    expect(s.daemon.writes).toEqual([]);
  });

  it("takes a field only from the list, and a list change only over the value the page showed", async () => {
    const { call, daemon } = setup();
    daemon.view_ = view({ subagentEffort: "low" });
    expect(code(await call("bot.configure", set("graphicMode", null, "low")))).toBe("bad_request");
    expect(code(await call("bot.pin", { botId: "B1", value: true, was: true }))).toBe("changed");
    expect(daemon.writes).toEqual([]);
  });

  it("takes repeated and crossing taps one at a time", async () => {
    const { call, daemon } = setup();
    const [a, b, c] = await Promise.all([
      call("bot.pin", { botId: "B1", value: true, was: false }),
      call("bot.pin", { botId: "B1", value: true, was: false }),
      call("bot.pin", { botId: "B2", value: false, was: true }),
    ]);
    expect([code(a), code(b), code(c)]).toEqual(["ok", "ok", "ok"]);
    expect(daemon.writes).toHaveLength(2);
    expect(daemon.look_.pinned).toEqual(["GONE", "B1"]);
  });

  it("never passes on botlingd's own words: they may name paths", async () => {
    const { call, daemon } = setup();
    for (const code of ["forbidden", "unavailable", "unconfirmed"] as const) {
      daemon.write = async () => ({ state: "failed", error: { code, message: "EACCES /Users/x/settings.json" } }) as never;
      const answer = await call("bot.configure", set("model", "sonnet", "opus"));
      expect(answer, code).toMatchObject({ ok: false, error: { code } });
      expect(JSON.stringify(answer), code).not.toContain("/Users/x");
    }
  });

  it("offers nothing over a daemon port without these reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-prefs-old-"));
    const devices = new DeviceStore(dir);
    const device = devices.completePairing(sha256hex(devices.createOffer({ bots: "*", project: null }).secret), "phone", "t".repeat(43))!;
    const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon: new FakeDaemon() });
    expect(gateway.offersPrefs()).toBe(false);
    expect(code(await gateway.call(device.id, "bot.settings", { botId: "B1" }))).toBe("forbidden");
  });
});

/** A fake botlingd that welcomes, snaps and never answers a command. */
function silentServer() {
  const sent: Array<{ t: string; cmd?: { type: string } }> = [];
  let current: SocketHandlers | null = null;
  const deliver = (handlers: SocketHandlers, frame: unknown) => queueMicrotask(() => { if (current === handlers) handlers.frame(JSON.stringify(frame)); });
  const dial: Dial = (handlers) => {
    current = handlers;
    queueMicrotask(() => handlers.open());
    return {
      send(text: string) {
        const frame = JSON.parse(text) as { t: string; stream?: string };
        sent.push(frame);
        if (frame.t === "hello") deliver(handlers, { t: "welcome", serverId: "srv1", protocol: { min: 1, max: 1 }, minFeVersion: "3.0.0", rosterDigest: null, servers: [{ id: "srv1", name: "Mac", state: "live", since: 1 }], next: {}, views: {} });
        else if (frame.t === "sub" && frame.stream === "srv:srv1") deliver(handlers, { t: "snap", stream: "srv:srv1", logId: "logAAAAAAAA", seq: 1, hash: "a".repeat(64), view: {} });
      },
      close() { if (current === handlers) { current = null; queueMicrotask(() => handlers.close("closed by the front end")); } },
    };
  };
  return { dial, sent, commands: () => sent.filter((frame) => frame.t === "cmd"), drop: () => { const handlers = current; current = null; handlers?.close("dropped"); } };
}

const links: DaemonLink[] = [];
afterEach(async () => { for (const link of links.splice(0)) await link.close(); });
async function open(storage: MemoryFeStorage, prefsLifeMs: number) {
  const server = silentServer();
  const link = await DaemonLink.open({ storage, dial: server.dial, token: () => undefined, prefsLifeMs });
  links.push(link);
  link.start();
  await until(() => link.state() === "live", { what: "the link live" });
  return { link, server };
}
const pin: PrefsCommand = { type: "settings.set", change: { key: "pinnedBots", value: ["B1"] } } as PrefsCommand;

const pick: PrefsCommand = { type: "heads.answerWith", botId: "B1", to: "codex" } as PrefsCommand;
// An engine pick is held to the same as a settings change: never sent late or after revocation.
const CHANGES = [pin, pick];

describe("remote v1 bot settings: the daemon link", () => {
  it("submits nothing while not connected, or when no longer allowed", async () => {
    const storage = new MemoryFeStorage();
    const server = silentServer();
    const link = await DaemonLink.open({ storage, dial: server.dial, token: () => undefined });
    links.push(link);
    await expect(link.write(pin, () => true)).resolves.toMatchObject({ state: "failed", error: { code: "unavailable" } });
    link.start();
    await until(() => link.state() === "live", { what: "the link live" });
    await expect(link.write(pin, () => false)).resolves.toMatchObject({ state: "failed", error: { code: "revoked" } });
    expect((await storage.load()).items).toEqual([]);
    expect(server.commands()).toEqual([]);
  });

  it("submits nothing once the connection has dropped", async () => {
    const { link, server } = await open(new MemoryFeStorage(), 60_000);
    server.drop();
    await expect(link.write(pin, () => true)).resolves.toMatchObject({ state: "failed", error: { code: "unavailable" } });
    await until(() => link.state() === "live", { what: "the link live again" });
    expect(server.commands()).toEqual([]);
  });

  it("gives up a change botlingd does not answer, keeps nothing of it, and does not call a sent one refused", async () => {
    const storage = new MemoryFeStorage();
    const { link, server } = await open(storage, 50);
    await expect(link.write(pin, () => true)).resolves.toMatchObject({ state: "failed", error: { code: "unconfirmed" } });
    expect(server.commands().map((frame) => frame.cmd?.type)).toEqual(["settings.set"]);
    await until(async () => (await storage.load()).items.length === 0, { what: "the outbox empty" });
  });

  it("asks again as the change goes out: a device revoked while it was stored sends nothing", async () => {
    const storage = new MemoryFeStorage();
    const { link, server } = await open(storage, 60_000);
    let asked = 0;
    await expect(link.write(pin, () => ++asked === 1)).resolves.toMatchObject({ state: "failed", error: { code: "revoked" } });
    expect(server.commands()).toEqual([]);
    expect((await storage.load()).items).toEqual([]);
  });

  it.each(CHANGES)("does not send a change again on a reconnect once the device may not: $type", async (change) => {
    const storage = new MemoryFeStorage();
    const { link, server } = await open(storage, 60_000);
    let paired = true;
    const written = link.write(change, () => paired);
    await until(() => server.commands().length === 1, { what: "the change sent once" });
    paired = false;
    server.drop();
    // It went out once: what became of it is not known.
    await expect(written).resolves.toMatchObject({ state: "failed", error: { code: "unconfirmed" } });
    expect(server.commands()).toHaveLength(1);
    expect((await storage.load()).items).toEqual([]);
  });

  it.each(CHANGES)("does not send a change again on a reconnect after its life, also before its timer ran: $type", async (change) => {
    const storage = new MemoryFeStorage();
    const { link, server } = await open(storage, 60_000);
    const written = link.write(change, () => true);
    await until(() => server.commands().length === 1, { what: "the change sent once" });
    // As after the computer slept: the clock is past the life, the timer has not fired.
    const real = Date.now;
    const later = vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
    try {
      server.drop();
      await expect(written).resolves.toMatchObject({ state: "failed", error: { code: "unconfirmed" } });
    } finally { later.mockRestore(); }
    expect(server.commands()).toHaveLength(1);
  });

  it("is never queued by the page while the computer is not live", async () => {
    const connection = new HostConnection({ hostId: "H1", hostName: "Mac", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: Date.now() + 1000 }, { url: "ws://relay.test/ws" });
    for (const op of ["bot.configure", "bot.pin", "bot.idle"]) await expect(connection.call(op, {}), op).resolves.toMatchObject({ ok: false, error: { code: "offline" } });
  });

  it.each(CHANGES)("never sends a change left by an agent that stopped: $type", async (change) => {
    const storage = new MemoryFeStorage();
    const first = await open(storage, 60_000);
    void first.link.write(change, () => true);
    await until(() => first.server.commands().length === 1, { what: "the change sent once" });
    await first.link.close();
    const next = await open(storage, 60_000);
    expect(next.link.restored()).toEqual([]);
    await until(async () => (await storage.load()).items.length === 0, { what: "the outbox empty" });
    expect(next.server.commands().filter((frame) => frame.cmd?.type === change.type)).toEqual([]);
  });
});
