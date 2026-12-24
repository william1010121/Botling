// What a worker's commands leave behind (process/leftovers.ts): which processes a sweep ends and which it leaves,
// against fake `ps` / `lsof` output as macOS prints it, and when a sweep runs.
import { afterEach, describe, expect, it, vi } from "vitest";
import { childEnvironment } from "../../src/core/agent/runner";
import {
  configureLeftovers, failedRun, listLeftovers, MARK_ENV, parseStdout, sweepAll, sweepLeftovers, sweepMark, sweepWorker, workerMark, type LeftoverDeps,
} from "../../src/core/process/leftovers";
import { processTreeAdapter } from "../../src/core/process/tree";
import { claudeHarness } from "../claude-workers-fake";
import { until } from "../helpers";

interface Fake {
  pid: number; ppid?: number; pgid?: number; uid?: number; command?: string; started?: string;
  /** The mark in its environment. */
  mark?: string;
  /** lsof's type, name and (a file) inode of fd 1. */
  out?: [string, string, string?];
  /** Still there after SIGTERM. */
  stubborn?: boolean;
}
const GONE: [string, string] = ["unix", "->(none)"];

function fake(list: Fake[], platform: NodeJS.Platform = "darwin") {
  const alive = new Map(list.map((p) => [p.pid, p]));
  const signals: [number, NodeJS.Signals][] = [];
  const execs: string[] = [];
  const command = (p: Fake) => p.command ?? `/x/bin/tool-${p.pid}`;
  const deps: LeftoverDeps = {
    platform, uid: 501, self: 900,
    exec: async (file, args) => {
      execs.push(file);
      if (file === "lsof") {
        const pids = args[args.indexOf("-p") + 1]!.split(",").map(Number);
        return pids.flatMap((pid) => {
          const out = alive.get(pid)?.out;
          return out ? [`p${pid}`, "f1", `t${out[0]}`, ...(out[0] === "REG" ? ["D0x100000d", `i${out[2] ?? out[1]}`] : []), `n${out[1]}`] : [];
        }).join("\n");
      }
      if (args.includes("pid=,ucomm=")) return [...alive.values()].map((p) => `  ${p.pid} tool ${p.pid}`).join("\n");
      if (args.includes("-axEww")) return [...alive.values()].map((p) => `${p.pid} ${command(p)} HOME=/h${p.mark ? ` ${MARK_ENV}=${p.mark}` : ""} PATH=/bin`).join("\n");
      return [...alive.values()].map((p) => `  ${p.pid} ${p.ppid ?? 1} ${p.pgid ?? 50} ${p.uid ?? 501} ${p.started ?? "Thu Dec 24 19:07:33 2026"} ${command(p)}`).join("\n");
    },
    kill: (pid, signal) => { signals.push([pid, signal]); if (signal === "SIGKILL" || !alive.get(pid)?.stubborn) alive.delete(pid); },
    sleep: async () => {},
  };
  return { deps, signals, execs, alive };
}

const mine = (mark: string) => mark === "t.w1";
const list = async (processes: Fake[], liveGroups: number[] = [], cancelled = false) => {
  const found = await listLeftovers({ mine, liveGroups: () => liveGroups, deps: fake(processes).deps, cancelled });
  return { end: found.end.map((p) => p.pid), keep: found.keep.map((k) => [k.proc.pid, k.why]) };
};
const left: Fake = { pid: 100, mark: "t.w1", out: GONE };
const SNAPSHOT = "/bin/zsh -c source /h/.claude/shell-snapshots/snapshot-zsh-a.sh && node e2e.js";
// macOS shows no environment for /bin/zsh; its stdout is the engine's capture file. Its command carries the mark.
const shell: Fake = { pid: 100, pgid: 100, command: SNAPSHOT, out: ["REG", "/tmp/x.output"] };
const inShell = (pid: number, more: Partial<Fake> = {}): Fake => ({ pid, ppid: 100, pgid: 100, mark: "t.w1", out: ["REG", "/tmp/x.output"], ...more });
const SHELL_KEPT = "a tool shell, ended only when its worker is cancelled";

describe("what a sweep ends", () => {
  it("ends a marked orphan whose stdout nobody reads, with what it started", async () => {
    expect((await list([left, { pid: 101, ppid: 100, out: GONE }])).end).toEqual([100, 101]);
    expect((await list([{ ...left, out: ["PIPE", ""] }])).end).toEqual([100]);
  });

  it.each<[string, Partial<Fake>]>([
    ["has no mark", { mark: undefined }],
    ["has another worker's mark", { mark: "t.w2" }],
    ["has a parent", { ppid: 77 }],
    ["is another user's", { uid: 0 }],
    ["is this process", { pid: 900 }],
  ])("leaves a process that %s", async (_, change) => {
    expect(await list([{ ...left, ...change }])).toEqual({ end: [], keep: [] });
  });

  it("leaves a member of a group the app still runs, and what that member started", async () => {
    expect(await list([{ ...left, pgid: 60 }], [60])).toEqual({ end: [], keep: [] });
    expect((await list([left, { pid: 101, ppid: 100, pgid: 60 }, { pid: 102, ppid: 101 }], [60])).end).toEqual([100]);
  });

  it("does not read the mark from the arguments", async () => {
    expect(await list([{ pid: 100, out: GONE, command: `grep ${MARK_ENV}=t.w1 log` }])).toEqual({ end: [], keep: [] });
  });

  it.each<[string, [string, string] | undefined, string]>([
    ["a file (nohup, a redirect)", ["REG", "/tmp/train.log"], "writes to a file"],
    ["a socket with a reader", ["unix", "->0x48aca28a0c74843e"], "its output still has a reader"],
    ["a pipe with a reader", ["PIPE", "->0x539fe92dec2d3628"], "its output still has a reader"],
    ["/dev/null", ["CHR", "/dev/null"], "nothing shows it was left over"],
    ["unknown to lsof", undefined, "nothing shows it was left over"],
  ])("leaves and names a background job whose stdout is %s", async (_, out, why) => {
    expect(await list([{ ...left, out }])).toEqual({ end: [], keep: [[100, why]] });
  });

  it("ends an orphaned tool shell and its command only when its worker was cancelled", async () => {
    expect(await list([shell, inShell(101)])).toEqual({ end: [], keep: [[100, SHELL_KEPT]] });
    expect((await list([shell, inShell(101)], [], true)).end).toEqual([100, 101]);
    // A subshell of it (same arguments) left in the background by the command is not the tool shell.
    expect((await list([{ ...shell, mark: "t.w1", pgid: 55 }], [], true)).end).toEqual([]);
  });

  it("leaves another group leader that writes to a file, cancelled or not", async () => {
    const job: Fake = { ...left, pgid: 100, command: "python train.py", out: ["REG", "/tmp/train.log"] };
    expect((await list([job], [], true)).end).toEqual([]);
  });

  it("keeps a job in a cancelled tool shell that writes to a file of its own, with what it started", async () => {
    const found = await list([
      shell, inShell(101), inShell(102, { out: ["CHR", "/dev/null"] }),
      inShell(103, { out: ["REG", "/tmp/nohup.log"] }), inShell(104, { ppid: 103, out: GONE }),
    ], [], true);
    expect(found).toEqual({ end: [100, 101, 102], keep: [[103, "writes to a file of its own"]] });
  });

  it("tells the job's file from the shell's by device and inode, not by name", async () => {
    const found = await list([shell, inShell(101, { out: ["REG", "/tmp/x.output", "7"] })], [], true);
    expect(found).toEqual({ end: [100], keep: [[101, "writes to a file of its own"]] });
  });

  it("keeps such a job inside a leftover whose output has no reader", async () => {
    expect((await list([left, { pid: 101, ppid: 100, out: ["REG", "/tmp/a.log"] }])).end).toEqual([100]);
  });

  it("does not end what lsof does not show", async () => {
    expect(await list([left, { pid: 101, ppid: 100 }])).toEqual({ end: [100], keep: [[101, "lsof does not show its output"]] });
  });

  it.each<[string, object, string, boolean]>([
    ["exits 1 with its output (a pid gone)", { code: 1 }, "p1\n", false],
    ["exits 1 with none", { code: 1 }, "", true],
    ["is killed at the time limit", { killed: true, signal: "SIGKILL" }, "p1\nf1\ntPIPE\nn", true],
    ["is ended by a signal", { killed: false, signal: "SIGTERM" }, "p1\n", true],
    ["says more than maxBuffer", { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }, "p1\n", true],
  ])("takes no part of an answer: a run that %s", (_, error, out, failed) => {
    expect(failedRun(Object.assign(new Error("x"), error), out)).toBe(failed);
  });

  it("ends nothing when lsof fails", async () => {
    const f = fake([shell, inShell(101)]);
    const exec = f.deps.exec;
    f.deps.exec = async (file, args) => { if (file === "lsof") throw new Error("lsof did not end in time"); return exec(file, args); };
    expect((await listLeftovers({ mine, liveGroups: () => [], deps: f.deps, cancelled: true })).end).toEqual([]);
  });

  it("takes two different marks in one environment for none", async () => {
    expect(await list([{ ...left, mark: `t.w1 X=a ${MARK_ENV}=t.w2` }])).toEqual({ end: [], keep: [] });
    expect((await list([{ ...left, mark: `t.w1 X=a ${MARK_ENV}=t.w1` }])).end).toEqual([100]);
  });

  it("leaves a process inside a leftover that made a group of its own, and its children", async () => {
    const found = await list([left, { pid: 101, ppid: 100, pgid: 101, out: GONE }, { pid: 102, ppid: 101, pgid: 101, out: GONE }]);
    expect(found).toEqual({ end: [100], keep: [[101, "leads a process group of its own"]] });
  });

  it("reads lsof's fields", () => {
    expect(parseStdout("p1\nf1\ntunix\nd0x1\nn->(none)\np2\nf1\ntPIPE\nn\np3\nf1\ntREG\nD0x1\ni42\nn/a\n")).toEqual(new Map([[1, "gone"], [2, "gone"], [3, "file 0x1 42"]]));
  });
});

describe("a sweep", () => {
  const options = (f: ReturnType<typeof fake>, log: string[] = []) => ({ mine, liveGroups: () => [], deps: f.deps, log: (m: string) => log.push(m) });

  it("sends SIGTERM, then SIGKILL to what stayed", async () => {
    const f = fake([{ ...left, stubborn: true }, { pid: 200, mark: "t.w1", out: GONE }]);
    expect(await sweepLeftovers(options(f))).toEqual([100, 200]);
    expect(f.signals).toEqual([[100, "SIGTERM"], [200, "SIGTERM"], [100, "SIGKILL"]]);
  });

  it("does not SIGKILL a new process under the same pid", async () => {
    const f = fake([{ ...left, stubborn: true }]);
    f.deps.sleep = async () => { f.alive.set(100, { pid: 100, started: "Thu Dec 24 20:00:00 2026" }); };
    await sweepLeftovers(options(f));
    expect(f.signals).toEqual([[100, "SIGTERM"]]);
  });

  it("logs a job it leaves once", async () => {
    const f = fake([{ ...left, out: ["REG", "/tmp/a.log"] }]);
    const log: string[] = [], logged = new Set<string>();
    await sweepLeftovers(options(f, log), logged);
    await sweepLeftovers(options(f, log), logged);
    expect(log).toEqual(["left running, writes to a file: pid 100 (tool 100)"]);
    expect(f.signals).toEqual([]);
  });

  it("logs a process by pid and executable name, never its arguments", async () => {
    const f = fake([{ ...left, command: "/Apps/My Tool/bin/run --token=SECRET" }]);
    const log: string[] = [];
    await sweepLeftovers(options(f, log));
    expect(log).toEqual(["ending a command's leftover: pid 100 (tool 100)"]);
  });

  it("does not end at the next sweep what it kept inside a leftover", async () => {
    // A group of its own with no reader: as a root, the next sweep would take it for a leftover.
    const f = fake([left, { pid: 101, ppid: 100, pgid: 101, mark: "t.w1", out: GONE }]);
    const spared = new Set<string>();
    expect(await sweepLeftovers({ ...options(f), spared })).toEqual([100]);
    f.alive.get(101)!.ppid = 1;
    expect(await sweepLeftovers({ ...options(f), spared })).toEqual([]);
    expect(f.alive.has(101)).toBe(true);
  });

  it("does nothing off macOS", async () => {
    const f = fake([left], "linux");
    expect(await sweepLeftovers(options(f))).toEqual([]);
    expect(f.execs).toEqual([]);
  });
});

describe("when a sweep runs", () => {
  afterEach(() => { configureLeftovers({ dataDir: "/reset", liveGroups: () => [], deps: fake([], "linux").deps }); });
  const configure = (f: ReturnType<typeof fake>) => configureLeftovers({ dataDir: "/data", liveGroups: () => [], deps: f.deps });

  it("at startup takes every mark of this data folder and no other's", async () => {
    const f = fake([]);
    configure(f);
    const own = workerMark("w1"), other = `00000000.w1`;
    for (const p of [{ pid: 100, mark: own, out: GONE }, { pid: 200, mark: other, out: GONE }]) f.alive.set(p.pid, p);
    await sweepAll();
    expect(f.signals).toEqual([[100, "SIGTERM"]]);
  });

  it("when a worker's run ends, for that worker's mark, which its process carries", async () => {
    const f = fake([]);
    configure(f);
    const h = claudeHarness();
    try {
      const { task_id } = await h.workers.tool("app_handoff", { instructions: "Do it" }) as { task_id: string };
      const head = h.heads[0]!;
      expect(head.config.env?.[MARK_ENV]).toBe(workerMark(task_id));
      f.alive.set(100, { pid: 100, mark: workerMark(task_id), out: GONE });
      expect(f.signals).toEqual([]);
      h.result(head, "Done.");
      await until(() => f.signals.length > 0, { what: "the run's sweep" });
      expect(f.signals).toEqual([[100, "SIGTERM"]]);
    } finally { await h.workers.close(); }
  });

  it("for one worker, that worker's mark only", async () => {
    const f = fake([]);
    configure(f);
    f.alive.set(100, { pid: 100, mark: workerMark("w1"), out: GONE });
    f.alive.set(200, { pid: 200, mark: workerMark("w2"), out: GONE });
    await sweepWorker("w1");
    expect(f.signals).toEqual([[100, "SIGTERM"]]);
  });

  it("when a worker is cancelled, ending its orphaned tool shell too", async () => {
    const f = fake([]);
    configure(f);
    const h = claudeHarness();
    try {
      const { task_id } = await h.workers.tool("app_handoff", { instructions: "Do it" }) as { task_id: string };
      f.alive.set(100, shell);
      f.alive.set(101, inShell(101, { mark: workerMark(task_id) }));
      await sweepWorker(task_id);
      expect(f.signals).toEqual([]);
      await h.workers.tool("app_cancel_task", { task_id });
      await until(() => f.signals.length >= 2, { what: "the cancel's sweep" });
      expect(f.signals).toEqual([[100, "SIGTERM"], [101, "SIGTERM"]]);
    } finally { await h.workers.close(); }
  });

  it("when a marked process of the app exits", async () => {
    const f = fake([]);
    configure(f);
    const mark = workerMark("w9");
    f.alive.set(100, { pid: 100, mark, out: GONE });
    processTreeAdapter().spawn(process.execPath, ["-e", ""], { env: { ...process.env, [MARK_ENV]: mark } });
    await until(() => f.signals.length > 0, { what: "the exit's sweep" });
    expect(f.signals).toEqual([[100, "SIGTERM"]]);
    await sweepMark(mark);
  });

  it("an agent the app starts does not inherit a mark it was started under", () => {
    vi.stubEnv(MARK_ENV, "t.outer");
    try { expect(childEnvironment()[MARK_ENV]).toBeUndefined(); } finally { vi.unstubAllEnvs(); }
  });
});
