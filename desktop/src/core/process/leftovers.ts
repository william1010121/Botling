// Ends what a worker's commands left behind. Claude Code runs each Bash command in a process group of its own,
// so ending the agent's group (tree.ts, ledger.ts) misses them; a process a command left behind is re-parented
// to launchd and is in no group the app knows. Every worker process gets MARK_ENV in its environment, which its
// children inherit. A sweep ends a marked, orphaned process only when nothing can be waiting for it: its stdout
// is a pipe or socket with no reader left, or it is the engine's own tool shell whose engine is gone. Anything
// else (stdout in a file, /dev/null, a live reader: how a job started on purpose looks) is left and logged.
// Never matched by name, never `pkill`. macOS only. macOS hides the environment of its own binaries (/bin/sh,
// sleep) and of some apps (Chrome): a tree with no readable mark in it is left.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";

export const MARK_ENV = "BOTLING_WORKER_MARK";
const GRACE_MS = 2_000;

export interface Proc { pid: number; ppid: number; pgid: number; uid: number; started: string; command: string; mark?: string }
/** What holds the other end of a process's stdout: nobody, somebody, a file, or anything else. */
export type Stdout = "gone" | "read" | "file" | "other";

export interface LeftoverDeps {
  platform: NodeJS.Platform;
  uid: number;
  self: number;
  /** Stdout of a program; lsof also exits 1 when one pid is gone, so output is kept whatever the status. */
  exec(file: string, args: string[]): Promise<string>;
  kill(pid: number, signal: NodeJS.Signals): void;
  sleep(ms: number): Promise<void>;
}

const systemDeps: LeftoverDeps = {
  get platform() { return process.platform; },
  get uid() { return process.getuid?.() ?? -1; },
  get self() { return process.pid; },
  exec: (file, args) => new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 10_000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
      (error, stdout) => { if (error && !stdout) reject(error); else resolve(stdout); });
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
 * Reads each process's mark from `ps -axEww -o pid=,command=` (`-E`: macOS reads `-e` as every process), which appends the environment to the arguments. Only
 * what follows the arguments counts: the mark's name in an argument (a grep for it) is no mark.
 */
export function readMarks(rows: Proc[], out: string): void {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    const row = m && byPid.get(+m[1]!);
    if (!row || !m[2]!.startsWith(row.command)) continue;
    const mark = new RegExp(`(?:^| )${MARK_ENV}=([A-Za-z0-9_.-]+)(?= |$)`).exec(m[2]!.slice(row.command.length))?.[1];
    if (mark) row.mark = mark;
  }
}

/** `lsof -d 1 -F pftn`. macOS shows a socket with no peer as `->(none)`, and a pipe with none as an empty name. */
export function parseStdout(out: string): Map<number, Stdout> {
  const found = new Map<number, Stdout>();
  let pid = 0, type = "";
  for (const line of out.split("\n")) {
    const value = line.slice(1);
    if (line[0] === "p") pid = +value;
    else if (line[0] === "t") type = value;
    else if (line[0] === "n" && pid) {
      found.set(pid, type === "REG" ? "file"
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

/** Which of those trees to end, and which to leave and why. */
export function pickLeftovers(trees: Proc[][], stdout: ReadonlyMap<number, Stdout>) {
  const end: Proc[] = [], keep: { proc: Proc; why: string }[] = [];
  for (const tree of trees) {
    const root = tree[0]!;
    const out = stdout.get(root.pid);
    if (out !== "gone" && !isToolShell(root)) {
      keep.push({ proc: root, why: out === "file" ? "writes to a file" : out === "read" ? "its output still has a reader" : "nothing shows it was left over" });
      continue;
    }
    // A process inside it that made a group of its own did so on purpose: it and what it started stay.
    const own = new Set<number>();
    for (const p of tree) {
      if (p !== root && (own.has(p.ppid) || p.pid === p.pgid)) { own.add(p.pid); if (p.pid === p.pgid) keep.push({ proc: p, why: "leads a process group of its own" }); }
      else end.push(p);
    }
  }
  return { end, keep };
}

export interface LeftoverOptions {
  liveGroups(): Iterable<number>;
  mine(mark: string): boolean;
  log?(message: string): void;
  deps?: LeftoverDeps;
}

async function processes(deps: LeftoverDeps): Promise<Proc[]> {
  return parseProcesses(await deps.exec("ps", ["-axww", "-o", "pid=,ppid=,pgid=,uid=,lstart=,command="]));
}

/** What a sweep would end and leave, without signalling anything. */
export async function listLeftovers({ liveGroups, mine, deps = systemDeps }: LeftoverOptions) {
  const rows = await processes(deps);
  readMarks(rows, await deps.exec("ps", ["-axEww", "-o", "pid=,command="]));
  const trees = markedTrees(rows, { mine, liveGroups: new Set(liveGroups()), uid: deps.uid, self: deps.self });
  if (!trees.length) return { end: [], keep: [] };
  const roots = trees.map((tree) => tree[0]!.pid).join(",");
  // No answer from lsof: nothing is shown to be left over, so only an orphaned tool shell is ended.
  const stdout = await deps.exec("lsof", ["-nP", "-w", "-a", "-p", roots, "-d", "1", "-F", "pftn"]).then(parseStdout, () => new Map<number, Stdout>());
  return pickLeftovers(trees, stdout);
}

const describeProc = (p: Proc) => `pid ${p.pid} (${p.command.replace(/[^\x20-\x7e]/g, "?").slice(0, 120)})`;

/** SIGTERM, a short wait, then SIGKILL for those still there. Returns the pids signalled. */
export async function sweepLeftovers(options: LeftoverOptions, logged = new Set<string>()): Promise<number[]> {
  const deps = options.deps ?? systemDeps;
  if (deps.platform !== "darwin") return [];
  const { end, keep } = await listLeftovers(options);
  for (const { proc, why } of keep) {
    const key = `${proc.pid} ${proc.started}`;
    if (!logged.has(key)) { logged.add(key); options.log?.(`left running, ${why}: ${describeProc(proc)}`); }
  }
  if (!end.length) return [];
  const signal = (pid: number, name: NodeJS.Signals) => { try { deps.kill(pid, name); } catch { /* gone */ } };
  for (const p of end) { options.log?.(`ending a command's leftover: ${describeProc(p)}`); signal(p.pid, "SIGTERM"); }
  await deps.sleep(GRACE_MS);
  // The same process, not a new one under a reused pid.
  const now = new Map((await processes(deps)).map((p) => [p.pid, p.started]));
  for (const p of end) if (now.get(p.pid) === p.started) signal(p.pid, "SIGKILL");
  return end.map((p) => p.pid);
}

let active: (Omit<LeftoverOptions, "mine"> & { tag: string; logged: Set<string>; queue: Promise<unknown> }) | null = null;

/** The core names itself (by its data folder) and what it still runs; until then every sweep does nothing. */
export function configureLeftovers({ dataDir, ...options }: Omit<LeftoverOptions, "mine"> & { dataDir: string }): void {
  const tag = createHash("sha256").update(dataDir).digest("hex").slice(0, 8);
  active = { ...options, tag, logged: new Set(), queue: Promise.resolve() };
}

/** The value of MARK_ENV for a worker's processes. */
export const workerMark = (workerId: string): string => `${active?.tag ?? "none"}.${workerId.replace(/[^A-Za-z0-9_-]/g, "_")}`;

function sweep(mine: (mark: string) => boolean): Promise<void> {
  const state = active;
  if (!state) return Promise.resolve();
  // One at a time.
  const next = state.queue.then(() => sweepLeftovers({ ...state, mine }, state.logged))
    .then(() => undefined, (error: unknown) => { state.log?.(`could not look for leftovers: ${(error as Error).message}`); });
  state.queue = next;
  return next;
}

/** After a worker's run ended or one of its processes exited. */
export function sweepMark(mark: string): Promise<void> { return sweep((found) => found === mark); }
export function sweepWorker(workerId: string): Promise<void> { return sweepMark(workerMark(workerId)); }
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
