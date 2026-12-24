// Ends what a worker's commands left behind. Claude Code runs each Bash command in a process group of its own,
// so ending the agent's group (tree.ts, ledger.ts) misses them; a process a command left behind is re-parented
// to launchd and is in no group the app knows. Every worker process gets MARK_ENV in its environment, which its
// children inherit. A sweep looks at marked, orphaned trees and ends one only when
//   - its root's stdout is a pipe or socket with no reader left (at any sweep), or
//   - its root is the engine's own tool shell, the engine gone, and the worker was explicitly cancelled. At any
//     other time (app start or restart, a session that closed or crashed, a run's end) such a shell is left and
//     logged: it may hold a `run_in_background` training or install.
// Inside a tree that is ended, a process stays, with what it started, when it writes to a regular file that is not
// the root's stdout (compared by device and inode: a job started on purpose), leads a process group of its own, or
// lsof does not show its stdout. A tree whose root writes to a file, to /dev/null or to a live reader is left.
// So a cancel also ends a tool shell's background job that writes to /dev/null or pipes into `tee`.
// Never matched by name, never `pkill`. macOS only. macOS hides the environment of its own binaries (/bin/sh,
// sleep) and of some apps (Chrome): a tree with no readable mark in it is left.
import { execFile, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";

export const MARK_ENV = "BOTLING_WORKER_MARK";
const GRACE_MS = 2_000;

export interface Proc {
  pid: number; ppid: number; pgid: number; uid: number; started: string; command: string; mark?: string;
  /** The executable's own name (`ucomm`): all of a process the log says, as arguments may hold a secret. */
  name?: string;
}
/** A process's stdout: nobody on the other end, somebody, a regular file (its device and inode), or anything else. */
export type Stdout = "gone" | "read" | "other" | `file ${string}`;

export interface LeftoverDeps {
  platform: NodeJS.Platform;
  uid: number;
  self: number;
  /** Stdout of a program, whole: rejects rather than answer with part of it (failedRun). */
  exec(file: string, args: string[]): Promise<string>;
  kill(pid: number, signal: NodeJS.Signals): void;
  sleep(ms: number): Promise<void>;
}

/**
 * Whether a run that ended in `error` answers nothing. lsof exits 1 when one pid is gone, its output whole. A run
 * killed (the time limit) or over maxBuffer may stop mid-line, where a pipe with a reader reads like one with none.
 */
export function failedRun(error: ExecFileException, stdout: string): boolean {
  return !stdout || !!error.killed || !!error.signal || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
}

const systemDeps: LeftoverDeps = {
  get platform() { return process.platform; },
  get uid() { return process.getuid?.() ?? -1; },
  get self() { return process.pid; },
  exec: (file, args) => new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
      (error, stdout) => { clearTimeout(late); if (error && failedRun(error, stdout)) reject(error); else resolve(stdout); });
    // One stuck in the kernel (lsof on a process whose volume is gone) outlives even SIGKILL: stop waiting for it.
    const late = setTimeout(() => { child.unref(); reject(new Error(`${file} did not end in time`)); }, 11_000);
    late.unref();
  }),
  kill: (pid, signal) => { process.kill(pid, signal); },
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); }),
};

/** `ps -axww -o pid=,ppid=,pgid=,uid=,lstart=,command=` (lstart is five words). */
export function parseProcesses(out: string): Proc[] {
  return out.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(line);
    return m ? [{ pid: +m[1]!, ppid: +m[2]!, pgid: +m[3]!, uid: +m[4]!, started: m[5]!, command: m[6]! }] : [];
  });
}

/**
 * Reads each process's mark from `ps -axEww -o pid=,command=` (`-E`: macOS reads `-e` as every process), which appends
 * the environment to the arguments. Only what follows the arguments counts: the mark's name in an argument (a grep for
 * it) is no mark. ps does not quote the environment, so a value holding " BOTLING_WORKER_MARK=x" reads like a mark:
 * two that differ count as none. In a process with no mark of its own such a value still passes for one.
 */
export function readMarks(rows: Proc[], out: string): void {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    const row = m && byPid.get(+m[1]!);
    if (!row || !m[2]!.startsWith(row.command)) continue;
    const found = m[2]!.slice(row.command.length).matchAll(new RegExp(`(?:^| )${MARK_ENV}=([A-Za-z0-9_.-]+)(?= |$)`, "g"));
    const marks = new Set([...found].map((match) => match[1]!));
    if (marks.size === 1) row.mark = [...marks][0];
  }
}

/** `lsof -d 1 -F pftnDi`. macOS shows a socket with no peer as `->(none)`, and a pipe with none as an empty name. */
export function parseStdout(out: string): Map<number, Stdout> {
  const found = new Map<number, Stdout>();
  let pid = 0, type = "", device = "", inode = "";
  for (const line of out.split("\n")) {
    const value = line.slice(1);
    if (line[0] === "p") pid = +value;
    else if (line[0] === "f") type = device = inode = "";
    else if (line[0] === "t") type = value;
    else if (line[0] === "D") device = value;
    else if (line[0] === "i") inode = value;
    else if (line[0] === "n" && pid) {
      found.set(pid, type === "REG" ? `file ${device && inode ? `${device} ${inode}` : value}`
        : type === "unix" ? (value === "->(none)" ? "gone" : "read")
        : type === "PIPE" ? (value.startsWith("->") ? "read" : "gone")
        : "other");
    }
  }
  return found;
}

/** Claude's Bash tool: the shell it runs a command in, which leads that command's group. Nobody else can collect it. */
const isToolShell = (p: Proc) => p.pid === p.pgid && p.command.includes("/shell-snapshots/snapshot-");

export interface PickOptions {
  mine(mark: string): boolean;
  /** Process groups the app still holds (live agents and commands, the ledger's): never touched. */
  liveGroups: ReadonlySet<number>;
  uid: number;
  self: number;
}

/** Orphaned trees (the root re-parented to launchd) of this user that carry one of the caller's marks. */
export function markedTrees(rows: Proc[], { mine, liveGroups, uid, self }: PickOptions): Proc[][] {
  const children = new Map<number, Proc[]>();
  for (const row of rows) children.set(row.ppid, [...children.get(row.ppid) ?? [], row]);
  const usable = (p: Proc) => p.uid === uid && p.pid > 1 && p.pid !== self && !liveGroups.has(p.pgid);
  return rows.filter((p) => p.ppid === 1 && usable(p)).flatMap((root) => {
    const tree = [root];
    for (let i = 0; i < tree.length; i++) tree.push(...(children.get(tree[i]!.pid) ?? []).filter(usable));
    return tree.some((p) => p.mark !== undefined && mine(p.mark)) ? [tree] : [];
  });
}

const keyOf = (p: Proc) => `${p.pid} ${p.started}`;

export interface Kept {
  proc: Proc; why: string;
  /** Kept inside a tree that was ended: it is a root at the next sweep, and stays. */
  spare?: boolean;
}

/** Which of those trees to end, and which to leave and why (the rules at the top of this file). */
export function pickLeftovers(trees: Proc[][], stdout: ReadonlyMap<number, Stdout>,
  { cancelled = false, spared = new Set<string>() }: { cancelled?: boolean; spared?: ReadonlySet<string> } = {}) {
  const end: Proc[] = [], keep: Kept[] = [];
  for (const tree of trees) {
    const root = tree[0]!;
    const out = stdout.get(root.pid);
    const shell = isToolShell(root);
    if (out !== "gone" && !(shell && cancelled)) {
      keep.push({ proc: root, why: shell ? "a tool shell, ended only when its worker is cancelled"
        : out?.startsWith("file ") ? "writes to a file" : out === "read" ? "its output still has a reader" : "nothing shows it was left over" });
      continue;
    }
    const left = new Set<number>();
    for (const p of tree) {
      if (left.has(p.ppid)) { left.add(p.pid); continue; }
      const own = stdout.get(p.pid);
      const purpose = p !== root && p.pid === p.pgid ? "leads a process group of its own"
        : own?.startsWith("file ") && own !== out ? "writes to a file of its own" : null;
      const why = spared.has(keyOf(p)) ? "kept by an earlier sweep" : own === undefined ? "lsof does not show its output" : purpose;
      if (!why) { end.push(p); continue; }
      left.add(p.pid);
      keep.push({ proc: p, why, ...(purpose ? { spare: true } : {}) });
    }
  }
  return { end, keep };
}

export interface LeftoverOptions {
  liveGroups(): Iterable<number>;
  mine(mark: string): boolean;
  log?(message: string): void;
  deps?: LeftoverDeps;
  /** The worker was explicitly cancelled: its orphaned tool shells end too. */
  cancelled?: boolean;
  /** Processes earlier sweeps kept inside a tree they ended (by pid and start time). */
  spared?: Set<string>;
}

async function processes(deps: LeftoverDeps): Promise<Proc[]> {
  return parseProcesses(await deps.exec("ps", ["-axww", "-o", "pid=,ppid=,pgid=,uid=,lstart=,command="]));
}

/** What a sweep would end and leave, without signalling anything. */
export async function listLeftovers({ liveGroups, mine, deps = systemDeps, cancelled, spared }: LeftoverOptions) {
  const rows = await processes(deps);
  readMarks(rows, await deps.exec("ps", ["-axEww", "-o", "pid=,command="]));
  const trees = markedTrees(rows, { mine, liveGroups: new Set(liveGroups()), uid: deps.uid, self: deps.self });
  if (!trees.length) return { end: [], keep: [] };
  const members = trees.flat();
  const pids = members.map((p) => p.pid).join(",");
  // No answer from lsof: nothing is shown to be left over, and nothing is ended.
  const stdout = await deps.exec("lsof", ["-nP", "-w", "-a", "-p", pids, "-d", "1", "-F", "pftnDi"]).then(parseStdout, () => new Map<number, Stdout>());
  const names = await deps.exec("ps", ["-o", "pid=,ucomm=", "-p", pids]).catch(() => "");
  for (const line of names.split("\n")) {
    const m = /^\s*(\d+)\s+(.*?)\s*$/.exec(line);
    const p = m && members.find((member) => member.pid === +m[1]!);
    if (p) p.name = m[2]!.replace(/[^\x20-\x7e]/g, "?");
  }
  return pickLeftovers(trees, stdout, { cancelled, spared });
}

const describeProc = (p: Proc) => `pid ${p.pid} (${p.name ?? "?"})`;

/** SIGTERM, a short wait, then SIGKILL for those still there. Returns the pids signalled. */
export async function sweepLeftovers(options: LeftoverOptions, logged = new Set<string>()): Promise<number[]> {
  const deps = options.deps ?? systemDeps;
  if (deps.platform !== "darwin") return [];
  const { end, keep } = await listLeftovers(options);
  for (const { proc, why, spare } of keep) {
    if (spare) options.spared?.add(keyOf(proc));
    const key = `${keyOf(proc)} ${why}`;
    if (!logged.has(key)) { logged.add(key); options.log?.(`left running, ${why}: ${describeProc(proc)}`); }
  }
  if (!end.length) return [];
  const signal = (pid: number, name: NodeJS.Signals) => { try { deps.kill(pid, name); } catch { return; /* gone already */ } };
  for (const p of end) { options.log?.(`ending a command's leftover: ${describeProc(p)}`); signal(p.pid, "SIGTERM"); }
  await deps.sleep(GRACE_MS);
  // The same process, not a new one under a reused pid.
  const now = new Map((await processes(deps)).map((p) => [p.pid, p.started]));
  for (const p of end) if (now.get(p.pid) === p.started) signal(p.pid, "SIGKILL");
  return end.map((p) => p.pid);
}

let active: (Omit<LeftoverOptions, "mine"> & { tag: string; logged: Set<string>; spared: Set<string>; queue: Promise<unknown> }) | null = null;

/** The core names itself (by its data folder) and what it still runs; until then every sweep does nothing. */
export function configureLeftovers({ dataDir, ...options }: Omit<LeftoverOptions, "mine"> & { dataDir: string }): void {
  const tag = createHash("sha256").update(dataDir).digest("hex").slice(0, 8);
  active = { ...options, tag, logged: new Set(), spared: new Set(), queue: Promise.resolve() };
}

/** The value of MARK_ENV for a worker's processes. */
export const workerMark = (workerId: string): string => `${active?.tag ?? "none"}.${workerId.replace(/[^A-Za-z0-9_-]/g, "_")}`;

function sweep(mine: (mark: string) => boolean, cancelled = false): Promise<void> {
  const state = active;
  if (!state) return Promise.resolve();
  // One at a time.
  const next = state.queue.then(() => sweepLeftovers({ ...state, mine, cancelled }, state.logged))
    .then(() => undefined, (error: unknown) => { state.log?.(`could not look for leftovers: ${(error as Error).message}`); });
  state.queue = next;
  return next;
}

/** After a worker's run ended or one of its processes exited. `cancelled`: it was explicitly cancelled. */
export function sweepMark(mark: string, cancelled = false): Promise<void> { return sweep((found) => found === mark, cancelled); }
export function sweepWorker(workerId: string, cancelled = false): Promise<void> { return sweepMark(workerMark(workerId), cancelled); }
let startup: ReturnType<typeof setTimeout> | undefined;
/** The startup sweep, a moment later; cancelled when the core shuts down first. */
export function scheduleStartupSweep(delayMs = 5_000): void {
  clearTimeout(startup);
  startup = setTimeout(() => { void sweepAll(); }, delayMs);
  startup.unref?.();
}
export function cancelStartupSweep(): void { clearTimeout(startup); }

/** At startup: what an earlier core of this data folder left. */
export function sweepAll(): Promise<void> {
  const tag = active?.tag;
  return sweep((mark) => mark.startsWith(`${tag}.`));
}
