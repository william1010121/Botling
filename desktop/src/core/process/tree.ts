// Starting a program and later ending it together with everything it started.
//
// An agent CLI starts its own children (tool commands, MCP servers, background subagents). Killing
// only the CLI leaves those running, unseen and still spending, so "stop" must end the whole tree.
// Each OS does that differently, so the core only talks to this interface.
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { runPromise } from "../effect/runtime";
import { groupAlive } from "./kill-tree";
import { MARK_ENV, sweepMark } from "./leftovers";

export interface TerminateResult {
  /** Process ids that were signalled (the leader's group or tree). */
  killed: number[];
  /** The tree did not end within the grace period and was force-killed. */
  forced: boolean;
  /** Still alive after the force-kill (not confirmed gone): a caller must not take this as the process's exit. */
  alive?: boolean;
}

export interface ManagedProcess {
  readonly pid: number;
  readonly child: ChildProcessWithoutNullStreams;
  /**
   * Ends the whole tree: politely first, forcefully after `graceMs`. A call while one is under way shares it; one that
   * left the tree alive is not kept, so the next call signals again.
   */
  terminate(options?: { graceMs?: number }): Promise<TerminateResult>;
  /** Whether the whole tree is gone, checked now: its leader exited and nothing of its group lives on. */
  gone?(): boolean;
}

/** A process tree the app must see gone before it reuses what it held (a worker's head, an editor's process). */
export interface TreeHandle {
  terminate(graceMs?: number): Promise<TerminateResult>;
  /** Checked now (absent: only the terminate's own answer tells). */
  gone?(): boolean | undefined;
}

/**
 * Ends a tree and confirms it is gone: the one check every worker adapter uses (Claude workers, the component editor,
 * Antigravity). Live, never a remembered answer: a terminate that failed or left the tree alive is no confirmation,
 * and a later call tries again.
 */
export async function endTree(handle: TreeHandle, graceMs?: number, started?: Promise<TerminateResult>): Promise<boolean> {
  // `started`: a terminate of it already asked (its answer is awaited, not a second one).
  const result = await (started ?? Promise.resolve().then(() => handle.terminate(graceMs))).catch(() => null);
  try { return handle.gone?.() ?? (!!result && !result.alive); }
  catch { return false; }
}

export interface ProcessTreeAdapter {
  readonly platform: string;
  /** Whether this adapter's behaviour has been verified by running tests on its platform. */
  readonly verified: boolean;
  spawn(command: string, args: string[], options: Omit<SpawnOptionsWithoutStdio, "detached" | "stdio">): ManagedProcess;
}

export function processTreeAdapter(platform: NodeJS.Platform = process.platform): ProcessTreeAdapter {
  return platform === "win32" ? new WindowsTreeAdapter() : new PosixGroupAdapter(platform);
}

function supervise(child: ChildProcessWithoutNullStreams, platform: string, mark?: string): ManagedProcess {
  // A worker's session ending (finished, cancelled, timed out, crashed): what its commands left goes with it.
  if (mark) child.once("exit", () => { void sweepMark(mark); });
  const pid = child.pid ?? -1;
  const windows = platform === "win32";
  // Node emits spawn/error on the next tick. This boundary stays synchronous for
  // callers that register the PID and attach stdio listeners before starting work.
  // Use a latched event so a timed-out wait can unsubscribe and a later retry can still see it.
  const spawnSettled = new AbortController();
  const settled = () => {
    child.off("spawn", settled);
    child.off("error", settled);
    spawnSettled.abort();
  };
  child.once("spawn", settled);
  child.once("error", settled);
  let confirmed = pid < 0;
  const gone = () => {
    const exited = child.exitCode !== null || child.signalCode !== null;
    // Once observed gone, never signal or query this PID as our group again.
    return confirmed ||= exited && (windows || !groupAlive(pid));
  };
  let ending: Promise<TerminateResult> | undefined;
  return {
    pid,
    child,
    gone,
    terminate: ({ graceMs = 2_000 } = {}) => ending ??= import("./supervision")
      .then(({ terminateTree }) => runPromise(terminateTree(pid, spawnSettled.signal, gone, graceMs, windows)))
      .then((result) => {
        if (result.alive) ending = undefined;
        return result;
      }, (error: unknown) => {
        ending = undefined;
        throw error;
      }),
  };
}

/**
 * macOS / Linux: the child leads a new session and process group (`setsid`, Node's `detached`),
 * so one `kill(-pgid)` reaches it and every descendant that stayed in the group.
 *
 * Known gap: a descendant that calls `setsid()`/`setpgid()` itself (a daemonizing helper) leaves the
 * group and survives. The Swift app has the same gap; a later step can add a ledger sweep by
 * parent-pid walk (`ps -o pid,ppid,pgid`) for those, like ChildProcessLedger.endLeftovers.
 */
export class PosixGroupAdapter implements ProcessTreeAdapter {
  readonly verified: boolean;
  constructor(readonly platform: string = process.platform) {
    this.verified = platform === "darwin"; // Linux uses the same calls but has not been run here.
  }

  spawn(command: string, args: string[], options: Omit<SpawnOptionsWithoutStdio, "detached" | "stdio">): ManagedProcess {
    return supervise(spawn(command, args, { ...options, detached: true, stdio: "pipe" }), this.platform, options.env?.[MARK_ENV]);
  }
}

/**
 * Windows 11: UNVERIFIED — written from documentation, never run. See desktop/README.md,
 * "Spike 4", for the plan.
 *
 * Interim behaviour: `taskkill /PID <pid> /T /F` through killTree, at once and again if the
 * CLI is still there after the grace period. `/T` walks the parent-pid links at kill time, so a
 * child whose parent already exited is missed. The planned replacement puts the CLI in a Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (through a small
 * signed helper or N-API addon), which contains every descendant regardless of reparenting, and
 * ends it with TerminateJobObject.
 */
export class WindowsTreeAdapter implements ProcessTreeAdapter {
  readonly platform = "win32";
  readonly verified = false;

  spawn(command: string, args: string[], options: Omit<SpawnOptionsWithoutStdio, "detached" | "stdio">): ManagedProcess {
    // windowsHide: no console window flashes for the CLI. Not detached: detached on Windows means
    // "own console", which is not what is wanted.
    return supervise(spawn(command, args, { ...options, windowsHide: true, stdio: "pipe" }), this.platform);
  }
}
