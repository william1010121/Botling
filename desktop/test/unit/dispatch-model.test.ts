import { describe, expect, it } from "vitest";
import type { BotView, SubagentRowView } from "../../src/contract";
import { axisOf, burnOf, concurrency, orderLanes, processCounts, projectsOf, results, ROWS_KEPT, rowsMayBeCut, scopeOf, taskText,
  todayLanes } from "../../src/renderer/dispatch-model";

const MIN = 60_000;
const NOW = new Date(2026, 11, 15, 15, 42).getTime();
const MIDNIGHT = new Date(2026, 11, 15).getTime();
const at = (hours: number, minutes = 0) => new Date(2026, 11, 15, hours, minutes).getTime();

const row = (id: string, extra: Partial<SubagentRowView> = {}): SubagentRowView => ({
  id, title: id, prompt: "Do it", status: "running", startedAt: at(14), endedAt: null, unsettledAt: null,
  settled: false, head: "claude", ...extra,
} as SubagentRowView);
const bot = (id: string, subagentRows: SubagentRowView[] = [], extra: Partial<BotView> = {}) =>
  ({ id, name: id, role: "manager", subagentRows, working: false, phase: "awake", ...extra } as BotView);

describe("scope", () => {
  const bots = [bot("main", [], { role: "main" }), bot("p"), bot("p-a", [], { parent: "p" }), bot("q"), bot("lost", [], { parent: "gone" })];
  it("a project bot (or its sub bot) sees its project; the main bot sees every bot", () => {
    expect(scopeOf(bots, bots[1]!).map(one => one.id)).toEqual(["p", "p-a"]);
    expect(scopeOf(bots, bots[2]!).map(one => one.id)).toEqual(["p", "p-a"]);
    expect(scopeOf(bots, bots[0]!)).toHaveLength(5);
  });
  it("groups the main bot's projects, a sub bot without its parent on its own", () => {
    expect(projectsOf(bots).map(({ project, members }) => [project.id, members.map(one => one.id)]))
      .toEqual([["main", ["main"]], ["p", ["p", "p-a"]], ["q", ["q"]], ["lost", ["lost"]]]);
  });
});

describe("lanes", () => {
  const rows = [
    row("run-late", { startedAt: at(15, 10), workerEngine: "codex" }),
    row("run-early", { startedAt: at(13), waitingOn: { kind: "command", title: "npm run build", since: at(15, 30), queued: 0 } }),
    row("net", { startedAt: at(15), waitingForNetwork: true }),
    row("yesterday", { status: "completed", startedAt: at(9) - 24 * 60 * MIN, endedAt: at(10) - 24 * 60 * MIN }),
    row("overnight", { status: "completed", startedAt: MIDNIGHT - 30 * MIN, endedAt: at(1) }),
    row("sub", { subBot: "s1", status: "completed", startedAt: at(12), endedAt: at(12, 30) }),
    ...Array.from({ length: 10 }, (_, i) => row(`done-${i}`, { status: "completed", startedAt: at(10 + i % 4), endedAt: at(10 + i % 4, 5 + i) })),
    row("failed-old", { status: "failed", startedAt: at(2), endedAt: at(2, 10), workerEngine: "agy" }),
    row("stopped", { status: "stopped", startedAt: at(11), endedAt: at(11, 20), head: undefined }),
  ];
  const lanes = todayLanes([bot("p", rows)], NOW);

  it("keeps today's and running workers, clips at midnight, and marks waiting honestly", () => {
    const byId = new Map(lanes.map(lane => [lane.row.id, lane]));
    expect(byId.has("yesterday")).toBe(false);
    expect(byId.has("sub")).toBe(false);
    expect(byId.get("overnight")!.from).toBe(MIDNIGHT);
    expect(byId.get("run-early")).toMatchObject({ status: "waiting", waitSince: at(15, 30), network: false, to: NOW });
    expect(byId.get("net")).toMatchObject({ status: "waiting", waitSince: null, network: true });
    expect(byId.get("run-late")!.engine).toBe("codex");
    expect(byId.get("stopped")!.engine).toBeNull();
  });

  it("orders running by start and ended newest first, folding beyond eight but never a failure", () => {
    const { running, visible, folded, span } = orderLanes(lanes);
    expect(running.map(lane => lane.row.id)).toEqual(["run-early", "net", "run-late"]);
    expect(visible).toHaveLength(9);
    expect(visible.at(-1)!.row.id).toBe("failed-old");
    expect(visible.slice(0, 8).every((lane, i, all) => i === 0 || all[i - 1]!.to >= lane.to)).toBe(true);
    expect(folded.map(lane => lane.row.id)).not.toContain("failed-old");
    expect(folded.length + visible.length).toBe(lanes.length - running.length);
    expect(span!.from).toBe(Math.min(...folded.map(lane => lane.from)));
  });

  it("counts results of ended workers only", () => {
    const res = results(lanes);
    expect(res).toMatchObject({ completed: 11, stopped: 1, total: 13 });
    expect(res.failed.map(lane => lane.row.id)).toEqual(["failed-old"]);
  });

  it("steps the number at once by engine, leaving unknown engines out", () => {
    const sample = todayLanes([bot("p", [
      row("a", { status: "completed", startedAt: at(14), endedAt: at(15) }),
      row("b", { startedAt: at(14, 30), workerEngine: "codex" }),
      row("c", { startedAt: at(14, 45) }),
      row("d", { status: "stopped", startedAt: at(14, 50), endedAt: at(14, 55), head: undefined }),
    ])], NOW);
    const { steps, peak } = concurrency(sample, at(14), NOW);
    expect(peak).toBe(3);
    expect(steps.map(step => [step.at, step.counts.claude, step.counts.codex])).toEqual([
      [at(14), 1, 0], [at(14, 30), 1, 1], [at(14, 45), 2, 1], [at(15), 1, 1],
    ]);
  });

  it("puts the axis on whole hours from the first lane to a little after now", () => {
    const axis = axisOf(lanes, NOW);
    expect(axis.from).toBe(MIDNIGHT);
    expect(axis.to).toBeGreaterThan(NOW);
    expect(axis.ticks[0]).toBe(MIDNIGHT);
    expect(axis.ticks.at(-1)).toBe(at(15));
    expect(axis.x(NOW)).toBeLessThan(100);
    expect(axisOf([], NOW).from).toBe(at(14));
  });
});

it("says the rows may be cut only when a bot holds the full cap starting today", () => {
  const full = Array.from({ length: ROWS_KEPT }, (_, i) => row(String(i), { status: "completed", startedAt: at(8) + i * MIN, endedAt: at(8) + i * MIN + 1 }));
  expect(rowsMayBeCut([bot("p", full)], NOW)).toBe(true);
  expect(rowsMayBeCut([bot("p", full.slice(1))], NOW)).toBe(false);
  expect(rowsMayBeCut([bot("p", [row("old", { startedAt: MIDNIGHT - MIN }), ...full.slice(1)])], NOW)).toBe(false);
});

it("reads the task line, the bots' phases", () => {
  expect(taskText({ prompt: "Context first\n- Task: Fix the lane colours\nMore", title: "t" })).toBe("Fix the lane colours");
  expect(taskText({ prompt: "\n  任務：改資源調度\n", title: "t" })).toBe("改資源調度");
  expect(taskText({ prompt: "\n  First line\nSecond", title: "t" })).toBe("First line");
  expect(taskText({ prompt: "  ", title: "t" })).toBe("t");
  expect(processCounts([bot("a", [], { working: true }), bot("b"), bot("c", [], { phase: "asleep" })])).toEqual({ active: 1, idle: 1 });
});

describe("burn", () => {
  const reset = NOW + 2 * 60 * MIN;
  it("needs two readings within 15 minutes", () => {
    expect(burnOf([], NOW, reset)).toEqual({ kind: "few" });
    expect(burnOf([{ at: NOW - 40 * MIN, used: 0.2 }, { at: NOW - 5 * MIN, used: 0.3 }], NOW, reset)).toEqual({ kind: "few" });
    // One reading in the last 15 minutes is still too few, however many came before.
    expect(burnOf([{ at: NOW - 50 * MIN, used: 0.1 }, { at: NOW - 30 * MIN, used: 0.2 }, { at: NOW - 2 * MIN, used: 0.3 }], NOW, null)).toEqual({ kind: "few" });
  });
  it("projects the last hour's rate and warns when it runs out before the reset", () => {
    const fast = burnOf([{ at: NOW - 60 * MIN, used: 0.4 }, { at: NOW - 10 * MIN, used: 0.6 }, { at: NOW, used: 0.64 }], NOW, reset);
    expect(fast).toMatchObject({ kind: "rate", beforeReset: true });
    if (fast.kind !== "rate") throw new Error("rate");
    expect(fast.outAt! - NOW).toBeCloseTo(0.36 / (0.24 / (60 * MIN)), -3);
    const slow = burnOf([{ at: NOW - 10 * MIN, used: 0.4 }, { at: NOW, used: 0.41 }], NOW, reset);
    expect(slow).toMatchObject({ kind: "rate", outAt: null, beforeReset: false });
    expect(burnOf([{ at: NOW - 10 * MIN, used: 0.4 }, { at: NOW, used: 0.4 }], NOW, reset)).toEqual({ kind: "rate", perMs: 0, outAt: null, beforeReset: false });
    // A flat line with no known reset never runs out.
    expect(burnOf([{ at: NOW - 10 * MIN, used: 0.4 }, { at: NOW, used: 0.4 }], NOW, null)).toEqual({ kind: "rate", perMs: 0, outAt: null, beforeReset: false });
  });
});
