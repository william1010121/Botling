// The SSH supervisor (card R05, docs/remote-server-ssh.md "Reconnect backoff that does not trip host firewalls",
// "SSH_AUTH_SOCK"). Time is a simulated clock: every wait in these tests is for a supervisor state (an event), and the
// clock moves only when the supervisor is asleep on it (CS-08). The blocks marked "fake ssh" drive R03's real
// SshTransport against test/fixtures/satellite-ssh/fake-ssh.mjs; the others use a scripted transport.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SshError, SshTransport, type MasterState } from "../../src/server/satellites/ssh";
import {
  BACKOFF_CAP_MS, BackoffSteps, CONNECT_BUDGET, CONNECT_WINDOW_MS, ConnectBudget, SatelliteSupervisors, SshSupervisor, WAKE_TICK_MS,
  fullJitterBackoff, masterEnv, stopReasonOf, type AgentSources, type SupervisedTransport, type SupervisorClock, type SupervisorState,
} from "../../src/server/satellites/supervisor";

/** A simulated clock: sleeps and ticks run only when the test moves time. */
class TestClock implements SupervisorClock {
  t = 1_700_000_000_000;
  private timers: { id: number; at: number; fn: () => void; every?: number }[] = [];
  private nextId = 1;
  now(): number { return this.t; }
  sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((done) => {
      if (signal.aborted) return done();
      const id = this.add(this.t + Math.max(0, ms), () => done());
      signal.addEventListener("abort", () => { this.cancel(id); done(); }, { once: true });
    });
  }
  every(ms: number, tick: () => void): () => void {
    const id = this.add(this.t + ms, tick, ms);
    return () => this.cancel(id);
  }
  /** Sleeps waiting (not counting interval ticks). */
  get sleepers(): number { return this.timers.filter((x) => x.every === undefined).length; }
  /** Runs the earliest timer (moving time to it). */
  fireNext(): void {
    const next = [...this.timers].sort((a, b) => a.at - b.at || a.id - b.id)[0];
    if (!next) throw new Error("no timer to fire");
    this.t = Math.max(this.t, next.at);
    this.fire(next);
  }
  /** Moves `ms` at once, as a sleeping machine does: nothing fires on the way, then each due timer fires once. */
  jump(ms: number): void {
    this.t += ms;
    for (const due of [...this.timers].filter((x) => x.at <= this.t).sort((a, b) => a.at - b.at)) this.fire(due);
  }
  private fire(timer: { id: number; at: number; fn: () => void; every?: number }): void {
    if (timer.every === undefined) this.cancel(timer.id);
    else timer.at = this.t + timer.every;
    timer.fn();
  }
  private add(at: number, fn: () => void, every?: number): number {
    const id = this.nextId++;
    this.timers.push({ id, at, fn, ...(every === undefined ? {} : { every }) });
    return id;
  }
  private cancel(id: number): void { this.timers = this.timers.filter((x) => x.id !== id); }
}

/** States as they happen; `until` resolves on the first state (from now on) that passes `test`. */
function stateLog() {
  const seen: SupervisorState[] = [];
  let waiters: { test: (s: SupervisorState) => boolean; done: (s: SupervisorState) => void }[] = [];
  return {
    seen,
    onState: (state: SupervisorState) => {
      seen.push(state);
      const hit = waiters.filter((w) => w.test(state));
      waiters = waiters.filter((w) => !w.test(state));
      for (const w of hit) w.done(state);
    },
    until: (test: (s: SupervisorState) => boolean, what = "state") => new Promise<SupervisorState>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`no ${what}; last: ${JSON.stringify(seen.at(-1))}`)), 20_000);
      waiters.push({ test, done: (s) => { clearTimeout(timer); done(s); } });
    }),
  };
}
const asleep = (s: SupervisorState) => s.kind === "waiting";

/** A scripted transport: `master` says how each startMaster ends; records the clock time of each new master. */
class ScriptTransport implements SupervisedTransport {
  readonly alias = "buildbox";
  masterState: MasterState = "none";
  starts: number[] = [];
  envs: NodeJS.ProcessEnv[] = [];
  checks = 0;
  stops = 0;
  checkAnswer = true;
  stopConfirms = true;
  resolveGate: Promise<void> | undefined;
  /** Holds startMaster after its spawn, as a master that has not answered `-O check` yet. */
  startGate: Promise<void> | undefined;
  /** Told when startMaster has spawned (before startGate). */
  onSpawn: () => void = () => undefined;
  /** stop() throws (a transport fault); the supervisor must count it as "not confirmed gone". */
  stopThrows = false;
  config = new Map<string, string[]>();
  master: () => void = () => { throw new SshError("exit", "ssh to buildbox failed: ssh: connect to host buildbox port 22: Connection refused"); };
  constructor(readonly clock: TestClock, readonly hooks: { onMasterGone: () => void }) {}
  async resolve() { await this.resolveGate; return this.config; }
  async startMaster(env: NodeJS.ProcessEnv) {
    if (this.masterState !== "none") throw new SshError("busy", "busy");
    this.starts.push(this.clock.now());
    this.envs.push(env);
    this.onSpawn();
    await this.startGate;
    this.master();
    this.masterState = "live";
  }
  async check() { this.checks++; return this.checkAnswer; }
  async stop() {
    this.stops++;
    if (this.stopThrows) throw new Error("transport fault");
    if (this.masterState === "none") return true;
    if (!this.stopConfirms) { this.masterState = "retiring"; return false; }
    this.masterState = "none";
    this.hooks.onMasterGone();
    return true;
  }
  /** The master died by itself (network, ServerAlive). */
  die() { this.masterState = "none"; this.hooks.onMasterGone(); }
}

const noAgent: AgentSources = { env: () => ({ PATH: "/usr/bin" }), isSocket: () => false, launchctl: async () => undefined };
const withAgent: AgentSources = { env: () => ({ SSH_AUTH_SOCK: "/run/agent.sock" }), isSocket: (p) => p === "/run/agent.sock", launchctl: async () => undefined };

function scripted(opts: { random?: () => number; aliasInConfig?: boolean; agent?: AgentSources } = {}) {
  const clock = new TestClock();
  const log = stateLog();
  let transport!: ScriptTransport;
  const supervisor = new SshSupervisor({
    transport: (hooks) => (transport = new ScriptTransport(clock, hooks)),
    clock, random: opts.random ?? (() => 0), agent: opts.agent ?? noAgent, aliasInConfig: () => opts.aliasInConfig ?? true, onState: log.onState,
  });
  return { clock, log, supervisor, transport };
}

/**
 * Most waits a 10-minute zero-backoff loop may take (about 4 a minute: 3 failed connects, then the budget wait). Without
 * a brake the simulated clock never moves; the cap fails the test fast instead of spinning until the runner's timeout.
 */
const STEP_CAP = 200;

/** The most connects in any CONNECT_WINDOW_MS window. */
const busiestWindow = (starts: number[]) => Math.max(0, ...starts.map((t) => starts.filter((u) => u >= t && u < t + CONNECT_WINDOW_MS).length));

const supervisors: SshSupervisor[] = [];
afterEach(async () => {
  for (const s of supervisors.splice(0)) await s.stop().catch(() => undefined);
});

describe("backoff (full jitter, effect Schedule) and the connection budget", () => {
  it("delays are random in [0, min(5 min, 2 s · 2^(n-1))) and reset starts over", async () => {
    const top = new BackoffSteps(fullJitterBackoff(() => 0.999999));
    const seen: number[] = [];
    for (let i = 0; i < 12; i++) seen.push(await top.next(i));
    expect(seen.slice(0, 9).map((ms) => Math.round(ms / 1000))).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 300]);
    expect(Math.max(...seen)).toBeLessThan(BACKOFF_CAP_MS);
    top.reset();
    expect(Math.round((await top.next(0)) / 1000)).toBe(2);
    const half = new BackoffSteps(fullJitterBackoff(() => 0.5));
    expect([await half.next(0), await half.next(0), await half.next(0)]).toEqual([1000, 2000, 4000]);
    const none = new BackoffSteps(fullJitterBackoff(() => 0));
    expect(await none.next(0)).toBe(0);
    // A random source out of range counts as 0, never a delay past the cap.
    expect(await new BackoffSteps(fullJitterBackoff(() => 7)).next(0)).toBe(0);
    expect(BACKOFF_CAP_MS).toBe(300_000);
  });

  it("the budget allows 3 in any 60 s and a clock set back never stalls it", () => {
    const budget = new ConnectBudget();
    expect([budget.take(0), budget.take(1), budget.take(2), budget.take(3)]).toEqual([true, true, true, false]);
    expect(budget.waitMs(30_000)).toBe(30_000);
    expect(budget.take(59_999)).toBe(false);
    expect(budget.take(60_000)).toBe(true);
    const back = new ConnectBudget();
    for (let i = 0; i < CONNECT_BUDGET; i++) back.take(10_000_000);
    expect(back.waitMs(5_000)).toBe(CONNECT_WINDOW_MS); // the clock went back an hour: one window, not an hour
  });

  it("a master that always fails: 10 simulated minutes never show more than 3 connects in any 60 s (zero backoff, worst case)", async () => {
    for (let round = 0; round < 10; round++) {
      const { clock, log, supervisor, transport } = scripted({ random: () => 0 });
      supervisors.push(supervisor);
      const end = clock.now() + 10 * 60_000;
      let sleeping = log.until(asleep, "sleep");
      supervisor.start();
      for (let steps = 0; clock.now() < end; steps++) {
        if (steps > STEP_CAP) throw new Error("the simulated clock does not move: nothing brakes the connects");
        await sleeping;
        sleeping = log.until(asleep, "sleep");
        clock.fireNext();
      }
      expect(busiestWindow(transport.starts)).toBe(CONNECT_BUDGET);
      expect(transport.starts.length).toBeGreaterThanOrEqual(30); // the budget is the only brake here, and it is reached
      expect(transport.starts.length).toBeLessThanOrEqual(33);
      expect(log.seen.some((s) => s.kind === "waiting" && s.why === "budget")).toBe(true);
      await supervisor.stop();
    }
  });

  it("with real jitter the backoff grows to the 5 min cap and the budget still holds", async () => {
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const { clock, log, supervisor, transport } = scripted({ random });
    supervisors.push(supervisor);
    const end = clock.now() + 60 * 60_000;
    let sleeping = log.until(asleep);
    supervisor.start();
    while (clock.now() < end) {
      const state = await sleeping;
      if (state.kind === "waiting" && state.why === "backoff") expect(state.until - clock.now()).toBeLessThan(BACKOFF_CAP_MS);
      sleeping = log.until(asleep);
      clock.fireNext();
    }
    expect(busiestWindow(transport.starts)).toBeLessThanOrEqual(CONNECT_BUDGET);
    expect(transport.starts.length).toBeLessThan(40); // an hour at up to 5 min apart
    const gaps = transport.starts.slice(1).map((t, i) => t - transport.starts[i]!);
    expect(Math.max(...gaps)).toBeGreaterThan(60_000);
  });
});

describe("a master that dies right after login", () => {
  it("keeps backing off (no reset) until one stays up a whole budget window", async () => {
    const { clock, log, supervisor, transport } = scripted({ random: () => 0.999999 });
    supervisors.push(supervisor);
    transport.master = () => undefined;
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      if (i === 0) {
        const live = log.until((s) => s.kind === "live");
        supervisor.start();
        await live;
      }
      while (supervisor.state.kind !== "live") { // through the backoff sleep, and a budget wait when the window is full
        const next = log.until((s) => s.kind === "live" || s.kind === "waiting");
        clock.fireNext();
        await next;
      }
      if (i === 3) clock.jump(CONNECT_WINDOW_MS); // this one stays up a minute
      const sleeping = log.until(asleep);
      transport.die();
      const state = await sleeping;
      if (state.kind === "waiting") delays.push(Math.round((state.until - clock.now()) / 1000));
    }
    expect(delays).toEqual([2, 4, 8, 2]);
    expect(busiestWindow(transport.starts)).toBeLessThanOrEqual(CONNECT_BUDGET);
  });

  it("a master gone before the supervisor waits on it is noticed at once", async () => {
    const { clock, log, supervisor, transport } = scripted();
    supervisors.push(supervisor);
    transport.master = () => { queueMicrotask(() => transport.die()); }; // exits as startMaster returns
    const sleeping = log.until((s) => s.kind === "waiting" && s.why === "backoff");
    supervisor.start();
    await sleeping;
    expect(log.seen.map((s) => s.kind)).toEqual(["connecting", "live", "waiting"]);
    expect(clock.sleepers).toBe(1);
  });
});

describe("stop states: no retry until the user acts", () => {
  const cases: [string, string, "env" | "none", boolean, string][] = [
    ["host key changed", "@@@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@@@ Host key verification failed.", "env", true, "host-key"],
    ["unknown host key", "No ED25519 host key is known for buildbox and you have requested strict checking. Host key verification failed.", "env", true, "host-key"],
    ["Permission denied with an agent", "tester@buildbox: Permission denied (publickey).", "env", true, "auth"],
    ["Permission denied with no agent", "tester@buildbox: Permission denied (publickey).", "none", true, "no-agent"],
    ["agent unreachable", "Error connecting to agent: No such file or directory", "env", true, "no-agent"],
    ["unknown alias", "ssh: Could not resolve hostname buildbox: nodename nor servname provided, or not known", "env", false, "unknown-alias"],
  ];

  it.each(cases)("%s → %s", (_name, text, agent, inConfig, reason) => {
    expect(stopReasonOf(new SshError("exit", `ssh to buildbox failed: ${text}`), agent, inConfig)).toBe(reason);
  });

  it("network failures are retried: refused, timeout, and a configured alias whose name does not resolve now", () => {
    expect(stopReasonOf(new SshError("exit", "ssh: connect to host x port 22: Connection refused"), "env", true)).toBeUndefined();
    expect(stopReasonOf(new SshError("timeout", "ssh to x did not come up within 30 s."), "env", true)).toBeUndefined();
    expect(stopReasonOf(new SshError("exit", "ssh: Could not resolve hostname box.lan: Temporary failure in name resolution"), "env", true)).toBeUndefined();
    expect(stopReasonOf(new SshError("alias", "Not a usable ssh host alias"), "env", true)).toBe("unknown-alias");
    // Review R05: R03's transport refusals are retried (within the backoff and budget), never a stop state.
    expect(stopReasonOf(new SshError("busy", "The ssh master for buildbox is retiring."), "env", true)).toBeUndefined();
    expect(stopReasonOf(new SshError("busy", "The ssh master for buildbox is still exiting."), "none", false)).toBeUndefined();
    expect(stopReasonOf(new SshError("exit", "The ssh master for buildbox was stopped while it started."), "env", true)).toBeUndefined();
  });

  it("review R05: a config that forks the master away (ForkAfterAuthentication) stops before any connection", async () => {
    const { clock, log, supervisor, transport } = scripted();
    supervisors.push(supervisor);
    transport.master = () => undefined;
    transport.config = new Map([["forkafterauthentication", ["yes"]]]);
    const stopped = log.until((s) => s.kind === "stopped");
    supervisor.start();
    expect(await stopped).toMatchObject({ kind: "stopped", reason: "fork", message: expect.stringMatching(/ForkAfterAuthentication/) });
    expect(transport.starts).toEqual([]);
    expect(clock.sleepers).toBe(0);
    transport.config = new Map([["forkafterauthentication", ["no"]]]);
    const live = log.until((s) => s.kind === "live");
    await supervisor.retry();
    await live;
    expect(transport.starts).toHaveLength(1);
  });

  it.each([
    ["host-key", "Host key verification failed.", true],
    ["auth", "tester@buildbox: Permission denied (publickey).", true],
    ["unknown-alias", "ssh: Could not resolve hostname buildbox: Name or service not known", false],
  ] as const)("%s stops: no timer, no second connect for 10 simulated minutes; retry() connects once more", async (reason, text, inConfig) => {
    const { clock, log, supervisor, transport } = scripted({ aliasInConfig: inConfig, agent: withAgent });
    supervisors.push(supervisor);
    transport.master = () => { throw new SshError("exit", `ssh to buildbox failed: ${text}`); };
    const stopped = log.until((s) => s.kind === "stopped");
    supervisor.start();
    expect(await stopped).toMatchObject({ kind: "stopped", reason });
    expect(clock.sleepers).toBe(0);
    clock.jump(10 * 60_000);
    supervisor.start(); // a start that is not the user's action does not clear a stop state
    await supervisor.idle();
    expect(transport.starts).toHaveLength(1);
    expect(supervisor.state.kind).toBe("stopped");
    transport.master = () => undefined;
    const live = log.until((s) => s.kind === "live");
    void supervisor.retry();
    await live;
    expect(transport.starts).toHaveLength(2);
  });

  it("no agent: Permission denied while no agent socket was found", async () => {
    const { log, supervisor, transport } = scripted();
    supervisors.push(supervisor);
    transport.master = () => { throw new SshError("exit", "ssh to buildbox failed: tester@buildbox: Permission denied (publickey)."); };
    const stopped = log.until((s) => s.kind === "stopped");
    supervisor.start();
    expect(await stopped).toMatchObject({ reason: "no-agent" });
  });
});

describe("the checks before a new master are made again after their awaits (CS-02, CS-15)", () => {
  it("stop() during the ssh -G lookup: no master is started", async () => {
    const { log, supervisor, transport } = scripted();
    let open!: () => void;
    transport.resolveGate = new Promise((r) => { open = r; });
    const connecting = log.until((s) => s.kind === "connecting");
    supervisor.start();
    await connecting;
    const off = supervisor.stop();
    open();
    await off; // stop() returns once the connect loop has ended
    expect(transport.starts).toEqual([]);
    expect(supervisor.state.kind).toBe("off");
  });

  it("review R05: stop() while startMaster is still starting: the master that comes up is stopped, nothing stays live", async () => {
    const { log, supervisor, transport } = scripted();
    transport.master = () => undefined;
    let open!: () => void;
    transport.startGate = new Promise((r) => { open = r; });
    const spawned = new Promise<void>((r) => { transport.onSpawn = r; });
    supervisor.start();
    await spawned;
    const off = supervisor.stop();
    open();
    expect(await off).toBe(true);
    expect(transport.masterState).toBe("none");
    expect(supervisor.state.kind).toBe("off");
    expect(log.seen.map((s) => s.kind)).not.toContain("live");
  });

  it("review R05: stop() and at once start(): stop() resolves, the old loop ends, one new loop connects", async () => {
    const { clock, log, supervisor, transport } = scripted({ random: () => 0.999999 });
    supervisors.push(supervisor);
    transport.master = () => undefined;
    let live = log.until((s) => s.kind === "live");
    supervisor.start();
    supervisor.start(); // a second start() while running is the same run
    await live;
    // "live" is told before the loop gets to `await attempt.gone`; once every microtask has run (setImmediate comes only
    // after them, no timer) the old loop is parked there, so stop() below reaches the check after it (mutant s31).
    await new Promise<void>((resolve) => setImmediate(resolve));
    live = log.until((s) => s.kind === "live");
    const mark = log.seen.length;
    const off = supervisor.stop();
    supervisor.start();
    expect(await off).toBe(true);
    await live;
    expect(transport.starts).toHaveLength(2);
    expect(log.seen.slice(mark).map((s) => s.kind)).toEqual(["connecting", "live"]); // stop() did not write "off" over the new run
    expect(supervisor.state.kind).toBe("live");
    // The old loop ended at the check right after `await attempt.gone`, without taking a backoff step: the new loop's
    // first failure waits the first step (about 2 s; a step taken by the old loop would make it about 4 s).
    const sleeping = log.until(asleep);
    transport.die();
    const waiting = await sleeping;
    expect(waiting.kind === "waiting" && Math.round((waiting.until - clock.now()) / 1000)).toBe(2);
  });

  it("review R05: retry() while the loop runs only cuts a wait short; 10 presses in a row never pass the budget", async () => {
    const { clock, log, supervisor, transport } = scripted({ random: () => 0.999999 });
    supervisors.push(supervisor);
    let sleeping = log.until(asleep);
    supervisor.start();
    await sleeping;
    const t0 = clock.now();
    for (let i = 0; i < 10; i++) {
      sleeping = log.until(asleep, `wait after press ${i}`);
      await supervisor.retry(); // returns at once: it never waits for the running loop to end
      await sleeping;
    }
    expect(clock.now()).toBe(t0); // every try came from a press, none from a timer
    expect(transport.starts).toHaveLength(CONNECT_BUDGET);
    expect(log.seen.some((s) => s.kind === "waiting" && s.why === "budget")).toBe(true);
    transport.master = () => undefined;
    const live = log.until((s) => s.kind === "live");
    clock.jump(CONNECT_WINDOW_MS);
    await live;
    await supervisor.retry(); // a press while live does nothing
    expect(transport.starts).toHaveLength(CONNECT_BUDGET + 1);
    expect(supervisor.state.kind).toBe("live");
  });

  it("an old master whose group is not confirmed gone blocks the new one; it starts once the group is gone", async () => {
    const { clock, log, supervisor, transport } = scripted();
    supervisors.push(supervisor);
    transport.master = () => undefined;
    const live = log.until((s) => s.kind === "live");
    supervisor.start();
    await live;
    transport.stopConfirms = false;
    transport.masterState = "retiring"; // the master exited, its group lingers
    const sleeping = log.until(asleep);
    transport.hooks.onMasterGone();
    await sleeping;
    const blocked = log.until((s) => s.kind === "waiting" && /did not exit/.test(s.error ?? ""));
    clock.fireNext();
    await blocked;
    expect(transport.starts).toHaveLength(1);
    transport.stopConfirms = true;
    const again = log.until((s) => s.kind === "live");
    clock.fireNext();
    await again;
    expect(transport.starts).toHaveLength(2);
  });
});

describe("wake", () => {
  function fleet() {
    const clock = new TestClock();
    const all = new SatelliteSupervisors({ clock });
    const log = stateLog();
    let transport!: ScriptTransport;
    const supervisor = all.ensure("s1", () => new SshSupervisor({
      transport: (hooks) => (transport = new ScriptTransport(clock, hooks)), clock, random: () => 0, agent: noAgent, aliasInConfig: () => true, onState: log.onState,
    }));
    transport.master = () => undefined;
    return { clock, all, log, supervisor, transport };
  }

  it("a clock jump with a live master checks it and opens no new connection; ticks without a jump check nothing", async () => {
    for (let round = 0; round < 10; round++) {
      const { clock, all, log, supervisor, transport } = fleet();
      const live = log.until((s) => s.kind === "live");
      supervisor.start();
      await live;
      for (let i = 0; i < 6; i++) clock.fireNext(); // 30 s of 5 s ticks
      expect(transport.checks).toBe(0);
      const checked = log.until((s) => s.kind === "live");
      clock.jump(45 * 60_000);
      await checked;
      expect(log.seen.slice(-2).map((s) => s.kind)).toEqual(["unverified", "live"]);
      expect(transport.checks).toBe(1);
      expect(transport.starts).toHaveLength(1);
      await all.close();
    }
  });

  it("the window hint and the clock tick together check once (the same wake)", async () => {
    const { clock, all, log, supervisor, transport } = fleet();
    supervisors.push(supervisor);
    const live = log.until((s) => s.kind === "live");
    supervisor.start();
    await live;
    const back = log.until((s) => s.kind === "live");
    clock.jump(10 * 60_000);
    const told = await all.wake("window");
    await back;
    expect(told).toBe(1);
    expect(transport.checks).toBe(1);
    expect(transport.starts).toHaveLength(1);
    await all.close();
  });

  it("a failed check retires the master (group gone first) and reconnects within the backoff", async () => {
    const { clock, all, log, supervisor, transport } = fleet();
    const live = log.until((s) => s.kind === "live");
    supervisor.start();
    await live;
    transport.checkAnswer = false;
    const sleeping = log.until(asleep);
    await all.wake("window");
    await sleeping;
    expect(transport.stops).toBe(1);
    expect(transport.masterState).toBe("none");
    const again = log.until((s) => s.kind === "live");
    clock.fireNext();
    await again;
    expect(transport.starts).toHaveLength(2);
    await all.close();
  });

  it("review R05: a transport stop() that throws after a failed check counts as not gone: back to the loop, no stuck wake", async () => {
    const { clock, all, log, supervisor, transport } = fleet();
    const live = log.until((s) => s.kind === "live");
    supervisor.start();
    await live;
    transport.checkAnswer = false;
    transport.stopThrows = true;
    const sleeping = log.until(asleep);
    clock.jump(10 * 60_000); // the clock tick's wake
    await sleeping;
    expect(transport.starts).toHaveLength(1);
    const blocked = log.until((s) => s.kind === "waiting" && /did not exit/.test(s.error ?? ""));
    clock.fireNext();
    await blocked; // CS-15: still no second master while stop() cannot confirm the first one gone
    expect(transport.starts).toHaveLength(1);
    transport.stopThrows = false;
    const again = log.until((s) => s.kind === "live");
    clock.fireNext();
    await again;
    expect(transport.starts).toHaveLength(2);
    await all.close();
  });

  it("wake leaves a stop state and a backoff wait alone; the tick runs only while there is a supervisor", async () => {
    const { clock, all, log, supervisor, transport } = fleet();
    transport.master = () => { throw new SshError("exit", "ssh: connect to host x port 22: Connection refused"); };
    const sleeping = log.until(asleep);
    supervisor.start();
    await sleeping;
    await all.wake("window");
    expect(transport.checks).toBe(0);
    expect(transport.starts).toHaveLength(1);
    await all.remove("s1");
    expect(clock.sleepers).toBe(0);
    expect(() => clock.fireNext()).toThrow(/no timer/); // the 5 s tick is gone with the last supervisor
    expect(WAKE_TICK_MS).toBe(5_000);
  });
});

describe("SSH_AUTH_SOCK is resolved for each new master and never kept", () => {
  let dir: string;
  const servers: net.Server[] = [];
  beforeEach(() => { dir = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "r05a-")); });
  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
    rmSync(dir, { recursive: true, force: true });
  });
  const listen = async (path: string) => {
    const server = net.createServer();
    servers.push(server);
    await new Promise<void>((r) => server.listen(path, r));
  };
  const real = (env: NodeJS.ProcessEnv, launchctl?: string): AgentSources => ({
    env: () => env, isSocket: (p) => { try { return lstatSync(p).isSocket(); } catch { return false; } }, launchctl: async () => launchctl,
  });

  it("the order: IdentityAgent (ssh's own), our env socket if it exists, launchctl; a stale socket is not passed", async () => {
    const sock = join(dir, "a.sock");
    await listen(sock);
    const none = new Map<string, string[]>();
    expect(await masterEnv(new Map([["identityagent", ["~/.1password/agent.sock"]]]), real({ SSH_AUTH_SOCK: sock, HOME: "/h" })))
      .toEqual({ env: { HOME: "/h" }, agent: "identity-agent" });
    expect(await masterEnv(new Map([["identityagent", ["SSH_AUTH_SOCK"]]]), real({ SSH_AUTH_SOCK: sock }))).toEqual({ env: { SSH_AUTH_SOCK: sock }, agent: "env" });
    expect(await masterEnv(none, real({ SSH_AUTH_SOCK: sock }))).toEqual({ env: { SSH_AUTH_SOCK: sock }, agent: "env" });
    expect(await masterEnv(none, real({ SSH_AUTH_SOCK: join(dir, "gone.sock"), HOME: "/h" }))).toEqual({ env: { HOME: "/h" }, agent: "none" });
    expect(await masterEnv(none, real({ SSH_AUTH_SOCK: join(dir, "gone.sock") }, sock))).toEqual({ env: { SSH_AUTH_SOCK: sock }, agent: "launchctl" });
    expect(await masterEnv(none, real({}, join(dir, "gone.sock")))).toEqual({ env: {}, agent: "none" });
    expect(await masterEnv(new Map([["identityagent", ["none"]]]), real({ SSH_AUTH_SOCK: sock }))).toEqual({ env: {}, agent: "none" });
    writeFileSync(join(dir, "plain"), "");
    expect(await masterEnv(none, real({ SSH_AUTH_SOCK: join(dir, "plain") }))).toEqual({ env: {}, agent: "none" });
  });

  it("each new master resolves again: the socket of the last master is not reused once it is gone", async () => {
    const sock = join(dir, "b.sock");
    await listen(sock);
    const env: NodeJS.ProcessEnv = { SSH_AUTH_SOCK: sock };
    const clock = new TestClock();
    const log = stateLog();
    let transport!: ScriptTransport;
    const supervisor = new SshSupervisor({
      transport: (hooks) => (transport = new ScriptTransport(clock, hooks)), clock, random: () => 0, agent: real(env), aliasInConfig: () => true, onState: log.onState,
    });
    supervisors.push(supervisor);
    transport.master = () => undefined;
    let live = log.until((s) => s.kind === "live");
    supervisor.start();
    await live;
    expect(transport.envs[0]!.SSH_AUTH_SOCK).toBe(sock);
    await new Promise((r) => servers.pop()!.close(r)); // the agent quits; its socket file goes
    rmSync(sock, { force: true });
    const sleeping = log.until(asleep);
    transport.die();
    await sleeping;
    live = log.until((s) => s.kind === "live");
    clock.fireNext();
    await live;
    expect(transport.envs[1]!.SSH_AUTH_SOCK).toBeUndefined();
    expect(transport.envs[1]).not.toHaveProperty("SSH_AUTH_SOCK");
  });
});

describe("fake ssh: R03's transport under the supervisor", () => {
  const FAKE = resolve(__dirname, "../fixtures/satellite-ssh/fake-ssh.mjs");
  let root: string;
  let dataDir: string;
  let ssh: string;
  let argvLog: string;
  let envLog: string;
  const saved = { ...process.env };

  beforeEach(() => {
    root = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "r05-"));
    dataDir = join(root, "d");
    mkdirSync(dataDir);
    argvLog = join(root, "argv.log");
    envLog = join(root, "env.log");
    ssh = join(root, "ssh");
    writeFileSync(ssh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
    process.env.FAKE_SSH_LOG = argvLog;
    process.env.FAKE_SSH_ENV_LOG = envLog;
    process.env.FAKE_SSH_HOME = root;
  });
  afterEach(async () => {
    for (const s of supervisors.splice(0)) await s.stop().catch(() => undefined);
    for (const key of Object.keys(process.env)) if (key.startsWith("FAKE_SSH_")) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });

  const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []);
  const masters = () => lines(argvLog).map((l) => JSON.parse(l) as string[]).filter((argv) => argv.includes("-N"));
  /** The fake ssh needs our FAKE_SSH_* env; SSH_AUTH_SOCK is dropped unless a test's socket says otherwise. */
  const procAgent: AgentSources = { env: () => process.env, isSocket: () => false, launchctl: async () => undefined };
  const checks = () => lines(argvLog).map((l) => JSON.parse(l) as string[]).filter((argv) => argv.includes("-O") && argv.includes("check"));

  function real(clock: TestClock, agent: AgentSources = procAgent) {
    const log = stateLog();
    const starts: number[] = [];
    const supervisor = new SshSupervisor({
      transport: (hooks) => {
        const t = new SshTransport({ alias: "buildbox", dataDir, ssh, onMasterGone: hooks.onMasterGone });
        const start = t.startMaster.bind(t);
        t.startMaster = (env) => { starts.push(clock.now()); return start(env); };
        return t;
      },
      clock, random: () => 0, agent, aliasInConfig: () => true, onState: log.onState,
    });
    supervisors.push(supervisor);
    return { log, supervisor, starts };
  }

  it("an ssh that always fails: 10 simulated minutes, at most 3 masters in any 60 s, each one logged by ssh", async () => {
    process.env.FAKE_SSH_MASTER_STDERR = "ssh: connect to host buildbox.example port 22: Connection refused";
    const clock = new TestClock();
    const { log, supervisor, starts } = real(clock);
    const end = clock.now() + 10 * 60_000;
    let sleeping = log.until(asleep);
    supervisor.start();
    for (let steps = 0; clock.now() < end; steps++) {
      if (steps > STEP_CAP) throw new Error("the simulated clock does not move: nothing brakes the connects");
      await sleeping;
      sleeping = log.until(asleep);
      clock.fireNext();
    }
    await sleeping;
    expect(busiestWindow(starts)).toBe(CONNECT_BUDGET);
    expect(masters()).toHaveLength(starts.length);
    expect(starts.length).toBeLessThanOrEqual(33);
  }, 120_000);

  it.each([
    ["host-key", { FAKE_SSH_MASTER: "hostkey" }],
    ["auth", { FAKE_SSH_MASTER_STDERR: "tester@buildbox.example: Permission denied (publickey)." }],
  ] as const)("%s from ssh stops after one master", async (reason, knobs) => {
    Object.assign(process.env, knobs);
    const clock = new TestClock();
    const sock = join(root, "agent.sock");
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(sock, r));
    try {
      const { log, supervisor } = real(clock, { env: () => ({ ...process.env, SSH_AUTH_SOCK: sock }), isSocket: (p) => p === sock, launchctl: async () => undefined });
      process.env.FAKE_SSH_NO_IDENTITY_AGENT = "1";
      const stopped = log.until((s) => s.kind === "stopped");
      supervisor.start();
      expect(await stopped).toMatchObject({ reason });
      expect(clock.sleepers).toBe(0);
      expect(masters()).toHaveLength(1);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("a stale SSH_AUTH_SOCK in the process env is not passed to the master", async () => {
    process.env.FAKE_SSH_NO_IDENTITY_AGENT = "1";
    const clock = new TestClock();
    const stale = join(root, "gone-agent.sock");
    const { log, supervisor } = real(clock, { env: () => ({ ...process.env, SSH_AUTH_SOCK: stale }), isSocket: () => false, launchctl: async () => undefined });
    const live = log.until((s) => s.kind === "live");
    supervisor.start();
    await live;
    expect(lines(envLog)).toEqual(["-"]);
  });

  it("review R05 (R03 finding 5): stop() while the master's first -O check runs: startMaster fails, the master never counts as live", async () => {
    const t = new SshTransport({ alias: "buildbox", dataDir, ssh });
    const check = t.check.bind(t);
    let stopping: Promise<boolean> | undefined;
    const states: string[] = [];
    t.check = async () => {
      const ok = await check();
      if (!stopping && t.masterState === "starting") stopping = t.stop(); // the owner stops it while the check was out
      states.push(t.masterState);
      return ok;
    };
    await expect(t.startMaster(process.env)).rejects.toThrow(/stopped while it started|failed/);
    expect(await stopping).toBe(true);
    expect(t.masterState).toBe("none");
    expect(states).not.toContain("live");
    expect(masters()).toHaveLength(1);
  });

  it("a wake with a live master runs -O check and opens no new connection", async () => {
    const clock = new TestClock();
    const all = new SatelliteSupervisors({ clock });
    const log = stateLog();
    const supervisor = all.ensure("s1", () => new SshSupervisor({
      transport: (hooks) => new SshTransport({ alias: "buildbox", dataDir, ssh, onMasterGone: hooks.onMasterGone }), clock, random: () => 0, agent: procAgent,
      aliasInConfig: () => true, onState: log.onState,
    }));
    const live = log.until((s) => s.kind === "live");
    supervisor.start();
    await live;
    const before = checks().length;
    const back = log.until((s) => s.kind === "live");
    clock.jump(30 * 60_000);
    await back;
    expect(checks().length).toBe(before + 1);
    expect(masters()).toHaveLength(1);
    await all.close();
    expect(supervisor.state.kind).toBe("off");
  });
});
