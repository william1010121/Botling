// Card R-wire (design P): botlingd's satellite module starts one SSH supervisor (and, given a link factory, one peer
// link) per registry satellite while `experimentalSatellites` is on, stops them when the switch goes off or the
// satellite is removed (a master not confirmed gone is stopped again), closes them all on botlingd stop, and a master an
// earlier run left on the control socket holds back the next start's new one (CS-15). The system resume is one
// `satellites.wake`. A real server.db and settings.json in a temp folder; fake transports and a manual clock (no ssh, no
// timers); every wait is on an event, never a delay (CS-08).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { systemResumeSource } from "../../src/main-v3/main";
import { satelliteCommands, STOP_RETRIES, type SatelliteCommands } from "../../src/server/satellites";
import { wakeOnSystemResume } from "../../src/server/shell-bridge";
import { NO_OFFERS, type PeerLink } from "../../src/server/satellites/link";
import type { MasterState } from "../../src/server/satellites/ssh";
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

/** Sleeps wait until flush() (or their abort); `nextSleep()` resolves when the next one is taken. */
class ManualClock implements SupervisorClock {
  t = 1_000_000;
  private sleeps: Array<{ ms: number; done: () => void }> = [];
  private sleepWaiters: Array<() => void> = [];
  now(): number { return this.t; }
  sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      this.sleeps.push({ ms, done: resolve });
      signal.addEventListener("abort", () => resolve(), { once: true });
      for (const wake of this.sleepWaiters.splice(0)) wake();
    });
  }
  every(): () => void { return () => undefined; }
  pending(): number { return this.sleeps.length; }
  nextSleep(): Promise<void> {
    if (this.sleeps.length) return Promise.resolve();
    return new Promise((resolve) => this.sleepWaiters.push(resolve));
  }
  flush(): void {
    for (const { ms, done } of this.sleeps.splice(0)) { this.t += ms; done(); }
  }
}

class FakeTransport implements SupervisedTransport {
  masterState: MasterState = "none";
  starts = 0;
  stops = 0;
  /** stop() answers in order; empty: true. */
  stopAnswers: boolean[] = [];
  resolveGate: Promise<void> | null = null;
  resolveReached = deferred();
  started = deferred();
  releasedCalls = 0;
  releasedReached = deferred();
  /** Present only when the test gives one (R03's SshTransport has it). */
  released?: () => Promise<boolean>;
  constructor(readonly alias: string) {}
  async resolve(): Promise<Map<string, string[]>> {
    this.resolveReached.resolve();
    if (this.resolveGate) await this.resolveGate;
    return new Map([["identityagent", ["/nonexistent/agent.sock"]]]);
  }
  async startMaster(): Promise<void> {
    this.starts++;
    this.masterState = "live";
    this.started.resolve();
  }
  async check(): Promise<boolean> { return this.masterState === "live"; }
  async stop(): Promise<boolean> {
    this.stops++;
    const gone = this.stopAnswers.length ? this.stopAnswers.shift()! : true;
    if (gone) this.masterState = "none";
    return gone;
  }
}

function fakeLink(satelliteId: string) {
  const counts = { starts: 0, stops: 0, nudges: 0 };
  const link: Pick<PeerLink, "watch" | "start" | "stop" | "nudge" | "retry" | "status"> = {
    watch: () => () => undefined,
    start: () => { counts.starts++; },
    stop: async () => { counts.stops++; },
    nudge: () => { counts.nudges++; },
    retry: async () => undefined,
    status: () => ({ satelliteId, state: { kind: "off" as const }, linkedAt: null, bundle: null, offers: NO_OFFERS }),
  };
  return { link: link as PeerLink, counts };
}

async function setup(options: { on?: boolean; dir?: string; store?: ServerStore; transport?: (alias: string) => FakeTransport } = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "botling-sat-wire-"));
  if (!options.dir) dirs.push(dir);
  const settings = (on: boolean) => writeFileSync(join(dir, "settings.json"), JSON.stringify({ experimentalSatellites: on }));
  settings(options.on ?? true);
  const store = options.store ?? await openServerStore(dir, { compaction: false });
  if (!options.store) stores.push(store);
  const reader = store.openReader();
  readers.push(reader);
  const clock = new ManualClock();
  const transports: FakeTransport[] = [];
  const links: Array<ReturnType<typeof fakeLink>> = [];
  const lines: string[] = [];
  const logWaiters: Array<{ re: RegExp; done: () => void }> = [];
  const log = (line: string) => {
    lines.push(line);
    for (const waiter of [...logWaiters]) if (waiter.re.test(line)) { logWaiters.splice(logWaiters.indexOf(waiter), 1); waiter.done(); }
  };
  const own = satelliteCommands({
    dataDir: dir, store, reader: () => reader, log,
    transport: (alias) => { const t = (options.transport ?? ((a) => new FakeTransport(a)))(alias); transports.push(t); return t; },
    peerLink: (satellite) => { const made = fakeLink(satellite.id); links.push(made); return made.link; },
    supervisor: { clock, aliasInConfig: () => true, random: () => 0.5 },
  });
  opened.push(own);
  const add = async (alias: string) => ((await own.run({ type: "satellites.add", alias })) as { satellite: { id: string } }).satellite.id;
  const waitLog = (re: RegExp) => lines.some((line) => re.test(line)) ? Promise.resolve() : new Promise<void>((done) => logWaiters.push({ re, done }));
  return { dir, store, own, settings, clock, transports, links, lines, add, waitLog };
}

describe("satellite supervisors and links follow the switch and the registry (R-wire)", () => {
  it("switch on with a registry satellite: exactly one supervisor and one link, however often it reconciles", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    t.own.watch();
    await t.own.reconcile();
    await t.own.reconcile();
    await t.transports[0]!.started.promise;
    expect(t.own.supervisors.ids()).toEqual([id]);
    expect(t.transports.length).toBe(1);
    expect(t.transports[0]!.starts).toBe(1);
    expect(t.links.length).toBe(1);
    expect(t.links[0]!.counts.starts).toBe(1);
    expect(t.own.links.get(id)).toBeDefined();
  });

  it("switch off at start (a row an earlier run left): no supervisor, no link, no ssh", async () => {
    const t = await setup();
    await t.add("buildbox");
    t.settings(false);
    t.own.watch();
    await t.own.reconcile();
    expect(t.own.supervisors.ids()).toEqual([]);
    expect(t.transports.length).toBe(0);
    expect(t.links.length).toBe(0);
  });

  it("switch turned off: the supervisor and link are stopped and nothing more spawns", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    t.own.watch();
    await t.own.reconcile();
    await t.transports[0]!.started.promise;
    t.settings(false);
    await t.own.reconcile();
    expect(t.own.supervisors.ids()).toEqual([]);
    expect(t.own.links.get(id)).toBeUndefined();
    expect(t.links[0]!.counts.stops).toBe(1);
    expect(t.transports[0]!.stops).toBe(1);
    expect(t.transports[0]!.masterState).toBe("none");
    await t.own.reconcile();
    expect(t.transports.length).toBe(1);
    expect(t.transports[0]!.starts).toBe(1);
  });

  it("CS-02: the switch goes off while the attempt awaits ssh -G: no master is spawned, the supervisor is off", async () => {
    const gate = deferred();
    const t = await setup({ transport: (alias) => { const f = new FakeTransport(alias); f.resolveGate = gate.promise; return f; } });
    const id = await t.add("buildbox");
    t.own.watch();
    await t.own.reconcile();
    await t.transports[0]!.resolveReached.promise;
    t.settings(false);
    gate.resolve();
    await t.own.supervisors.get(id)!.idle();
    expect(t.transports[0]!.starts).toBe(0);
    expect(t.own.supervisors.get(id)!.state).toEqual({ kind: "off" });
  });

  it("CS-02: a satellite removed while the attempt awaits: no master is spawned", async () => {
    const gate = deferred();
    const t = await setup({ transport: (alias) => { const f = new FakeTransport(alias); f.resolveGate = gate.promise; return f; } });
    const id = await t.add("buildbox");
    t.own.watch();
    await t.own.reconcile();
    const supervisor = t.own.supervisors.get(id)!;
    await t.transports[0]!.resolveReached.promise;
    await t.own.registry.remove(id); // the row only: the supervisor's own stop has not run yet
    gate.resolve();
    await supervisor.idle();
    expect(t.transports[0]!.starts).toBe(0);
  });

  it("remove: a master not confirmed gone is stopped again (logged) until it is", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    t.own.watch();
    await t.own.reconcile();
    const transport = t.transports[0]!;
    await transport.started.promise;
    transport.stopAnswers = [false, false, true];
    await t.own.run({ type: "satellites.remove", satelliteId: id });
    expect(t.own.supervisors.ids()).toEqual([]);
    expect(t.links[0]!.counts.stops).toBe(1);
    for (let round = 0; round < 2; round++) {
      await t.clock.nextSleep();
      t.clock.flush();
    }
    await t.waitLog(/the old ssh master is gone \(try 2\)/);
    expect(transport.stops).toBe(3);
    expect(transport.masterState).toBe("none");
    expect(t.lines.filter((line) => /not confirmed gone; stopping it again/.test(line)).length).toBe(2);
    // While it was being stopped again, a reconcile made no new supervisor for the removed satellite.
    await t.own.reconcile();
    expect(t.transports.length).toBe(1);
  });

  it("switch off then on while the old master is still being stopped: no second master for it until that stop ends", async () => {
    const t = await setup();
    await t.add("buildbox");
    t.own.watch();
    await t.own.reconcile();
    const transport = t.transports[0]!;
    await transport.started.promise;
    transport.stopAnswers = [false, true];
    t.settings(false);
    await t.own.reconcile();
    await t.clock.nextSleep(); // the stop is retried later
    t.settings(true);
    await t.own.reconcile();
    expect(t.transports.length).toBe(1);
    t.clock.flush();
    await t.waitLog(/the old ssh master is gone \(try 1\)/);
    await t.own.reconcile();
    expect(t.transports.length).toBe(2);
  });

  it("botlingd stop while a stop is being retried: close() does not wait out the retry delays, and says not confirmed", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    t.own.watch();
    await t.own.reconcile();
    const transport = t.transports[0]!;
    await transport.started.promise;
    transport.stopAnswers = [false, false, false, false, false, false, false, false];
    await t.own.run({ type: "satellites.remove", satelliteId: id });
    await t.clock.nextSleep();
    expect(await t.own.close()).toBe(false); // the clock is never flushed: only the abort ends the wait
    expect(transport.stops).toBe(2);
  });

  it("botlingd stop: close() stops every supervisor and link; true once each group is confirmed gone", async () => {
    const t = await setup();
    await t.add("one");
    await t.add("two");
    t.own.watch();
    await t.own.reconcile();
    await Promise.all(t.transports.map((transport) => transport.started.promise));
    expect(await t.own.close()).toBe(true);
    expect(t.own.supervisors.ids()).toEqual([]);
    expect(t.transports.map((transport) => [transport.stops, transport.masterState])).toEqual([[1, "none"], [1, "none"]]);
    expect(t.links.map((link) => link.counts.stops)).toEqual([1, 1]);
    await t.own.reconcile(); // closed: nothing starts again
    expect(t.transports.length).toBe(2);
  });

  it("CS-15: a stop that leaves the old group alive returns false; the next start waits for it before any new master", async () => {
    const first = await setup();
    await first.add("buildbox");
    first.own.watch();
    await first.own.reconcile();
    await first.transports[0]!.started.promise;
    first.transports[0]!.stopAnswers = [false, false];
    expect(await first.own.close()).toBe(false);
    expect(first.lines.some((line) => /not confirmed gone; the next start checks its control socket first/.test(line))).toBe(true);

    // The next botlingd start, same data folder: the old master still answers on the control socket.
    const old = { alive: true };
    const next = await setup({
      dir: first.dir, store: first.store,
      transport: (alias) => {
        const f = new FakeTransport(alias);
        f.released = async () => { f.releasedCalls++; f.releasedReached.resolve(); return !old.alive; };
        return f;
      },
    });
    next.own.watch();
    await next.own.reconcile();
    const transport = next.transports[0]!;
    await transport.releasedReached.promise;
    await next.clock.nextSleep(); // the attempt went back to its backoff
    expect(transport.starts).toBe(0);
    expect(next.own.supervisors.ids().length).toBe(1);
    const state = next.own.supervisors.get(next.own.supervisors.ids()[0]!)!.state;
    expect(state).toMatchObject({ kind: "waiting", why: "backoff", error: expect.stringMatching(/earlier run still answers/) });
    old.alive = false;
    next.clock.flush();
    await transport.started.promise;
    expect(transport.starts).toBe(1);
    expect(transport.releasedCalls).toBe(2);
  });
});

describe("CS-15 within one run: a master whose stop retries ran out holds back every new master on its alias (review R-wire)", () => {
  /** Switch off with a master that never confirms gone: the first stop and all STOP_RETRIES retries fail. */
  async function exhausted() {
    const t = await setup();
    await t.add("buildbox");
    t.own.watch();
    await t.own.reconcile();
    const old = t.transports[0]!;
    await old.started.promise;
    old.stopAnswers = Array.from({ length: 1 + STOP_RETRIES }, () => false);
    t.settings(false);
    await t.own.reconcile();
    for (let round = 0; round < STOP_RETRIES; round++) {
      await t.clock.nextSleep();
      t.clock.flush();
    }
    await t.waitLog(/still not confirmed gone after its tries/);
    expect(old.stops).toBe(1 + STOP_RETRIES);
    expect(old.masterState).toBe("live");
    return { t, old };
  }

  it("switch on again: the new supervisor stops the old master first and spawns nothing until it is confirmed gone", async () => {
    const { t, old } = await exhausted();
    old.stopAnswers = [false];
    t.settings(true);
    await t.own.reconcile();
    expect(t.transports.length).toBe(2);
    const fresh = t.transports[1]!;
    await t.clock.nextSleep(); // the attempt went back to its backoff
    expect(old.stops).toBe(2 + STOP_RETRIES);
    expect(fresh.starts).toBe(0);
    const id = t.own.supervisors.ids()[0]!;
    expect(t.own.supervisors.get(id)!.state).toMatchObject({ kind: "waiting", error: expect.stringMatching(/earlier run still answers/) });
    t.clock.flush(); // old.stopAnswers is empty now: the next stop confirms it
    await fresh.started.promise;
    expect(old.stops).toBe(3 + STOP_RETRIES);
    expect(old.masterState).toBe("none");
    expect(fresh.starts).toBe(1);
    expect(t.lines.some((line) => /old ssh master for buildbox is gone; a new one may start/.test(line))).toBe(true);
  });

  it("botlingd stop: close() tries that master once more and says false while it is still not confirmed gone", async () => {
    const { t, old } = await exhausted();
    old.stopAnswers = [false];
    expect(await t.own.close()).toBe(false);
    expect(old.stops).toBe(2 + STOP_RETRIES);
  });

  it("botlingd stop: close() says true once that last try confirms it", async () => {
    const { t, old } = await exhausted();
    expect(await t.own.close()).toBe(true);
    expect(old.stops).toBe(2 + STOP_RETRIES);
    expect(old.masterState).toBe("none");
  });
});

describe("resume → satellites.wake (R-wire)", () => {
  it("each powerMonitor resume calls the listener once, after the app is ready", async () => {
    const handlers = new Map<string, () => void>();
    const ready = deferred();
    const electron = {
      app: { on: () => undefined, whenReady: () => ready.promise },
      powerMonitor: { on: (event: "shutdown" | "resume", listener: () => void) => { handlers.set(event, listener); } },
    };
    const source = systemResumeSource(electron);
    expect(source).toBeDefined();
    let wakes = 0;
    source!(() => { wakes++; });
    expect(handlers.has("resume")).toBe(false); // powerMonitor is used only once the app is ready
    ready.resolve();
    await ready.promise;
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    handlers.get("resume")!();
    expect(wakes).toBe(1);
    handlers.get("resume")!();
    expect(wakes).toBe(2);
    expect(systemResumeSource(undefined)).toBeUndefined();
  });

  it("satellites.wake tells every supervisor once", async () => {
    const t = await setup();
    await t.add("buildbox");
    t.own.watch();
    await t.own.reconcile();
    await t.transports[0]!.started.promise;
    expect(await t.own.run({ type: "satellites.wake" })).toEqual({ told: 1 });
  });

  it("botlingd start: each resume is one wake; none once botlingd is stopping; a failed wake is one clean stderr line", async () => {
    let resume: (() => void) | undefined;
    let wakes = 0;
    const failure = deferred();
    let fail = false;
    const daemon = { wakeSatellites: async () => { wakes++; if (fail) throw new Error("socket\ngone"); return 1; } };
    let stopping = false;
    const written: string[] = [];
    wakeOnSystemResume((listener) => { resume = listener; }, daemon, () => stopping, (line) => { written.push(line); failure.resolve(); });
    resume!();
    expect(wakes).toBe(1);
    fail = true;
    resume!();
    await failure.promise;
    expect(written).toEqual(["botlingd: satellites wake failed: socket gone\n"]);
    stopping = true;
    resume!();
    expect(wakes).toBe(2);
    expect(() => wakeOnSystemResume(undefined, daemon, () => false)).not.toThrow();
  });
});
