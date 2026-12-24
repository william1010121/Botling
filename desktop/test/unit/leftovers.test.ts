// What a worker's commands leave behind (process/leftovers.ts): which processes a sweep ends and which it leaves,
// against fake `ps` / `lsof` output as macOS prints it, and when a sweep runs.
import { afterEach, describe, expect, it, vi } from "vitest";
import { childEnvironment } from "../../src/core/agent/runner";
import {
  configureLeftovers, listLeftovers, MARK_ENV, parseStdout, sweepAll, sweepLeftovers, sweepMark, workerMark, type LeftoverDeps,
} from "../../src/core/process/leftovers";
import { processTreeAdapter } from "../../src/core/process/tree";
import { claudeHarness } from "../claude-workers-fake";
import { until } from "../helpers";

interface Fake {
  pid: number; ppid?: number; pgid?: number; uid?: number; command?: string; started?: string;
  /** The mark in its environment. */
  mark?: string;
  /** lsof's type and name of fd 1. */
  out?: [string, string];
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
        return pids.flatMap((pid) => { const out = alive.get(pid)?.out; return out ? [`p${pid}`, "f1", `t${out[0]}`, `n${out[1]}`] : []; }).join("\n");
      }
      if (args.includes("-axEww")) return [...alive.values()].map((p) => `${p.pid} ${command(p)} HOME=/h${p.mark ? ` ${MARK_ENV}=${p.mark}` : ""} PATH=/bin`).join("\n");
      return [...alive.values()].map((p) => `  ${p.pid} ${p.ppid ?? 1} ${p.pgid ?? 50} ${p.uid ?? 501} ${p.started ?? "Thu Dec 24 19:07:33 2026"} ${command(p)}`).join("\n");
    },
    kill: (pid, signal) => { signals.push([pid, signal]); if (signal === "SIGKILL" || !alive.get(pid)?.stubborn) alive.delete(pid); },
    sleep: async () => {},
  };
  return { deps, signals, execs, alive };
}

const mine = (mark: string) => mark === "t.w1";
const list = async (processes: Fake[], liveGroups: number[] = []) => {
  const found = await listLeftovers({ mine, liveGroups: () => liveGroups, deps: fake(processes).deps });
  return { end: found.end.map((p) => p.pid), keep: found.keep.map((k) => [k.proc.pid, k.why]) };
};
const left: Fake = { pid: 100, mark: "t.w1", out: GONE };

describe("what a sweep ends", () => {
  it("ends a marked orphan whose stdout nobody reads, with what it started", async () => {
    expect((await list([left, { pid: 101, ppid: 100 }])).end).toEqual([100, 101]);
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

  it("ends an orphaned tool shell and its command, found by the mark of the command inside it", async () => {
    // macOS shows no environment for /bin/zsh; its stdout is the engine's capture file.
    const shell: Fake = { pid: 100, pgid: 100, command: "/bin/zsh -c source /h/.claude/shell-snapshots/snapshot-zsh-a.sh && node e2e.js", out: ["REG", "/tmp/x.output"] };
    expect((await list([shell, { pid: 101, ppid: 100, pgid: 100, mark: "t.w1" }])).end).toEqual([100, 101]);
    // A subshell of it (same arguments) left in the background by the command is not the tool shell.
    expect((await list([{ ...shell, mark: "t.w1", pgid: 55 }])).end).toEqual([]);
  });

  it("leaves a process inside a leftover that made a group of its own, and its children", async () => {
    const found = await list([left, { pid: 101, ppid: 100, pgid: 101 }, { pid: 102, ppid: 101, pgid: 101 }]);
    expect(found).toEqual({ end: [100], keep: [[101, "leads a process group of its own"]] });
  });

  it("reads lsof's fields", () => {
    expect(parseStdout("p1\nf1\ntunix\nd0x1\nn->(none)\np2\nf1\ntPIPE\nn\np3\nf1\ntREG\nn/a\n")).toEqual(new Map([[1, "gone"], [2, "gone"], [3, "file"]]));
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
    expect(log).toEqual(["left running, writes to a file: pid 100 (/x/bin/tool-100)"]);
    expect(f.signals).toEqual([]);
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
