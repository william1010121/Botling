// R12-wire: R12's satellite adapter through the real wiring botlingd uses: the server's `SatelliteWorkersBridge` (the
// core's `SatelliteWorkersSource`: registry, links, setup runs, the gated `SatelliteRouting` sink), one adapter per bot
// made as bot/workers.ts makes it (`satelliteWorkersHost`, follow before bind), the real WorkerCore, and the registry's
// remove through `satelliteCommands`. The satellite's link is a fake that answers peer commands; every wait is on an
// event (vi.waitFor), never a delay (CS-08).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HEAD_HANDOFF, WorkerCore,
  type CoordinatorPort, type HandoffArgs, type RunHandle, type WorkerAdapter, type WorkerLedgerRecord, type WorkerReport, type WorkerStore,
} from "../../src/core/worker-core";
import { peerRunKey, liveRecord, satelliteAdapterFor } from "../../src/core/worker-core/satellite";
import { satelliteCommands, type SatelliteCommands } from "../../src/server/satellites";
import { NO_OFFERS, PeerLinkError, type PeerLink, type PeerLinkStatus } from "../../src/server/satellites/link";
import type { Satellite } from "../../src/server/satellites/registry";
import { linkTransportOf, parseHome, remotePathsOf, SatelliteWorkersBridge, supervisorConnector, type SatelliteWorkersParts } from "../../src/server/satellites/workers-source";
import { sh, type MasterState } from "../../src/server/satellites/ssh";
import type { SshSupervisor, SupervisedTransport } from "../../src/server/satellites/supervisor";
import { restartedWorkers } from "../../src/core/bot/restart";
import { workerReportText } from "../../src/core/worker-core/report";
import { readMachinePrompts, setMachinePrompt } from "../../src/core/machine-prompts";
import { machineInstructions } from "../../src/core/prompt-arch/machine-words";
import { openServerStore, type Db, type ServerStore } from "../../src/server/store";
import type { Command } from "../../src/contract";

const SERVER = "srv-primary";
const BOT = "bot_main";
const SAT = "sat1";

class MemoryStore implements WorkerStore {
  constructor(public records: WorkerLedgerRecord[] = []) {}
  load() { return structuredClone(this.records); }
  save(records: readonly WorkerLedgerRecord[]) { this.records = structuredClone([...records]); }
  get(id: string) { return this.records.find((r) => r.id === id)!; }
}

class FakePort implements CoordinatorPort {
  delivered: { report: WorkerReport; text: string }[] = [];
  readonly ack = "none" as const;
  deliver(report: WorkerReport, text: string) { this.delivered.push({ report, text }); return "taken" as const; }
}

class LocalAdapter implements WorkerAdapter {
  readonly kind = "claude-process" as const;
  readonly engine = "claude" as const;
  readonly steersRunning = true;
  started = 0;
  start(_r: Readonly<WorkerLedgerRecord>, _w: string, _h: RunHandle) { this.started += 1; }
  stop() { return { cleaned: true }; }
  answer() {}
  recover() { return { state: "clean" as const }; }
  async close() {}
}

/** The satellites as botlingd has them once loaded: one registry satellite, its link, its setup runs. */
class FakeSatellites implements SatelliteWorkersParts {
  satellite: Satellite | null = { id: SAT, alias: "box", name: "box", folders: [], bundle: "b", state: "ready", addedAt: 1, setupAt: 2, removedAt: null };
  linkState: PeerLinkStatus["state"]["kind"] = "live";
  setup: string | null = null;
  sent: Record<string, any>[] = [];
  /** Answers each peer command (undefined: never answered). */
  auto: (cmd: Record<string, any>) => unknown = () => undefined;
  readonly registry = {
    resolve: (id: string) => (this.satellite && this.satellite.id === id ? this.satellite : null),
    list: () => (this.satellite ? [this.satellite] : []),
  };
  /** R16: the links' status listeners (SatelliteLinks.onChange). */
  readonly listeners = new Set<(satelliteId: string) => void>();
  readonly links = {
    get: (id: string) => (this.satellite?.id === id && this.satellite.state !== "gone" ? this.link : undefined),
    onChange: (listener: (satelliteId: string) => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; },
  };
  readonly setupRuns = { handoffRefusal: (_id: string) => this.setup };
  private readonly link: Pick<PeerLink, "status" | "request"> = {
    status: (): PeerLinkStatus => ({
      satelliteId: SAT,
      state: this.linkState === "live" ? { kind: "live", since: 1 } : { kind: "waiting", until: 2, error: "down" },
      linkedAt: 1, bundle: "b",
      offers: { ...NO_OFFERS, folders: [{ id: "f1", label: "repo", path: "/srv/repo" }], engines: ["claude"] },
    }),
    request: <T>(cmd: Command): Promise<T> => {
      this.sent.push(cmd as Record<string, any>);
      const answer = this.auto(cmd as Record<string, any>);
      return answer === undefined ? new Promise<T>(() => undefined) : Promise.resolve(answer as T);
    },
  };
  of(type: string) { return this.sent.filter((cmd) => cmd.type === type); }
}

let n = 0;
const BOT_CTX = { id: BOT, profile: { name: "Main" }, log: () => undefined };
/** One bot's core as bot/workers.ts builds it with the bridge: follow, then bind; `on` is the switch. */
function botCore(bridge: SatelliteWorkersBridge, store: MemoryStore, on: { value: boolean; machine?: (satelliteId?: string) => string }) {
  const port = new FakePort();
  const local = new LocalAdapter();
  // The factory bot/workers.ts calls (switch read now; Claude only).
  const made = satelliteAdapterFor("claude", { ...BOT_CTX, options: { satelliteWorkers: bridge, satellitesEnabled: () => on.value, launch: () => ({}), ...(on.machine ? { machinePrompt: on.machine } : {}) } });
  const satellite = made.adapters[0] ?? null;
  const core = new WorkerCore({
    store, port, sink: { item: () => undefined }, adapters: [local, ...made.adapters],
    ownerSessionId: () => "coord", log: () => undefined, now: () => 1000,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  });
  made.bind(core);
  return { core, port, local, satellite };
}

function wired(over: { parts?: FakeSatellites; store?: MemoryStore; on?: boolean; open?: boolean } = {}) {
  const parts = over.parts ?? new FakeSatellites();
  const store = over.store ?? new MemoryStore();
  const on = { value: over.on ?? true };
  const bridge = new SatelliteWorkersBridge({ serverId: SERVER, log: () => undefined });
  bridge.attach(parts);
  const bot = botCore(bridge, store, on);
  if (over.open ?? true) bridge.open();
  return { parts, store, on, bridge, ...bot };
}

async function headHandoff(core: WorkerCore, args: HandoffArgs) {
  const route = core.route({ ...args, [HEAD_HANDOFF]: true });
  return core.handoff(route.kind, route.args);
}

const entry = (kind: string, body: Record<string, unknown>) => ({ kind, body }) as never;
const keyOf = (taskId: string, run = 1) => peerRunKey(SERVER, BOT, taskId, run);

describe("a head's handoff with host through the real wiring", () => {
  it("switch on: pending → start over the link (the offered folder's id) → events → <app_task_result> with host", async () => {
    const { core, parts, store, port, bridge } = wired();
    parts.auto = (cmd) => (cmd.type === "peer.worker.start" ? { worker: "w1", created: true } : undefined);
    const { task_id } = await headHandoff(core, { instructions: "Build it.", name: "Builder", host: "box/repo" });
    const key = keyOf(task_id);
    await vi.waitFor(() => expect(parts.of("peer.worker.start")).toHaveLength(1));
    expect(parts.of("peer.worker.start")[0]).toMatchObject({ key, folder: "f1", engine: "claude", botId: BOT, bypassPermissions: false });
    await vi.waitFor(() => expect(store.get(task_id).engineData.satellite).toMatchObject({ worker: "w1", created: true }));
    bridge.routing.apply(null as never, SAT, [
      entry("peer.event", { key, worker: "w1", run: 1, event: { type: "textDelta", text: "working" } }),
      entry("peer.report", { key, worker: "w1", run: 1, outcome: "done", text: "Built on the box." }),
    ]);
    await vi.waitFor(() => expect(port.delivered).toHaveLength(1));
    expect(port.delivered[0]!.text).toMatch(/<app_task_result [^>]*host="box\/repo"/);
    expect(port.delivered[0]!.text).toContain("Built on the box.");
    expect(store.get(task_id)).toMatchObject({ status: "done" });
  });

  it("switch off when the bot's core is made: no adapter, host refused, nothing recorded or sent", async () => {
    const { core, parts, store, satellite } = wired({ on: false });
    expect(satellite).toBeNull();
    await expect(headHandoff(core, { instructions: "x", host: "box/repo" })).rejects.toThrow(/host is not available here/);
    expect(store.records).toHaveLength(0);
    expect(parts.sent).toHaveLength(0);
  });

  it("only a Claude coordinator gets one (phase 1), and only with a source", () => {
    const bridge = new SatelliteWorkersBridge({ serverId: SERVER, log: () => undefined });
    const options = { satelliteWorkers: bridge, satellitesEnabled: () => true };
    expect(satelliteAdapterFor("codex", { ...BOT_CTX, options }).adapters).toHaveLength(0);
    expect(satelliteAdapterFor("claude", { ...BOT_CTX, options: { satellitesEnabled: () => true } }).adapters).toHaveLength(0);
    expect(satelliteAdapterFor("claude", { ...BOT_CTX, options }).adapters).toHaveLength(1);
  });

  it("switch turned off after the core was made: refused, nothing recorded", async () => {
    const t = wired();
    t.on.value = false;
    await expect(headHandoff(t.core, { instructions: "x", host: "box/repo" })).rejects.toThrow(/turned off/);
    expect(t.store.records).toHaveLength(0);
    expect(t.parts.sent).toHaveLength(0);
  });

  it("a place the live link does not offer, an offline link, or a satellite not set up: refused, nothing recorded", async () => {
    const t = wired();
    await expect(headHandoff(t.core, { instructions: "x", host: "box/other" })).rejects.toThrow(/not a folder box offers/);
    t.parts.linkState = "waiting";
    await expect(headHandoff(t.core, { instructions: "x", host: "box/repo" })).rejects.toThrow(/not connected now/);
    t.parts.linkState = "live";
    t.parts.satellite = { ...t.parts.satellite!, state: "setup" };
    await expect(headHandoff(t.core, { instructions: "x", host: "box/repo" })).rejects.toThrow(/not set up yet/);
    t.parts.satellite = { ...t.parts.satellite!, state: "ready" };
    t.parts.setup = "The satellite is being set up or upgraded; try again when its setup has finished.";
    await expect(headHandoff(t.core, { instructions: "x", host: "box/repo" })).rejects.toThrow(/being set up/);
    expect(t.store.records).toHaveLength(0);
    expect(t.parts.sent).toHaveLength(0);
  });

  it("R16: state reads the link now: live only while it is live, offline while it waits", () => {
    const t = wired();
    expect(t.bridge.state(SAT)).toBe("live");
    t.parts.linkState = "waiting";
    expect(t.bridge.state(SAT)).toBe("offline");
    t.parts.linkState = "live";
    expect(t.bridge.state(SAT)).toBe("live");
  });

  it("R16: a link's status change reaches every follower's stateChanged; attaching again drops the old watch", () => {
    const t = wired();
    const told: string[] = [];
    t.bridge.routing.add({ apply: () => undefined, reconcile: async () => undefined, gone: () => undefined, stateChanged: (id) => { told.push(id); } });
    for (const listener of t.parts.listeners) listener(SAT);
    expect(told).toEqual([SAT]);
    t.bridge.attach(t.parts);
    expect(t.parts.listeners.size).toBe(1);
  });

  it("satellites not loaded yet: offline (never gone), no place offered", () => {
    const bridge = new SatelliteWorkersBridge({ serverId: SERVER, log: () => undefined });
    expect(bridge.state(SAT)).toBe("offline");
    expect(bridge.place("box/repo")).toEqual({ error: expect.stringMatching(/not reachable yet/) });
  });
});

describe("the sink takes no entry before every bot's adapter is bound (CS-13)", () => {
  it("before open(): a batch is refused (thrown, so the link rolls it back and acks nothing); after: the report arrives", async () => {
    const store = new MemoryStore();
    const first = wired({ store });
    first.parts.auto = () => ({ worker: "w1", created: true });
    const { task_id } = await headHandoff(first.core, { instructions: "x", host: "box/repo" });
    const key = keyOf(task_id);
    await vi.waitFor(() => expect(store.get(task_id).engineData.satellite).toMatchObject({ created: true }));
    // botlingd restarts: the bridge exists before the bots, the links may read before the bots are up.
    const parts = new FakeSatellites();
    parts.auto = (cmd) => (cmd.type === "peer.worker.status" ? { items: cmd.keys.map((k: string) => ({ key: k, worker: "w1", run: 1, state: "running" })) } : undefined);
    const bridge = new SatelliteWorkersBridge({ serverId: SERVER, log: () => undefined });
    bridge.attach(parts);
    const report = [entry("peer.report", { key, worker: "w1", run: 1, outcome: "done", text: "Done while you were away." })];
    expect(() => bridge.routing.apply(null as never, SAT, report)).toThrow(/read again later/);
    const after = botCore(bridge, store, { value: true });
    bridge.open();
    bridge.routing.apply(null as never, SAT, report);
    await vi.waitFor(() => expect(after.port.delivered).toHaveLength(1));
    expect(after.port.delivered[0]!.text).toContain("Done while you were away.");
  });
});

describe("restart between pending and the reply (CS-11)", () => {
  it("exactly one worker: the reattached run asks by key and sends the same key's start once", async () => {
    const store = new MemoryStore();
    const before = wired({ store });
    const { task_id } = await headHandoff(before.core, { instructions: "x", host: "box/repo" });
    await vi.waitFor(() => expect(before.parts.of("peer.worker.start")).toHaveLength(1));
    const key = keyOf(task_id);
    // The app dies before the answer; the satellite already made the worker for that key.
    const made = new Set<string>([key]);
    const parts = new FakeSatellites();
    parts.auto = (cmd) => {
      if (cmd.type === "peer.worker.status") return { items: cmd.keys.map((k: string) => ({ key: k, state: "unknown" })) };
      if (cmd.type === "peer.worker.start") { const created = !made.has(cmd.key); made.add(cmd.key); return { worker: "w1", created }; }
      return undefined;
    };
    const after = wired({ store, parts });
    await vi.waitFor(() => expect(parts.of("peer.worker.start")).toHaveLength(1));
    expect(parts.of("peer.worker.start")[0]!.key).toBe(key);
    expect(made.size).toBe(1);
    expect(store.records).toHaveLength(1);
    await vi.waitFor(() => expect(store.get(task_id)).toMatchObject({ status: "running", engineData: { satellite: { worker: "w1", created: true } } }));
    after.bridge.routing.apply(null as never, SAT, [entry("peer.report", { key, worker: "w1", run: 1, outcome: "done", text: "Done after the restart." })]);
    await vi.waitFor(() => expect(after.port.delivered).toHaveLength(1));
    expect(after.local.started).toBe(0);
    // The restart hint (bot/restart.ts restartedWorkers) reads the live record: a reattached run is not "interrupted".
    const projectedAtStart = { ...store.get(task_id), status: "interrupted" as const };
    expect(liveRecord(projectedAtStart, { core: after.core }).status).not.toBe("interrupted");
    expect(liveRecord(projectedAtStart, null).status).toBe("interrupted");
    // Review: the hint itself (moved to bot/restart.ts) reads that live record.
    const cut = { ...projectedAtStart, interruptedBy: "restart" as const, endedAt: 5 };
    expect(restartedWorkers([cut], { core: after.core }, { restartedAt: 1 } as never)).toHaveLength(0);
    expect(restartedWorkers([cut], null, { restartedAt: 1 } as never)).toHaveLength(1);
  });
});

describe("a satellite removed mid-run", () => {
  it("bridge.removed: the run ends gone with a report; a later request is refused", async () => {
    const t = wired();
    t.parts.auto = (cmd) => (cmd.type === "peer.worker.start" ? { worker: "w1", created: true } : undefined);
    const { task_id } = await headHandoff(t.core, { instructions: "x", host: "box/repo" });
    await vi.waitFor(() => expect(t.store.get(task_id).engineData.satellite).toMatchObject({ created: true }));
    t.parts.satellite = { ...t.parts.satellite!, state: "gone", removedAt: 3 };
    expect(t.bridge.state(SAT)).toBe("gone");
    t.bridge.removed(SAT);
    await vi.waitFor(() => expect(t.port.delivered).toHaveLength(1));
    expect(t.port.delivered[0]!.text).toMatch(/gone: this worker's satellite was removed/);
    const refused = await t.bridge.request(SAT, { type: "peer.worker.status", keys: [] } as never, {} as never).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PeerLinkError);
    expect(refused).toMatchObject({ kind: "refused", message: expect.stringMatching(/removed/) });
  });

  it("a closed core's adapter no longer follows (its runs are not ended twice)", async () => {
    const t = wired();
    let unfollowed = 0;
    const unfollow = t.satellite!.onClosed!;
    t.satellite!.onClosed = () => { unfollowed += 1; unfollow(); };
    await t.core.close();
    expect(unfollowed).toBe(1);
    expect(t.satellite!.onClosed).toBeNull();
  });
});

const dirs: string[] = [];
const stores: ServerStore[] = [];
const readers: Db[] = [];
const opened: SatelliteCommands[] = [];
afterEach(async () => {
  for (const own of opened.splice(0)) await own.close().catch(() => undefined);
  for (const reader of readers.splice(0)) reader.close();
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("satellites.remove tells the wiring (registry remove → gone)", () => {
  it("calls removed(id) once the registry says gone; a throw there is logged, the remove still answers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "botling-sat-workers-"));
    dirs.push(dir);
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ experimentalSatellites: true }));
    const store = await openServerStore(dir, { compaction: false });
    stores.push(store);
    const reader = store.openReader();
    readers.push(reader);
    const removed: Array<{ id: string; state: string | undefined }> = [];
    const lines: string[] = [];
    let own!: SatelliteCommands;
    own = satelliteCommands({
      dataDir: dir, store, reader: () => reader, log: (line) => lines.push(line),
      removed: (id) => { removed.push({ id, state: own.registry.resolve(id)?.state }); throw new Error("boom"); },
    });
    opened.push(own);
    const added = (await own.run({ type: "satellites.add", alias: "box" })) as { satellite: { id: string } };
    setMachinePrompt(dir, undefined, "mac");
    setMachinePrompt(dir, added.satellite.id, "box rule");
    await own.run({ type: "satellites.remove", satelliteId: added.satellite.id });
    expect(readMachinePrompts(dir)).toEqual({ local: "mac", satellites: {} });
    expect(removed).toEqual([{ id: added.satellite.id, state: "gone" }]);
    expect(lines.some((line) => line.includes("removed: boom"))).toBe(true);
  });
});

describe("a satellite worker is told that satellite's instructions", () => {
  it("heads the brief with them, read as it is sent, and never this machine's; with none the brief is unchanged", async () => {
    const on = { value: true, machine: (satelliteId?: string) => (satelliteId === undefined ? "MAC-ONLY" : satelliteId === SAT ? "BOX-RULE" : "") };
    const bridge = new SatelliteWorkersBridge({ serverId: SERVER, log: () => undefined });
    const parts = new FakeSatellites();
    parts.auto = () => ({ worker: "w1", created: true });
    bridge.attach(parts);
    const bot = botCore(bridge, new MemoryStore(), on);
    bridge.open();
    await headHandoff(bot.core, { instructions: "do the thing", host: "box/repo" });
    await vi.waitFor(() => expect(parts.of("peer.worker.start")).toHaveLength(1));
    expect(parts.of("peer.worker.start")[0]!.instructions).toBe(`${machineInstructions("BOX-RULE")}\n\n---\n\ndo the thing`);
    on.machine = () => "";
    const plain = new FakeSatellites();
    plain.auto = parts.auto;
    const other = new SatelliteWorkersBridge({ serverId: SERVER, log: () => undefined });
    other.attach(plain);
    const second = botCore(other, new MemoryStore(), on);
    other.open();
    await headHandoff(second.core, { instructions: "do the thing", host: "box/repo" });
    await vi.waitFor(() => expect(plain.of("peer.worker.start")).toHaveLength(1));
    expect(plain.of("peer.worker.start")[0]!.instructions).toBe("do the thing");
  });

  it("the largest brief that still fits with the largest instructions is sent; one unit more is refused with the reason, nothing sent", async () => {
    const rule = "規".repeat(4_000);
    const room = 64_000 - `${machineInstructions(rule)}\n\n---\n\n`.length;
    const start = async (brief: string) => {
      const bridge = new SatelliteWorkersBridge({ serverId: SERVER, log: () => undefined });
      const parts = new FakeSatellites();
      parts.auto = () => ({ worker: "w1", created: true });
      bridge.attach(parts);
      const bot = botCore(bridge, new MemoryStore(), { value: true, machine: () => rule });
      bridge.open();
      await headHandoff(bot.core, { instructions: brief, host: "box/repo" });
      return { parts, port: bot.port };
    };
    const fits = await start("字".repeat(room));
    await vi.waitFor(() => expect(fits.parts.of("peer.worker.start")).toHaveLength(1));
    expect(fits.parts.of("peer.worker.start")[0]!.instructions).toHaveLength(64_000);
    const over = await start("字".repeat(room + 1));
    await vi.waitFor(() => expect(over.port.delivered).toHaveLength(1));
    expect(over.port.delivered[0]!.text).toMatch(/machine prompt, this is 1 characters over the 64000 limit/);
    expect(over.parts.of("peer.worker.start")).toHaveLength(0);
  });
});

describe("R08's fixed layout for the link", () => {
  it("reads $HOME as the platform probe does, and names the socket and token under ~/.botling", () => {
    expect(parseHome("home=/home/u\n")).toBe("/home/u");
    expect(parseHome("home=relative\n")).toBeNull();
    expect(parseHome("home=/a/../b\n")).toBeNull();
    expect(parseHome("home=/a\u0007b\n")).toBeNull();
    expect(parseHome("nothing\n")).toBeNull();
    expect(remotePathsOf("/home/u")).toEqual({ socket: "/home/u/.botling/botlingd.sock", token: "/home/u/.botling/peer.token" });
    expect(remotePathsOf("/")).toEqual({ socket: "/.botling/botlingd.sock", token: "/.botling/peer.token" });
  });
});

describe("review: guards of the bridge and the link's connector", () => {
  it("a corrupt registry row reads offline and is never offered as a place", () => {
    const t = wired();
    t.parts.satellite = { ...t.parts.satellite!, corrupt: true };
    expect(t.bridge.state(SAT)).toBe("offline");
    expect(t.bridge.place("box/repo")).toEqual({ error: expect.stringMatching(/No machine named "box"/) });
  });

  it("before open() a relink asks nothing; open() checks the links already live by key", async () => {
    const t = wired({ open: false });
    t.parts.auto = (cmd) => (cmd.type === "peer.worker.start" ? { worker: "w1", created: true }
      : cmd.type === "peer.worker.status" ? { items: cmd.keys.map((k: string) => ({ key: k, worker: "w1", run: 1, state: "running" })) } : undefined);
    await headHandoff(t.core, { instructions: "x", host: "box/repo" });
    await vi.waitFor(() => expect(t.store.records[0]?.engineData.satellite).toMatchObject({ created: true }));
    // The adapter's status request goes out synchronously when it reconciles: none may go before open().
    t.bridge.routing.reconcile(SAT, "linked");
    expect(t.parts.of("peer.worker.status")).toHaveLength(0);
    t.bridge.open();
    await vi.waitFor(() => expect(t.parts.of("peer.worker.status")).toHaveLength(1));
  });

  it("<app_task_result> host is one escaped attribute", () => {
    const text = workerReportText({ id: "t", run: 1, engine: "claude", status: "done", report: "r", host: 'box/a"b<c&' }, "");
    expect(text).toContain('host="box/a&quot;b&lt;c&amp;"');
  });

  it("the connector: a transport that cannot forward, a master not up, or $HOME not read refuse (offline)", async () => {
    const execs: string[] = [];
    const ssh = (code: number, stdout: string) => ({
      forward: async () => "/local.sock", cancelForward: async () => undefined, readSecret: async () => "token",
      exec: async () => { execs.push("exec"); return { code, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) }; },
    });
    const sup = (kind: string, transport: unknown) => ({ state: { kind }, transport }) as never;
    await expect(supervisorConnector(sup("live", {}))()).rejects.toMatchObject({ kind: "offline", message: expect.stringMatching(/cannot forward/) });
    await expect(supervisorConnector(sup("waiting", ssh(0, "home=/home/u\n")))()).rejects.toMatchObject({ kind: "offline", message: expect.stringMatching(/master is not up/) });
    expect(execs).toHaveLength(0);
    await expect(supervisorConnector(sup("live", ssh(1, "home=/home/u\n")))()).rejects.toMatchObject({ kind: "offline", message: expect.stringMatching(/HOME could not be read/) });
    await expect(supervisorConnector(sup("live", ssh(0, "home=/a/../b\n")))()).rejects.toMatchObject({ kind: "offline", message: expect.stringMatching(/HOME could not be read/) });
  });
});

/** A supervised transport with the link methods (as R03's SshTransport), recording what reaches it. */
class LinkFakeTransport implements SupervisedTransport {
  masterState: MasterState = "none";
  calls: string[] = [];
  constructor(readonly alias: string) {}
  async resolve() { return new Map([["identityagent", ["/nonexistent/agent.sock"]]]); }
  async startMaster() { this.masterState = "live"; }
  async check() { return this.masterState === "live"; }
  async stop() { this.masterState = "none"; return true; }
  async forward(socket: string) { this.calls.push(`forward ${socket}`); return "/local.sock"; }
  async cancelForward(socket: string) { this.calls.push(`cancelForward ${socket}`); }
  async readSecret(path: string) { this.calls.push(`readSecret ${path}`); return "token"; }
  async exec() { this.calls.push("exec"); return { code: 0, stdout: Buffer.from("home=/home/u\n"), stderr: Buffer.alloc(0) }; }
}

describe("review: the link over satelliteCommands' guarded transport", () => {
  it("the wrapped transport still forwards, reads the token and runs the $HOME probe (instanceof SshTransport never held)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "botling-sat-guarded-"));
    dirs.push(dir);
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ experimentalSatellites: true }));
    const store = await openServerStore(dir, { compaction: false });
    stores.push(store);
    const reader = store.openReader();
    readers.push(reader);
    const inner = new LinkFakeTransport("box");
    const supervisors: SshSupervisor[] = [];
    const idle = {
      watch: () => () => undefined, start: () => undefined, stop: async () => undefined, nudge: () => undefined, retry: async () => undefined,
      status: (): PeerLinkStatus => ({ satelliteId: "x", state: { kind: "off" }, linkedAt: null, bundle: null, offers: NO_OFFERS }),
    };
    const own = satelliteCommands({
      dataDir: dir, store, reader: () => reader, log: () => undefined,
      transport: () => inner,
      peerLink: (_satellite, supervisor) => { supervisors.push(supervisor); return idle as never; },
      supervisor: { aliasInConfig: () => true, random: () => 0.5 },
    });
    opened.push(own);
    await own.run({ type: "satellites.add", alias: "box" });
    await own.reconcile();
    expect(supervisors).toHaveLength(1);
    const wrapped = supervisors[0]!.transport;
    expect(wrapped).not.toBe(inner);
    const link = linkTransportOf(wrapped);
    expect(link).not.toBeNull();
    await link!.forward("/r/botlingd.sock");
    await link!.cancelForward("/r/botlingd.sock");
    await link!.readSecret("/r/peer.token");
    await link!.exec(sh`true`);
    expect(inner.calls).toEqual(["forward /r/botlingd.sock", "cancelForward /r/botlingd.sock", "readSecret /r/peer.token", "exec"]);
  });
});

describe("review: ledgerRows for R-ship's upgrade restart (workersRunningSeam)", () => {
  it("unknown before open(); counts the bots' open runs on that satellite only; a finished run no longer counts", async () => {
    const t = wired({ open: false });
    expect(t.bridge.ledgerRows(SAT)).toBeNull();
    t.bridge.open();
    expect(t.bridge.ledgerRows(SAT)).toBe(0);
    t.parts.auto = (cmd) => (cmd.type === "peer.worker.start" ? { worker: "w1", created: true } : undefined);
    const { task_id } = await headHandoff(t.core, { instructions: "x", host: "box/repo" });
    await vi.waitFor(() => expect(t.store.get(task_id).engineData.satellite).toMatchObject({ created: true }));
    expect(t.bridge.ledgerRows(SAT)).toBe(1);
    expect(t.bridge.ledgerRows("sat-other")).toBe(0);
    t.bridge.routing.apply(null as never, SAT, [entry("peer.report", { key: keyOf(task_id), worker: "w1", run: 1, outcome: "done", text: "ok" })]);
    await vi.waitFor(() => expect(t.store.get(task_id)).toMatchObject({ status: "done" }));
    expect(t.bridge.ledgerRows(SAT)).toBe(0);
  });
});
