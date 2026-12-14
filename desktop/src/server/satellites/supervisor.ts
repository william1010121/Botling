// The SSH supervisor (docs/remote-server-ssh.md "SSH handling", "Reconnect backoff that does not trip host firewalls",
// "SSH_AUTH_SOCK", and the "Failure modes" rows for sleep, host keys and auth; card R05). One SshSupervisor per
// satellite owns that satellite's master (R03's SshTransport); SatelliteSupervisors holds them and notices wake.
//
// Rules this file holds, each with a test in test/unit/satellite-supervisor.test.ts:
// - Budget: at most CONNECT_BUDGET new masters (new TCP connections) per satellite in any CONNECT_WINDOW_MS, whatever
//   the backoff says. The budget is taken right before the spawn, after every await of the attempt (CS-02).
// - Backoff: full jitter on 2 s, 4 s, 8 s … capped at 5 min (an `effect` Schedule); reset only after a master stayed
//   up for a whole budget window, so a master that dies right after login keeps backing off.
// - Stop states, no retry until retry() (a user action) or a new supervisor: host key changed or unknown, Permission
//   denied, no agent, unknown alias, and a config that forks the master away (ForkAfterAuthentication, read from
//   `ssh -G` before any connection: such a master never stays ours, so every try would only spend the budget).
// - retry() never passes the budget: while the loop runs it only cuts a wait short, and the next try takes the budget
//   like any other. stop() ends this run's loop for good; a start() after it begins a new loop once the old one ended.
// - A new master starts only after the old one's process group is confirmed gone (CS-15; the transport refuses
//   otherwise, and the supervisor stops the old one first).
// - Wake (a wall-clock jump seen by a WAKE_TICK_MS tick, or the window's `satellites.wake` hint): every live master is
//   marked unverified and asked `-O check`; only a failed check retires it and goes back to the backoff loop. Wake
//   never opens a connection for a live master; a wake during a check is the same wake (CS-11).
// - R-wire: `allowed()` (the experimental switch on, the satellite not removed, botlingd not stopping) is asked right
//   before the budget is taken, after every await of the attempt (CS-02); false ends the loop ("off"), no spawn. A
//   transport with `released()` is asked before each new master whether a master an earlier run left still answers on
//   the control socket (CS-15 across a restart); one that does is a retry, never a second master.
// - SSH_AUTH_SOCK is resolved for every new master (IdentityAgent from `ssh -G`, our own env if that socket exists
//   now, `launchctl getenv`) into that master's env only; it is never kept in a field.
import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { runPromise } from "../../core/effect/runtime";
import { SshError, type MasterState } from "./ssh";
import { listHostAliases } from "./ssh-hosts";

export const BACKOFF_BASE_MS = 2_000;
export const BACKOFF_CAP_MS = 5 * 60_000;
/** At most this many new TCP connections (masters) per satellite in any CONNECT_WINDOW_MS (`ufw limit` is 6 in 30 s). */
export const CONNECT_BUDGET = 3;
export const CONNECT_WINDOW_MS = 60_000;
export const WAKE_TICK_MS = 5_000;
/** A tick that sees more than this pass since the last one: the machine slept. */
export const WAKE_JUMP_MS = 30_000;
const LAUNCHCTL = "/bin/launchctl";
const LAUNCHCTL_TIMEOUT_MS = 2_000;

/** Why a supervisor stopped trying. Each waits for retry() (the user acting on the satellite row). */
export type StopReason = "host-key" | "auth" | "no-agent" | "unknown-alias" | "fork";

export type SupervisorState =
  | { kind: "off" }
  | { kind: "connecting" }
  | { kind: "live" }
  /** After a wake: the master is asked `-O check` before it counts as live again. */
  | { kind: "unverified" }
  | { kind: "waiting"; why: "backoff" | "budget"; until: number; error?: string }
  | { kind: "stopped"; reason: StopReason; message: string };

/** The clock the supervisor runs on; tests pass a simulated one. */
export interface SupervisorClock {
  /** Wall-clock ms (Date.now): a sleep shows as a jump. */
  now(): number;
  /** Resolves after `ms`, or at once when `signal` aborts (never rejects). */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** Calls `tick` every `ms`; returns the cancel. */
  every(ms: number, tick: () => void): () => void;
}

export const systemClock: SupervisorClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, Math.max(0, ms));
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  }),
  every: (ms, tick) => {
    const timer = setInterval(tick, ms);
    timer.unref?.();
    return () => clearInterval(timer);
  },
};

/** What the supervisor needs of R03's SshTransport. */
export interface SupervisedTransport {
  readonly alias: string;
  readonly masterState: MasterState;
  resolve(): Promise<Map<string, string[]>>;
  startMaster(env: NodeJS.ProcessEnv): Promise<void>;
  check(): Promise<boolean>;
  stop(graceMs?: number): Promise<boolean>;
  /** True once no master an earlier run left answers on our control socket (R03 SshTransport.released). */
  released?(): Promise<boolean>;
}

/** Where an agent socket may come from; each is read again for every new master. */
export interface AgentSources {
  /** The process env (read, never written). */
  env: () => NodeJS.ProcessEnv;
  isSocket: (path: string) => boolean;
  /** `launchctl getenv SSH_AUTH_SOCK` (macOS); undefined when there is none. */
  launchctl: () => Promise<string | undefined>;
}

export const systemAgentSources: AgentSources = {
  env: () => process.env,
  isSocket: (path) => { try { return lstatSync(path).isSocket(); } catch { return false; } },
  launchctl: () => process.platform !== "darwin" ? Promise.resolve(undefined) : new Promise<string | undefined>((resolve) => {
    execFile(LAUNCHCTL, ["getenv", "SSH_AUTH_SOCK"], { timeout: LAUNCHCTL_TIMEOUT_MS, env: { PATH: "/usr/bin:/bin" } }, (error, stdout) => {
      const value = error ? "" : String(stdout).trim();
      resolve(value || undefined);
    });
  }),
};

/** The env for one new master, and whether it has an agent at all (to tell "no agent" from "Permission denied"). */
export interface MasterEnv {
  env: NodeJS.ProcessEnv;
  agent: "identity-agent" | "env" | "launchctl" | "none";
}

/**
 * The agent for one new master, in the design's order: an `IdentityAgent` ssh resolves itself (`ssh -G`), our own
 * SSH_AUTH_SOCK only if that socket exists now, then `launchctl getenv`. A stale socket path is never passed on.
 */
export async function masterEnv(resolved: Map<string, string[]>, sources: AgentSources): Promise<MasterEnv> {
  const { SSH_AUTH_SOCK: own, ...rest } = sources.env();
  const configured = resolved.get("identityagent")?.[0]?.trim();
  if (configured && configured.toLowerCase() !== "none" && !/^\$?\{?SSH_AUTH_SOCK\}?$/.test(configured)) return { env: rest, agent: "identity-agent" };
  if (configured?.toLowerCase() === "none") return { env: rest, agent: "none" };
  if (own && sources.isSocket(own)) return { env: { ...rest, SSH_AUTH_SOCK: own }, agent: "env" };
  const fromLaunchd = await sources.launchctl().catch(() => undefined);
  if (fromLaunchd && sources.isSocket(fromLaunchd)) return { env: { ...rest, SSH_AUTH_SOCK: fromLaunchd }, agent: "launchctl" };
  return { env: rest, agent: "none" };
}

/**
 * The stop state ssh's message (the transport's error text) names, or undefined for a failure worth retrying.
 * `aliasInConfig`: the alias is a `Host` in the user's ssh config (an unresolvable HostName of a configured alias is the
 * network, retried; an alias nobody configured that does not resolve is the user's to fix).
 */
export function stopReasonOf(error: unknown, agent: MasterEnv["agent"], aliasInConfig: boolean): StopReason | undefined {
  if (error instanceof SshError && error.kind === "alias") return "unknown-alias";
  const text = error instanceof Error ? error.message : String(error);
  if (/host key verification failed|remote host identification has changed|host key for .* has changed|no \S+ host key is known/i.test(text)) return "host-key";
  if (/could not open a connection to your authentication agent|error connecting to agent|communication with agent failed|agent refused operation/i.test(text)) return "no-agent";
  if (/permission denied/i.test(text)) return agent === "none" ? "no-agent" : "auth";
  if (!aliasInConfig && /could not resolve hostname/i.test(text)) return "unknown-alias";
  return undefined;
}

const STOP_TEXT: Record<StopReason, string> = {
  "host-key": "The satellite's host key changed or is not known; Botling never accepts a host key. Check it with ssh, then retry.",
  auth: "Permission denied by the satellite. Fix the key or the account, then retry.",
  "no-agent": "No ssh agent is running with a key for the satellite. Start or unlock the agent, then retry.",
  "unknown-alias": "The SSH alias is not in your ssh config. Add it (Host …), then retry.",
  fork: "Your ssh config sends this alias to the background after login (ForkAfterAuthentication or -f), so Botling's master would not stay its own. Turn it off for this Host, then retry.",
};

/** ssh -G prints `forkafterauthentication yes` (OpenSSH 8.7+) when the config forks after login. */
const forksAway = (resolved: Map<string, string[]>) => resolved.get("forkafterauthentication")?.some((value) => value.trim().toLowerCase() === "yes") ?? false;

/** Full jitter: a random delay in [0, min(5 min, 2 s · 2^(n-1))) for the n-th failure in a row. */
export function fullJitterBackoff(random: () => number = Math.random): Schedule.Schedule<Duration.Duration> {
  return Schedule.modifyDelay(Schedule.exponential(Duration.millis(BACKOFF_BASE_MS)), ({ duration }) => {
    const ms = Duration.toMillis(duration);
    const ceiling = Number.isFinite(ms) ? Math.min(BACKOFF_CAP_MS, ms) : BACKOFF_CAP_MS;
    const r = random();
    return Effect.succeed(Duration.millis(Math.floor((r >= 0 && r < 1 ? r : 0) * ceiling)));
  });
}

/** Steps a delay schedule one failure at a time; reset() starts it over. */
export class BackoffSteps {
  private step: ReturnType<typeof stepOf> | undefined;
  constructor(private readonly schedule: Schedule.Schedule<Duration.Duration>) {}
  reset(): void { this.step = undefined; }
  async next(now: number): Promise<number> {
    const step = await (this.step ??= stepOf(this.schedule));
    const [, delay] = await runPromise(step(now, undefined));
    const ms = Duration.toMillis(delay);
    return Number.isFinite(ms) ? Math.max(0, ms) : BACKOFF_CAP_MS;
  }
}
const stepOf = (schedule: Schedule.Schedule<Duration.Duration>) => runPromise(Schedule.toStep(schedule));

/** The sliding-window connection budget. A clock that went back counts the old starts as now (never a long stall). */
export class ConnectBudget {
  private starts: number[] = [];
  constructor(readonly limit = CONNECT_BUDGET, readonly windowMs = CONNECT_WINDOW_MS) {}
  /** 0 when a new connection may start at `now`, else the ms until one may. */
  waitMs(now: number): number {
    this.starts = this.starts.map((t) => Math.min(t, now)).filter((t) => t > now - this.windowMs);
    return this.starts.length < this.limit ? 0 : this.starts[0]! + this.windowMs - now;
  }
  /** Takes one connection at `now`; false (nothing taken) when the window is full. */
  take(now: number): boolean {
    if (this.waitMs(now) > 0) return false;
    this.starts.push(now);
    return true;
  }
}

export interface SupervisorOptions {
  /** Makes the transport (R03's SshTransport) with the supervisor's master-gone hook. */
  transport: (hooks: { onMasterGone: () => void }) => SupervisedTransport;
  clock?: SupervisorClock;
  random?: () => number;
  agent?: AgentSources;
  /** Whether the alias is a `Host` in the user's ssh config now. Default: listHostAliases(). */
  aliasInConfig?: (alias: string) => boolean;
  log?: (line: string) => void;
  onState?: (state: SupervisorState) => void;
  /** Whether a new master may start now (R-wire: the switch, the satellite still there); asked right before each spawn. */
  allowed?: () => boolean;
}

/** One start(): on until stop() or a stop state. Each loop checks its own run, so a later start() never revives it. */
type Run = { on: boolean };

type Attempt =
  | { kind: "live"; since: number; gone: Promise<void> } | { kind: "budget" } | { kind: "cancelled" } | { kind: "off" }
  | { kind: "retry"; error: string } | { kind: "stop"; reason: StopReason };

/** One satellite's master: connects, keeps it up within the budget and backoff, and stops on the stop states. */
export class SshSupervisor {
  readonly transport: SupervisedTransport;
  private readonly clock: SupervisorClock;
  private readonly agent: AgentSources;
  private readonly aliasInConfig: (alias: string) => boolean;
  private readonly backoff: BackoffSteps;
  private readonly budget = new ConnectBudget();
  private current: SupervisorState = { kind: "off" };
  private run: Run | undefined;
  private looping: Promise<void> | undefined;
  private abort = new AbortController();
  /** Resolved when the live master is gone (its own exit, a failed wake check, stop()). */
  private masterGone: (() => void) | undefined;
  private waking: Promise<void> | undefined;

  constructor(private readonly options: SupervisorOptions) {
    this.transport = options.transport({ onMasterGone: () => this.masterGone?.() });
    this.clock = options.clock ?? systemClock;
    this.agent = options.agent ?? systemAgentSources;
    this.aliasInConfig = options.aliasInConfig ?? ((alias) => listHostAliases().includes(alias));
    this.backoff = new BackoffSteps(fullJitterBackoff(options.random));
  }

  get state(): SupervisorState {
    return this.current;
  }

  private set(state: SupervisorState): void {
    this.current = state;
    this.options.log?.(`supervisor ${this.transport.alias}: ${state.kind}${"why" in state ? ` (${state.why})` : ""}${"reason" in state ? ` (${state.reason})` : ""}`);
    this.options.onState?.(state);
  }

  /**
   * Keeps a master up from now on. No-op while running or stopped (a stop state waits for retry()). After a stop() that
   * has not finished yet, the new loop begins once the old one has ended (one loop drives the transport at a time).
   */
  start(): void {
    if (this.current.kind === "stopped" || this.run?.on) return;
    const run: Run = { on: true };
    this.run = run;
    const loop: Promise<void> = (this.looping ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.loop(run))
      .finally(() => { if (this.looping === loop) this.looping = undefined; });
    this.looping = loop;
  }

  /** Resolves once no connect loop is running (after stop(), a stop state, or before start()). */
  idle(): Promise<void> {
    return this.looping ?? Promise.resolve();
  }

  /**
   * The user's action on a stop state (or a "try now"): clears it and connects, still within the budget. While the loop
   * runs it only cuts a backoff or budget wait short; the try after it takes the budget like any other.
   */
  async retry(): Promise<void> {
    if (this.run?.on) {
      if (this.current.kind === "waiting") this.wakeSleep();
      return;
    }
    await this.idle();
    if (this.current.kind === "stopped") this.set({ kind: "off" });
    this.start();
  }

  /** Ends the master and every retry. True once the old process group is confirmed gone. */
  async stop(): Promise<boolean> {
    if (this.run) this.run.on = false;
    this.run = undefined;
    const ending = this.looping;
    this.wakeSleep();
    this.masterGone?.();
    const gone = await this.stopMaster();
    await ending;
    // A start() while we stopped owns the state from here on.
    if (!this.run && this.current.kind !== "stopped") this.set({ kind: "off" });
    return gone;
  }

  /** The transport's stop(); one that throws counts as "not confirmed gone" (CS-15, fail closed), never a stuck loop. */
  private stopMaster(): Promise<boolean> {
    return this.transport.stop().catch(() => false);
  }

  /** Ends the loop's current sleep (a backoff or budget wait) now. */
  private wakeSleep(): void {
    this.abort.abort();
    this.abort = new AbortController();
  }

  /**
   * After a wake: a live master is marked unverified and asked `-O check`; a passing check leaves it as it was (no new
   * connection), a failing one retires it (group confirmed gone) and the loop reconnects within the backoff and budget.
   * Any other state is left alone. A second wake while one is checking is the same wake.
   */
  wake(): Promise<void> {
    if (this.current.kind !== "live") return this.waking ?? Promise.resolve();
    const gone = this.masterGone; // this master's, not one a later connect makes while we check
    const run = this.run;
    this.waking = (async () => {
      this.set({ kind: "unverified" });
      const ok = await this.transport.check().catch(() => false);
      // CS-02: the master may have gone, or the owner stopped us, while the check ran.
      if (this.current.kind !== "unverified" || !run?.on) return;
      if (ok && this.transport.masterState === "live") {
        this.set({ kind: "live" });
        return;
      }
      this.options.log?.(`supervisor ${this.transport.alias}: -O check failed after wake`);
      await this.stopMaster();
      gone?.();
    })().finally(() => { this.waking = undefined; });
    return this.waking;
  }

  private async loop(run: Run): Promise<void> {
    while (run.on) {
      const signal = this.abort.signal;
      const attempt = await this.attempt(run);
      if (attempt.kind === "off") {
        run.on = false;
        if (this.run === run) this.run = undefined;
        this.set({ kind: "off" });
        break;
      }
      if (!run.on || attempt.kind === "cancelled") break;
      if (attempt.kind === "stop") {
        run.on = false;
        if (this.run === run) this.run = undefined;
        this.set({ kind: "stopped", reason: attempt.reason, message: STOP_TEXT[attempt.reason] });
        break;
      }
      if (attempt.kind === "budget") {
        const now = this.clock.now();
        const wait = this.budget.waitMs(now);
        this.set({ kind: "waiting", why: "budget", until: now + wait });
        await this.clock.sleep(wait, signal);
        continue;
      }
      if (attempt.kind === "live") {
        if (this.transport.masterState !== "live") this.masterGone?.(); // it went while the attempt returned
        await attempt.gone;
        this.masterGone = undefined;
        if (!run.on) break;
        if (this.clock.now() - attempt.since >= CONNECT_WINDOW_MS) this.backoff.reset();
      }
      const now = this.clock.now();
      const delay = await this.backoff.next(now);
      if (!run.on) break;
      this.set({ kind: "waiting", why: "backoff", until: now + delay, ...(attempt.kind === "retry" ? { error: attempt.error } : {}) });
      await this.clock.sleep(delay, signal);
    }
  }

  /** One try at a new master. Every check that lets the spawn go ahead is made again after the last await (CS-02). */
  private async attempt(run: Run): Promise<Attempt> {
    this.set({ kind: "connecting" });
    const alias = this.transport.alias;
    if (this.transport.masterState !== "none") {
      // CS-15: the old group must be confirmed gone before a new master; the transport would refuse ("busy") anyway.
      if (!(await this.stopMaster())) return { kind: "retry", error: "The old ssh master's processes did not exit yet." };
    }
    // CS-15 across a restart: a master an earlier botlingd run left on our control socket goes first.
    if (this.transport.released && !(await this.transport.released().catch(() => false))) {
      return { kind: "retry", error: "An ssh master from an earlier run still answers on Botling's control socket." };
    }
    let env: MasterEnv;
    try {
      const resolved = await this.transport.resolve();
      if (forksAway(resolved)) return { kind: "stop", reason: "fork" };
      env = await masterEnv(resolved, this.agent);
    } catch (error) {
      const reason = stopReasonOf(error, "env", true);
      return reason ? { kind: "stop", reason } : { kind: "retry", error: messageOf(error) };
    }
    if (!run.on) return { kind: "cancelled" };
    if (!safeAllowed(this.options.allowed)) return { kind: "off" }; // CS-02: after the last await, before the budget
    if (this.transport.masterState !== "none") return { kind: "retry", error: "An ssh master for this satellite is already running." };
    if (!this.budget.take(this.clock.now())) return { kind: "budget" };
    try {
      await this.transport.startMaster(env.env);
    } catch (error) {
      const reason = stopReasonOf(error, env.agent, safeAliasInConfig(this.aliasInConfig, alias));
      return reason ? { kind: "stop", reason } : { kind: "retry", error: messageOf(error) };
    }
    if (!run.on) {
      await this.stopMaster();
      return { kind: "cancelled" };
    }
    const since = this.clock.now(); // when it came up, not when the loop got to wait on it
    // The master-gone hook is in place before anyone sees "live": a wake right after it captures this master's.
    const gone = new Promise<void>((resolve) => { this.masterGone = resolve; });
    this.set({ kind: "live" });
    return { kind: "live", since, gone };
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** A check that throws refuses (fail closed). Absent: allowed (a supervisor nobody gates). */
const safeAllowed = (allowed: (() => boolean) | undefined) => { if (!allowed) return true; try { return allowed() === true; } catch { return false; } };
/** A config the lister cannot read counts as "configured": an unreadable config is never a reason to stop for good. */
const safeAliasInConfig = (known: (alias: string) => boolean, alias: string) => { try { return known(alias); } catch { return true; } };

export interface SupervisorsOptions {
  clock?: SupervisorClock;
  log?: (line: string) => void;
}

/**
 * The supervisors of this primary, one per satellite, and wake detection for all of them: a WAKE_TICK_MS tick that
 * sees the wall clock jump more than WAKE_JUMP_MS, or the window's `satellites.wake` hint (its `powerMonitor` resume).
 * The tick runs only while there is a supervisor.
 */
export class SatelliteSupervisors {
  private readonly bySatellite = new Map<string, SshSupervisor>();
  private readonly clock: SupervisorClock;
  private cancelTick: (() => void) | undefined;
  private lastTick = 0;

  constructor(private readonly options: SupervisorsOptions = {}) {
    this.clock = options.clock ?? systemClock;
  }

  get(satelliteId: string): SshSupervisor | undefined {
    return this.bySatellite.get(satelliteId);
  }

  /** The satellites that have a supervisor now. */
  ids(): string[] {
    return [...this.bySatellite.keys()];
  }

  /** The satellite's supervisor, made by `make` the first time (one per satellite). */
  ensure(satelliteId: string, make: () => SshSupervisor): SshSupervisor {
    let supervisor = this.bySatellite.get(satelliteId);
    if (!supervisor) {
      supervisor = make();
      this.bySatellite.set(satelliteId, supervisor);
      this.startTick();
    }
    return supervisor;
  }

  async remove(satelliteId: string): Promise<boolean> {
    const supervisor = this.bySatellite.get(satelliteId);
    if (!supervisor) return true;
    this.bySatellite.delete(satelliteId);
    if (this.bySatellite.size === 0) this.stopTick();
    return supervisor.stop();
  }

  /** Every live master is checked (`-O check`); returns how many supervisors were told. */
  async wake(source: "clock" | "window"): Promise<number> {
    const all = [...this.bySatellite.values()];
    this.options.log?.(`satellites: wake (${source}), ${all.length} supervisor(s)`);
    await Promise.all(all.map((supervisor) => supervisor.wake()));
    return all.length;
  }

  /** Stops every supervisor; true once every old master's group is confirmed gone (CS-15). */
  async close(): Promise<boolean> {
    this.stopTick();
    const all = [...this.bySatellite.keys()];
    const gone = await Promise.all(all.map((id) => this.remove(id)));
    return gone.every(Boolean);
  }

  private startTick(): void {
    if (this.cancelTick) return;
    this.lastTick = this.clock.now();
    this.cancelTick = this.clock.every(WAKE_TICK_MS, () => {
      const now = this.clock.now();
      const jumped = now - this.lastTick > WAKE_JUMP_MS;
      this.lastTick = now;
      if (jumped) void this.wake("clock").catch((error) => this.options.log?.(`satellites: wake failed: ${messageOf(error)}`));
    });
  }

  private stopTick(): void {
    this.cancelTick?.();
    this.cancelTick = undefined;
  }
}
