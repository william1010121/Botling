// Card R-ship: `satellites.setup` wired to R08's setup over the satellite's own SSH master with this build's bundle.
// A real server.db and settings.json in a temp folder; the supervisor's transport is a fake (no ssh) whose exec records
// each remote step; setUpSatelliteHost is stood in for by a script of R08's steps (its own steps are tested in
// satellite-setup.test.ts). Waits are on promises, never on delays (CS-08).
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ContractError } from "../../src/contract";
import type { SatelliteSetupRunView } from "../../src/contract/satellites";
import { satelliteCommands, satelliteSetupRunner, SatelliteSetupRuns, SetupRunError, workersRunningSeam, type SatelliteCommands } from "../../src/server/satellites";
import { InstallError, type InstallHost, type InstallResult } from "../../src/server/satellites/install";
import { NO_OFFERS, type PeerLink, type PeerLinkStatus } from "../../src/server/satellites/link";
import type { SetupOptions, SetupResult, SetupStep } from "../../src/server/satellites/setup";
import { sh, type ExecOptions, type MasterState, type RemoteCommand, type RunResult } from "../../src/server/satellites/ssh";
import type { SupervisedTransport, SupervisorClock } from "../../src/server/satellites/supervisor";
import { openServerStore, type Db, type ServerStore } from "../../src/server/store";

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

interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void }
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

const PRIMARY = "srv-11111111-2222-3333-4444-555555555555";
const STEPS: SetupStep[] = ["platform", "linger", "install", "config", "service", "health"];
const clock: SupervisorClock = {
  now: () => 1_000_000,
  sleep: (_ms, signal) => new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); }),
  every: () => () => undefined,
};

class ExecTransport implements SupervisedTransport {
  masterState: MasterState = "none";
  readonly execs: string[] = [];
  readonly started = deferred();
  constructor(readonly alias: string) {}
  async resolve(): Promise<Map<string, string[]>> { return new Map([["identityagent", ["/nonexistent/agent.sock"]]]); }
  async startMaster(): Promise<void> { this.masterState = "live"; this.started.resolve(); }
  async check(): Promise<boolean> { return this.masterState === "live"; }
  async stop(): Promise<boolean> { this.masterState = "none"; return true; }
  async exec(command: RemoteCommand, _opts?: ExecOptions): Promise<RunResult> {
    this.execs.push(command.text);
    return { code: 0, stdout: Buffer.alloc(0), stderr: "" } as RunResult;
  }
}

/** A bundle folder as pack-satellite.mjs writes it (any bytes: readBundle checks only the hash). */
function bundleDir(root: string, damage = false): { dir: string; version: string } {
  const dir = join(root, "satellite");
  mkdirSync(dir, { recursive: true });
  const tgz = Buffer.from("a satellite bundle, packed once per build");
  const version = `4.0.0+${createHash("sha256").update(tgz).digest("hex")}`;
  if (damage) tgz[0] ^= 0xff;
  writeFileSync(join(dir, "satellite.tgz"), tgz);
  writeFileSync(join(dir, "version"), `${version}\n`);
  return { dir, version };
}

const INSTALLED: InstallResult = {
  platform: { target: "linux-x64", glibc: "2.31", home: "/home/u" }, root: "/home/u/.botling", nodeBin: "/home/u/.botling/node-v24.0.0/bin/node",
  node: "present", bundle: "installed",
};

type StandIn = (host: InstallHost, options: SetupOptions) => Promise<SetupResult>;

/** R08's steps in order: tells each, runs one exec for it, and before the restart asks workersRunning (fail closed). */
function r08Script(calls: SetupOptions[], gate?: { at: SetupStep; reached: Deferred<void>; go: Promise<void> }): StandIn {
  return async (host, options) => {
    calls.push(options);
    for (const step of STEPS) {
      options.onStep?.(step);
      if (gate && gate.at === step) { gate.reached.resolve(); await gate.go; }
      if (step === "health") {
        let workers: number | null;
        try { workers = await options.workersRunning!(); } catch { workers = null; }
        if (workers !== 0) return { ...INSTALLED, outcome: "waiting", workers };
      }
      await host.exec(sh`echo ${step}`);
    }
    return { ...INSTALLED, outcome: "ready", pid: 101, socket: "/s", restarted: false, removed: [] };
  };
}

/** A peer link that only answers its status (R-wire's `peerLink` seam), for the wired workersRunning seam. */
function statusLink(satelliteId: string, status: Pick<PeerLinkStatus, "state" | "linkedAt">): PeerLink {
  const link: Pick<PeerLink, "watch" | "start" | "stop" | "nudge" | "retry" | "status"> = {
    watch: () => () => undefined, start: () => undefined, stop: async () => undefined, nudge: () => undefined, retry: async () => undefined,
    status: () => ({ satelliteId, ...status, bundle: null, offers: NO_OFFERS }),
  };
  return link as PeerLink;
}

async function setup(options: { bundle?: "ok" | "missing" | "damaged"; setUp?: StandIn; ledgerRows?: (id: string) => number | null; watch?: boolean; link?: Pick<PeerLinkStatus, "state" | "linkedAt"> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botling-setup-runner-"));
  dirs.push(dir);
  const settings = (on: boolean) => writeFileSync(join(dir, "settings.json"), JSON.stringify({ experimentalSatellites: on }));
  settings(true);
  const store = await openServerStore(dir, { compaction: false });
  stores.push(store);
  const reader = store.openReader();
  readers.push(reader);
  const kind = options.bundle ?? "ok";
  const bundle = kind === "missing" ? { dir: join(dir, "satellite"), version: "" } : bundleDir(dir, kind === "damaged");
  const transports: ExecTransport[] = [];
  const calls: SetupOptions[] = [];
  const own = satelliteCommands({
    dataDir: dir, store, reader: () => reader,
    transport: (alias) => { const t = new ExecTransport(alias); transports.push(t); return t; },
    supervisor: { clock, aliasInConfig: () => true, random: () => 0.5 },
    ...(options.link ? { peerLink: (satellite: { id: string }) => statusLink(satellite.id, options.link!) } : {}),
    setup: {
      bundleDir: bundle.dir, primary: PRIMARY,
      setUp: options.setUp ?? r08Script(calls),
      ...(options.ledgerRows ? { ledgerRows: options.ledgerRows } : {}),
    },
  });
  opened.push(own);
  const id = ((await own.run({ type: "satellites.add", alias: "buildbox" })) as { satellite: { id: string } }).satellite.id;
  if (options.watch !== false) {
    own.watch();
    await own.reconcile();
    await transports[0]!.started.promise;
  }
  const start = async () => ((await own.run({ type: "satellites.setup", satelliteId: id })) as { run: SatelliteSetupRunView }).run;
  const run = (): SatelliteSetupRunView => own.setupRuns.views().find((view) => view.satelliteId === id)!;
  const satellite = () => own.registry.resolve(id)!;
  return { dir, own, id, settings, transports, calls, bundle, start, run, satellite };
}

describe("satellites.setup runs R08 over the satellite's own master with this build's bundle (R-ship)", () => {
  it("steps in order with progress, the bundle and the configuration over the supervisor's transport; ready is recorded", async () => {
    const seen: Array<SetupStep | null> = [];
    const calls: SetupOptions[] = [];
    const inner = r08Script(calls);
    let view: () => SatelliteSetupRunView | undefined = () => undefined;
    const t = await setup({
      // Each step as the window reads it (`satellites.list` runs) right after setup told it.
      setUp: (host, options) => inner(host, { ...options, onStep: (step) => { options.onStep?.(step); seen.push(view()?.step ?? null); } }),
    });
    view = t.run;
    const first = await t.start();
    expect(first).toMatchObject({ phase: "running", bundle: t.bundle.version });
    await t.own.setupRuns.settled(t.id);
    expect(seen).toEqual(STEPS);
    expect(t.transports[0]!.execs.map((text) => /echo '?(\w+)'?/.exec(text)?.[1])).toEqual(STEPS);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.bundle.version).toBe(t.bundle.version);
    expect(calls[0]!.config).toEqual({ version: 1, primary: PRIMARY, folders: [] });
    expect(t.run()).toMatchObject({ phase: "ready", step: null, bundle: t.bundle.version });
    expect(t.satellite()).toMatchObject({ state: "ready", bundle: t.bundle.version });
  });

  it("no bundle in this build: the start is refused with one clean line, nothing runs and nothing is sent", async () => {
    const t = await setup({ bundle: "missing" });
    const error = await t.start().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ContractError);
    expect((error as Error).message).toContain("no satellite bundle");
    expect((error as Error).message).not.toMatch(/[\r\n]/);
    expect(t.calls).toHaveLength(0);
    expect(t.transports[0]!.execs).toEqual([]);
    expect(t.run()).toBeUndefined();
  });

  it("a damaged bundle (tgz not matching its version): the run fails as `bundle` before anything is sent", async () => {
    const t = await setup({ bundle: "damaged" });
    await t.start();
    await t.own.setupRuns.settled(t.id);
    expect(t.run()).toMatchObject({ phase: "failed", error: { kind: "bundle" } });
    expect(t.run().error!.message).not.toMatch(/[\r\n]/);
    expect(t.calls).toHaveLength(0);
    expect(t.transports[0]!.execs).toEqual([]);
    expect(t.satellite().state).toBe("setup");
  });

  it("no live master (no supervisor yet): the run fails as `ssh`, nothing is sent", async () => {
    const t = await setup({ watch: false });
    await t.start();
    await t.own.setupRuns.settled(t.id);
    expect(t.run()).toMatchObject({ phase: "failed", error: { kind: "ssh" } });
    expect(t.calls).toHaveLength(0);
  });

  it("a master that is not live: the run fails as `ssh`, nothing is sent", async () => {
    const t = await setup();
    t.transports[0]!.masterState = "starting";
    await t.start();
    await t.own.setupRuns.settled(t.id);
    expect(t.run()).toMatchObject({ phase: "failed", error: { kind: "ssh" } });
    expect(t.calls).toHaveLength(0);
    expect(t.transports[0]!.execs).toEqual([]);
  });

  it("CS-02: the switch turned off during the run: the next remote step is refused and nothing is recorded", async () => {
    const reached = deferred();
    const go = deferred();
    const calls: SetupOptions[] = [];
    const t = await setup({ setUp: r08Script(calls, { at: "config", reached, go: go.promise }) });
    await t.start();
    await reached.promise;
    const sent = t.transports[0]!.execs.length;
    t.settings(false);
    go.resolve();
    await t.own.setupRuns.settled(t.id);
    expect(t.transports[0]!.execs.length).toBe(sent);
    expect(t.run()).toMatchObject({ phase: "failed", error: { kind: "stopped" } });
    expect(t.satellite().state).toBe("setup");
  });

  it("CS-02: the satellite removed during the run: the next remote step is refused and it is not marked set up", async () => {
    const reached = deferred();
    const go = deferred();
    const calls: SetupOptions[] = [];
    const t = await setup({ setUp: r08Script(calls, { at: "install", reached, go: go.promise }) });
    await t.start();
    await reached.promise;
    const sent = t.transports[0]!.execs.length;
    await t.own.registry.remove(t.id);
    go.resolve();
    await t.own.setupRuns.settled(t.id);
    expect(t.transports[0]!.execs.length).toBe(sent);
    expect(t.run()).toMatchObject({ phase: "failed", error: { kind: "stopped" } });
    expect(t.satellite()).toMatchObject({ state: "gone", setupAt: null });
  });

  it("an upgrade whose workers cannot be shown to be 0 (ledger rows) keeps the old service: `waiting`, nothing recorded", async () => {
    const t = await setup({ ledgerRows: () => 1 });
    await t.start();
    await t.own.setupRuns.settled(t.id);
    expect(t.run()).toMatchObject({ phase: "waiting", workers: null });
    expect(t.satellite().state).toBe("setup");
    // The restart step never ran.
    expect(t.transports[0]!.execs.some((text) => text.includes("health"))).toBe(false);
  });
});

describe("review R-ship: guards the first tests left out", () => {
  it("the runner refuses at once when the switch is off or the satellite gone: no bundle read, no transport asked, no setup", async () => {
    const asked: string[] = [];
    const setUps: SetupOptions[] = [];
    const runner = satelliteSetupRunner({
      bundleDir: null, primary: PRIMARY,
      transport: (id) => { asked.push(id); return undefined; },
      allowed: () => false,
      workersRunning: async () => 0,
      setUp: r08Script(setUps),
    });
    const t = await setup({ watch: false });
    const error = await runner(t.satellite(), () => undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SetupRunError);
    expect(error).toMatchObject({ kind: "stopped" });
    expect(asked).toEqual([]);
    expect(setUps).toHaveLength(0);
  });

  it("the wired seam reads the satellite's own link: a link that was welcomed keeps the old service (`waiting`)", async () => {
    const t = await setup({ link: { state: { kind: "waiting", until: 2, error: "lost" }, linkedAt: 1 } });
    await t.start();
    await t.own.setupRuns.settled(t.id);
    expect(t.run()).toMatchObject({ phase: "waiting", workers: null });
    expect(t.satellite().state).toBe("setup");
    // The same satellite with a link never welcomed this run: 0 workers, so the setup goes on to ready.
    const fresh = await setup({ link: { state: { kind: "off" }, linkedAt: null } });
    await fresh.start();
    await fresh.own.setupRuns.settled(fresh.id);
    expect(fresh.run()).toMatchObject({ phase: "ready" });
  });

  it("a satellite that cannot download Node (no upload hook yet): the run fails as `download` with what to do, one clean line", async () => {
    const t = await setup({ setUp: async () => { throw new InstallError("download", "Installing the pinned Node on buildbox failed: the satellite could not download the pinned Node (exit 69): curl: (6) Could not resolve host\nnodejs.org"); } });
    await t.start();
    await t.own.setupRuns.settled(t.id);
    expect(t.run()).toMatchObject({ phase: "failed", error: { kind: "download" } });
    const message = t.run().error!.message;
    expect(message).toMatch(/^buildbox could not download Node .*https:\/\/nodejs\.org.*then retry\./);
    expect(message).not.toMatch(/[\r\n]/);
    expect(t.satellite().state).toBe("setup");
  });

  it("a preflight that throws refuses the start (fail closed), one clean line, nothing runs", async () => {
    const t = await setup();
    let ran = 0;
    const runs = new SatelliteSetupRuns({
      registry: t.own.registry, switchOn: () => true, now: () => 1,
      runner: async () => { ran++; return { outcome: "ready", bundle: t.bundle.version }; },
      preflight: () => { throw new Error("EACCES\nsecret line"); },
    });
    const error = (() => { try { runs.start(t.id); return null; } catch (e) { return e as Error & { code?: string }; } })();
    expect(error).toMatchObject({ code: "unavailable" });
    expect(error!.message).not.toMatch(/[\r\n]|secret/);
    expect(ran).toBe(0);
    expect(runs.views()).toEqual([]);
  });
});

describe("workersRunningSeam: 0 only when it can be shown (CS-19 shortcut until R12)", () => {
  const status = (state: PeerLinkStatus["state"], linkedAt: number | null = null): PeerLinkStatus =>
    ({ satelliteId: "s", state, linkedAt, bundle: null, offers: NO_OFFERS });
  const seam = (deps: Partial<Parameters<typeof workersRunningSeam>[0]>) =>
    workersRunningSeam({ link: () => undefined, allowed: () => true, ...deps })("s");

  it("no link, no ledger: 0", async () => {
    await expect(seam({})).resolves.toBe(0);
    await expect(seam({ ledgerRows: () => 0 })).resolves.toBe(0);
    await expect(seam({ link: () => status({ kind: "off" }) })).resolves.toBe(0);
  });

  it("refused: a live link, a link that was welcomed, ledger rows, an unreadable ledger, the switch off or the satellite gone", async () => {
    await expect(seam({ link: () => status({ kind: "live", since: 1 }, 1) })).rejects.toThrow(/workers may be running/);
    await expect(seam({ link: () => status({ kind: "live", since: 1 }) })).rejects.toThrow(/workers may be running/);
    await expect(seam({ link: () => status({ kind: "waiting", until: 2, error: "lost" }, 1) })).rejects.toThrow(/workers may be running/);
    await expect(seam({ ledgerRows: () => 2 })).rejects.toThrow(/workers may be running/);
    await expect(seam({ ledgerRows: () => null })).rejects.toThrow(/workers may be running/);
    await expect(seam({ allowed: () => false })).rejects.toThrow(/turned off|removed/);
  });
});
