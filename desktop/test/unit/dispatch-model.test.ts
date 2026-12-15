import { describe, expect, it } from "vitest";
import type { BotView, SubagentRowView } from "../../src/contract";
import { averagePace, axisOf, burnOf, chartSpan, clampRange, concurrency, highUse, isZoomed, laneSide, MIN_SPAN, nearestReading, orderLanes, paceLine, panRange,
  peakIn, PRESETS, presetOf, presetRange, processCounts, projectedUse, projectsOf, rangeAxis, results, ROWS_KEPT, rowsMayBeCut, scopeOf, scrubStep, soonestGroup,
  stepAt, stepPoints, taskText, tickStep, todayLanes, windowLength, zoomAround } from "../../src/renderer/dispatch-model";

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

describe("quota chart", () => {
  const points = [{ at: NOW - 30 * MIN, used: 0.1 }, { at: NOW - 20 * MIN, used: 0.15 }, { at: NOW - 5 * MIN, used: 0.2 }];
  it("finds the reading nearest the cursor and the one before it", () => {
    expect(nearestReading([], NOW)).toBeNull();
    expect(nearestReading(points, NOW - 26 * MIN)).toEqual({ point: points[0], previous: null, index: 0 });
    expect(nearestReading(points, NOW - 22 * MIN)).toEqual({ point: points[1], previous: points[0], index: 1 });
    // Past the last reading, and on a tie the earlier one.
    expect(nearestReading(points, NOW + 60 * MIN)!.index).toBe(2);
    expect(nearestReading(points, NOW - 25 * MIN)!.index).toBe(0);
  });
  it("projects from the last reading, never past 100%", () => {
    expect(projectedUse({ at: NOW, used: 0.5 }, 0.1 / (60 * MIN), NOW + 60 * MIN)).toBeCloseTo(0.6);
    expect(projectedUse({ at: NOW, used: 0.9 }, 0.5 / (60 * MIN), NOW + 60 * MIN)).toBe(1);
    expect(projectedUse({ at: NOW, used: 0.5 }, 0.1 / (60 * MIN), NOW - 60 * MIN)).toBe(0.5);
  });
  it("moves the cursor by keyboard at least one reading in the past, however far apart the readings are", () => {
    // Readings are kept only when the share changes: five hours of nothing, then two close together.
    const sparse = [{ at: NOW - 300 * MIN, used: 0.1 }, { at: NOW - 20 * MIN, used: 0.3 }, { at: NOW - 10 * MIN, used: 0.35 }];
    const step = 5.4 * MIN;
    expect(scrubStep(sparse, NOW - 10 * MIN, -step, NOW)).toBe(NOW - 10 * MIN - step); // lands nearer the one before
    expect(scrubStep(sparse, NOW - 20 * MIN, -step, NOW)).toBe(NOW - 300 * MIN); // a fixed step would snap back to NOW - 20
    expect(scrubStep(sparse, NOW - 300 * MIN, -step, NOW)).toBe(NOW - 300 * MIN); // the first reading is the edge
    expect(scrubStep(sparse, NOW - 300 * MIN, step, NOW)).toBe(NOW - 20 * MIN);
    expect(scrubStep(sparse, NOW - 10 * MIN, step, NOW)).toBe(NOW + 1); // past the last reading: ahead of now
    expect(scrubStep(sparse, NOW + 30 * MIN, -step, NOW)).toBe(NOW + 30 * MIN - step);
    expect(scrubStep(sparse, NOW + 3 * MIN, -step, NOW)).toBeCloseTo(NOW - 2.4 * MIN); // back into the past: placed on the nearest reading
    expect(scrubStep([], NOW - 60 * MIN, -step, NOW)).toBe(NOW - 60 * MIN - step);
  });
  it("turns the share orange from 80% used, whatever the readings say", () => {
    expect(highUse(null)).toBe(false);
    expect(highUse(0.79)).toBe(false);
    expect(highUse(0.8)).toBe(true);
    expect(highUse(1)).toBe(true);
  });
  it("spans the window to its reset, and with no reset time still the readings up to a little past now", () => {
    const week = 7 * 24 * 60 * MIN;
    expect(chartSpan(NOW + 60 * MIN, week, points, NOW)).toEqual({ from: NOW + 60 * MIN - week, to: NOW + 60 * MIN, reset: true });
    // No length: from the first reading, and never later than a minute before now.
    expect(chartSpan(NOW + 60 * MIN, null, points, NOW)).toEqual({ from: NOW - 30 * MIN, to: NOW + 60 * MIN, reset: true });
    expect(chartSpan(NOW + 60 * MIN, null, [], NOW).from).toBe(NOW - 60 * MIN);
    // No reset time: every reading kept (the history is not lost), at least the last hour, a margin after now.
    const old = [{ at: NOW - 300 * MIN, used: 0.1 }, ...points];
    expect(chartSpan(null, week, old, NOW)).toEqual({ from: NOW - 300 * MIN, to: NOW + 18 * MIN, reset: false });
    expect(chartSpan(null, null, points, NOW)).toEqual({ from: NOW - 60 * MIN, to: NOW + 5 * MIN, reset: false });
    expect(chartSpan(NOW - MIN, null, points, NOW).reset).toBe(false);
  });
  it("draws the history as steps held to now, since readings are kept only when the share changes", () => {
    expect(stepPoints([], NOW)).toEqual([]);
    expect(stepPoints([{ at: NOW - 10 * MIN, used: 0.4 }], NOW)).toEqual([{ at: NOW - 10 * MIN, used: 0.4 }, { at: NOW, used: 0.4 }]);
    expect(stepPoints(points, NOW)).toEqual([
      { at: NOW - 30 * MIN, used: 0.1 },
      { at: NOW - 20 * MIN, used: 0.1 }, { at: NOW - 20 * MIN, used: 0.15 },
      { at: NOW - 5 * MIN, used: 0.15 }, { at: NOW - 5 * MIN, used: 0.2 },
      { at: NOW, used: 0.2 },
    ]);
    // A reading at now adds no flat tail.
    expect(stepPoints([{ at: NOW, used: 0.5 }], NOW)).toEqual([{ at: NOW, used: 0.5 }]);
  });
  it("draws the window's average pace from the last reading, to 100% or to the reset", () => {
    const last = { at: NOW, used: 0.5 };
    // Half used over 50 hours since the start: 1% an hour.
    const average = averagePace(last, NOW - 50 * 60 * MIN)!;
    expect(average * 60 * MIN).toBeCloseTo(0.01);
    expect(averagePace(last, null)).toBeNull();
    expect(averagePace({ at: NOW, used: 0.2 }, NOW)! * MIN).toBeCloseTo(0.2); // a start at the reading counts as a minute
    expect(paceLine(last, average, NOW + 10 * 60 * MIN)).toEqual({ from: last, to: { at: NOW + 10 * 60 * MIN, used: expect.closeTo(0.6) } });
    // It runs out before the reset: the line ends at 100%.
    const out = paceLine(last, average, NOW + 100 * 60 * MIN);
    expect(out.to.at).toBeCloseTo(NOW + 50 * 60 * MIN);
    expect(out.to.used).toBeCloseTo(1);
    // Not in use: flat to the reset.
    expect(paceLine(last, 0, NOW + 60 * MIN).to).toEqual({ at: NOW + 60 * MIN, used: 0.5 });
  });
  it("reads a window's length from its name", () => {
    expect(windowLength("Weekly")).toBe(7 * 24 * 60 * MIN);
    expect(windowLength("5-hour")).toBe(5 * 60 * MIN);
    expect(windowLength("5h")).toBe(5 * 60 * MIN);
    expect(windowLength("Daily")).toBe(24 * 60 * MIN);
    expect(windowLength("Monthly credits")).toBeNull();
  });
  it("shows Antigravity's group that runs out soonest first, else the most used", () => {
    const rate = (outAt: number | null) => ({ kind: "rate" as const, perMs: 1e-7, outAt, beforeReset: outAt !== null });
    expect(soonestGroup([])).toBeNull();
    expect(soonestGroup([
      { group: "Gemini", used: 0.6, burn: rate(NOW + 5 * 60 * MIN) },
      { group: "Claude & GPT (shared)", used: 0.2, burn: rate(NOW + 60 * MIN) },
      { group: "Gemini", used: 0.7, burn: { kind: "few" } },
    ])).toBe("Claude & GPT (shared)");
    // Nothing runs out before its reset: the most used; a window with no reading counts least.
    expect(soonestGroup([
      { group: "Gemini", used: 0.3, burn: rate(null) },
      { group: "Claude & GPT (shared)", used: 0.4, burn: { kind: "few" } },
      { group: "Other", used: null, burn: { kind: "few" } },
    ])).toBe("Claude & GPT (shared)");
  });
});

describe("timeline zoom", () => {
  const domain = { from: MIDNIGHT, to: NOW + 20 * MIN };
  it("keeps a range inside the day and at least ten minutes wide", () => {
    expect(clampRange({ from: at(10), to: at(10, 2) }, domain)).toEqual({ from: at(10), to: at(10) + MIN_SPAN });
    expect(clampRange({ from: MIDNIGHT - 60 * MIN, to: at(1) }, domain)).toEqual({ from: MIDNIGHT, to: MIDNIGHT + 120 * MIN });
    expect(clampRange({ from: NOW, to: NOW + 120 * MIN }, domain)).toEqual({ from: domain.to - 120 * MIN, to: domain.to });
    expect(clampRange({ from: 0, to: Number.MAX_SAFE_INTEGER }, domain)).toEqual(domain);
    // A day narrower than the minimum shows the whole day.
    expect(clampRange({ from: 0, to: 1 }, { from: 0, to: 5 * MIN })).toEqual({ from: 0, to: 5 * MIN });
  });
  it("zooms around the cursor and pans without changing the width", () => {
    const range = { from: at(10), to: at(12) };
    expect(zoomAround(range, 0.5, at(10, 30), domain)).toEqual({ from: at(10, 15), to: at(11, 15) });
    expect(zoomAround(range, 2, at(11), domain)).toEqual({ from: at(9), to: at(13) });
    expect(zoomAround(range, 100, at(11), domain)).toEqual(domain);
    expect(panRange(range, 30 * MIN, domain)).toEqual({ from: at(10, 30), to: at(12, 30) });
    expect(panRange(range, -24 * 60 * MIN, domain)).toEqual({ from: MIDNIGHT, to: MIDNIGHT + 120 * MIN });
    expect(isZoomed(range, domain)).toBe(true);
    expect(isZoomed({ from: domain.from + 30_000, to: domain.to }, domain)).toBe(false);
  });
  it("offers the last hour, the last three hours and today, and names the preset shown", () => {
    expect(presetRange("hour", NOW, domain)).toEqual({ from: NOW - 50 * MIN, to: NOW + 10 * MIN });
    expect(presetRange("threeHours", NOW, domain)).toEqual({ from: NOW - 165 * MIN, to: NOW + 15 * MIN });
    expect(presetRange("today", NOW, domain)).toEqual(domain);
    expect(PRESETS.map(preset => presetOf(presetRange(preset, NOW, domain), NOW, domain))).toEqual(["hour", "threeHours", "today"]);
    expect(presetOf({ from: at(9), to: at(10) }, NOW, domain)).toBeNull();
  });
  it("puts ticks on round steps that fit the width", () => {
    expect(tickStep(24 * 60 * MIN, 1000)).toBe(120 * MIN);
    expect(tickStep(60 * MIN, 800)).toBe(5 * MIN);
    expect(tickStep(130 * MIN, 900)).toBe(10 * MIN);
    const axis = rangeAxis({ from: at(4, 30), to: at(6, 40) }, NOW, 900);
    expect(axis.ticks[0]).toBe(at(4, 30));
    expect(axis.ticks.at(-1)).toBe(at(6, 40));
    expect(axis.ticks.every(tick => (tick - MIDNIGHT) % (10 * MIN) === 0)).toBe(true);
    expect(axis.x(at(5, 35))).toBeCloseTo(50);
    expect(axis.x(at(1))).toBe(0);
    expect(axis.inside(at(1))).toBe(false);
  });
  it("counts workers at once at a moment and the peak within the range; marks lanes outside it", () => {
    const sample = todayLanes([bot("p", [
      row("a", { status: "completed", startedAt: at(9), endedAt: at(10) }),
      row("b", { status: "completed", startedAt: at(9, 30), endedAt: at(9, 45), workerEngine: "codex" }),
      row("c", { startedAt: at(14) }),
    ])], NOW);
    const { steps } = concurrency(sample, MIDNIGHT, NOW);
    expect(stepAt(steps, at(9, 40))).toMatchObject({ total: 2, counts: { claude: 1, codex: 1, agy: 0 } });
    expect(stepAt(steps, at(12))!.total).toBe(0);
    expect(stepAt(steps, MIDNIGHT - MIN)!.at).toBe(MIDNIGHT);
    expect(peakIn(steps, { from: MIDNIGHT, to: NOW }, NOW)).toBe(2);
    expect(peakIn(steps, { from: at(9, 50), to: at(13) }, NOW)).toBe(1);
    expect(peakIn(steps, { from: at(11), to: at(13) }, NOW)).toBe(0);
    const byId = new Map(sample.map(lane => [lane.row.id, lane]));
    expect(laneSide(byId.get("a")!, { from: at(11), to: at(13) })).toBe("before");
    expect(laneSide(byId.get("c")!, { from: at(11), to: at(13) })).toBe("after");
    expect(laneSide(byId.get("a")!, { from: at(9, 50), to: at(13) })).toBeNull();
  });
});
