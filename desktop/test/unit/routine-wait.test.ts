// Wait routines (routine-wait.ts): the check's four results, the one wake that ends a wait, the broken-check streak, the
// app_routines input, what older saved files and rows look like, and the words shown for each state. The Bot side (claim,
// dispatch, restart, pause) is in subbot-routines.test.ts, which has the fake heads.
import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";
import { dueTime, routineStatus, ScheduledRoutineStore } from "../../src/core/routines";
import { checkResult, nextWaitState, waitPrompt, waitState, type RoutineWait } from "../../src/core/routine-wait";
import { watchCommand, type WatchResult } from "../../src/core/routine-watch";
import { toSwiftDate } from "../../src/core/store/records";
import { routineChips } from "../../src/renderer/payload";
import { groupOf, kindOf, lastLine, standing } from "../../../Web/src/routine-words";
import type { RoutineView } from "../../src/contract";

const T0 = Date.parse("2026-12-22T01:00:00Z");
const HOUR = 3_600_000;
const run = (output: string, exit: number | null = 0, ranAt = T0, timedOut = false): WatchResult => ({ output, exit, ranAt, timedOut });
const wait = (over: Partial<RoutineWait> = {}): RoutineWait => ({ until: toSwiftDate(T0 + HOUR), ...over });

describe("one check", () => {
  it("FAILED wins over DONE; without either, exit 0 is running and anything else is a broken check", () => {
    expect(checkResult(run("DONE\n"))).toBe("done");
    expect(checkResult(run("x\nDONE: 3 files\n", 1))).toBe("done");
    expect(checkResult(run("FAILED oom\n"))).toBe("failed");
    expect(checkResult(run("DONE\nFAILED\n"))).toBe("failed");
    expect(checkResult(run("not DONE yet\n"))).toBe("running");
    expect(checkResult(run("ssh: connect failed\n", 255))).toBe("broken");
    expect(checkResult(run("", null, T0, true))).toBe("broken");
  });

  it("done, failed and the deadline end the wait; running wakes nobody", () => {
    expect(nextWaitState(wait(), run("running\n"), T0)).toMatchObject({ wake: null, wait: { result: "running", broken: 0 } });
    expect(nextWaitState(wait(), run("DONE"), T0)).toMatchObject({ wake: "done", wait: { outcome: "done" } });
    expect(nextWaitState(wait(), run("FAILED"), T0)).toMatchObject({ wake: "failed", wait: { outcome: "failed" } });
    expect(nextWaitState(wait(), run("running"), T0 + HOUR)).toMatchObject({ wake: "overdue", wait: { outcome: "overdue" } });
    // The last check reports a job that has just finished as done, not overdue.
    expect(nextWaitState(wait(), run("DONE"), T0 + 2 * HOUR)).toMatchObject({ wake: "done" });
    // A check begun before the deadline is not the last one, whenever it ends.
    expect(nextWaitState(wait(), run("running", 0, T0 + 2 * HOUR), T0 + HOUR - 1)).toMatchObject({ wake: null });
  });

  it("three broken checks wake once, never again after hours (no 6 h re-wake), and a good check re-arms", () => {
    let current = wait({ until: toSwiftDate(T0 + 100 * HOUR) });
    const step = (result: WatchResult) => {
      const next = nextWaitState(current, result, result.ranAt);
      current = next.wait;
      return next.wake;
    };
    const broken = (hours: number) => step(run("ssh dropped", 255, T0 + hours * HOUR));
    expect([broken(0), broken(1)]).toEqual([null, null]);
    expect(waitState(current)).toBe("waiting");
    expect(broken(2)).toBe("broken");
    expect(waitState(current)).toBe("broken");
    expect([broken(9), broken(20), broken(30)]).toEqual([null, null, null]);
    expect(step(run("running", 0, T0 + 31 * HOUR))).toBeNull();
    expect(waitState(current)).toBe("waiting");
    expect([broken(32), broken(33), broken(34)]).toEqual([null, null, "broken"]);
    // A job that finishes during a broken streak is told at once.
    expect(step(run("DONE", 0, T0 + 35 * HOUR))).toBe("done");
  });

  it("the wake message names the wait, outcome, command, output tail, worker, hand-over and next step, and stays short", () => {
    const full = wait({ worker: "task-7", handover: "/p/.bot/handover.md" });
    const text = waitPrompt("Eval", "./check.sh", full, "done", run(`${"x\n".repeat(2_000)}DONE\n`));
    for (const part of ['wait "Eval"', "done: the job finished", "./check.sh", "DONE", "Worker task_id: task-7", "Hand-over file: /p/.bot/handover.md", "fresh worker", "app_send_message"]) expect(text).toContain(part);
    expect(text.length).toBeLessThan(2_500);
    expect(waitPrompt("Eval", "c", wait(), "failed", run("FAILED"))).not.toContain("Worker task_id");
    expect(waitPrompt("Eval", "c", wait(), "overdue", run("still"))).toContain("overdue: the deadline 2026-12-22T02:00:00.000Z passed");
    const broke = waitPrompt("Eval", "c", wait(), "broken", run("ssh: no route", 255));
    expect(broke).toContain("check broken");
    expect(broke).toContain("does not mean the job failed");
    expect(broke).not.toContain("has ended");
  });
});

const create = { operation: "create", kind: "wait", task: "Eval", command: "./check.sh", cron: "*/5 * * * *", timezone: "UTC", until: "2026-12-22T03:00:00Z", request_id: "w1", worker: "task-7", handover: "/p/handover.md" };
const store = () => new ScheduledRoutineStore(join(tempDir("wait"), "scheduled-routines.json"));

describe("app_routines kind=wait", () => {
  it("is saved as a recurring 'Name: !command' with a wait block, and listed as kind wait", () => {
    const made = store();
    expect(made.perform({ ...create }, T0)).toMatchObject({ kind: "wait", task: "Eval: !./check.sh", command: "./check.sh", until: "2026-12-22T03:00:00Z", worker: "task-7", handover: "/p/handover.md", status: "pending" });
    expect(JSON.parse(readFileSync(made.file, "utf8")).routines[0]).toMatchObject({ kind: "recurring", task: "Eval: !./check.sh", wait: { worker: "task-7" } });
    expect(made.perform({ ...create }, T0 + 5 * HOUR)).toMatchObject({ status: "due" }); // a retry after the deadline is still the same wait
    expect(() => made.perform({ ...create, until: "2026-12-22T04:00:00Z" }, T0)).toThrow(/request_id/);
    expect(() => made.perform({ ...create, kind: "watch" }, T0)).toThrow(/request_id/);
  });

  it("a name with a colon is still saved as a check that runs", () => {
    for (const [task, name] of [["Eval: run 3", "Eval - run 3"], ["訓練：B:", "訓練 - B"], ["09:00 job", "09-00 job"], [":", "Wait"]]) {
      const made = store();
      made.perform({ ...create, task }, T0);
      expect(made.load()[0]!.task).toBe(`${name}: !./check.sh`);
      expect(watchCommand(made.load()[0]!.task)).toBe("./check.sh");
    }
  });

  it("refuses a missing or past deadline and other bad input", () => {
    const made = store();
    const refuse = (over: Record<string, unknown>, message: RegExp) => expect(() => made.perform({ ...create, ...over }, T0)).toThrow(message);
    refuse({ until: undefined }, /wait requires until/);
    refuse({ until: "2026-12-22T00:59:00Z" }, /until must be in the future/);
    refuse({ until: "2026-12-22T03:00:00" }, /until must be ISO-8601/);
    refuse({ command: undefined }, /wait requires command/);
    refuse({ command: "a\nb" }, /wait requires command/);
    refuse({ cron: undefined }, /wait requires cron/);
    refuse({ at: "2026-12-22T03:00:00Z" }, /no at/);
    refuse({ worker: "a\nb" }, /worker/);
    refuse({ handover: 7 }, /handover/);
    expect(made.load()).toEqual([]);
  });

  it("is due at its cron times, and at once from the deadline on; pause stops both", () => {
    const made = store();
    const id = (made.perform({ ...create, cron: "0 2 * * *" }, T0) as { id: string }).id;
    const job = () => made.load()[0]!;
    expect(dueTime(job(), T0 + 30 * 60_000)).toBeNull();
    expect(dueTime(job(), T0 + HOUR)).toBe(T0 + HOUR);
    expect(made.claimCheck(id, T0 + HOUR)).toMatchObject({ state: "pending" });
    expect(dueTime(job(), T0 + HOUR + 60_000)).toBeNull();
    expect(dueTime(job(), T0 + 2 * HOUR)).toBe(T0 + 2 * HOUR);
    made.perform({ operation: "pause", id }, T0);
    expect(routineStatus(job(), T0 + 3 * HOUR)).toBe("paused");
    expect(made.recordCheck(id, job().wait!, true)).toBe(false);
  });

  it("older saved schedules load and list as before; a wait block without a deadline is refused", () => {
    const made = store();
    const base = { createdAt: toSwiftDate(T0), baseline: toSwiftDate(T0), timezone: "UTC", state: "pending" };
    const old = [
      { ...base, id: "a", requestID: "a", kind: "once", task: "One: x", at: toSwiftDate(T0 + HOUR) },
      { ...base, id: "b", requestID: "b", kind: "recurring", task: "Disk: !./d.sh", cron: "* * * * *" },
    ];
    writeFileSync(made.file, JSON.stringify({ version: 1, routines: old }));
    const listed = (made.perform({ operation: "list" }, T0) as { routines: Record<string, unknown>[] }).routines;
    expect(listed.map((row) => row.kind)).toEqual(["once", "watch"]);
    expect(listed[1]).not.toHaveProperty("until");
    writeFileSync(made.file, JSON.stringify({ version: 1, routines: [{ ...old[1], wait: {} }] }));
    expect(() => made.load()).toThrow(/Invalid routine state/);
  });
});

describe("how a wait is shown", () => {
  const row = (state: NonNullable<RoutineView["wait"]>["state"], status = "pending"): RoutineView => ({
    id: "W", kind: "recurring", task: "Eval: !c", title: "Eval", schedule: "*/5 * * * *", cron: "*/5 * * * *", timezone: "UTC", status, next: new Date(T0).toISOString(),
    lastRun: new Date(T0).toISOString(), lastResult: "ok", wait: { command: "c", state, until: new Date(T0 + HOUR).toISOString(), lastCheck: new Date(T0).toISOString() },
  });

  it("waiting, check broken, done, failed and overdue each say so", () => {
    expect(standing(row("waiting"))).toEqual({ word: "Waiting", tone: "ok" });
    expect(standing(row("broken"))).toEqual({ word: "Check broken", tone: "bad" });
    expect(standing(row("done", "fired")).word).toBe("Done");
    expect(standing(row("failed", "fired")).word).toBe("Failed");
    expect(standing(row("overdue", "fired")).word).toBe("Overdue");
    expect(standing(row("waiting", "paused")).word).toBe("Paused");
    expect([groupOf(row("broken")), groupOf(row("failed", "fired")), groupOf(row("waiting"))]).toEqual(["attention", "done", "active"]);
    expect(kindOf(row("waiting"))).toBe("wait");
    expect(lastLine(row("waiting"), T0)?.word).toBe("Last check: still running");
    expect(lastLine(row("overdue", "fired"), T0)?.word).toBe("Deadline passed");
  });

  it("its chip in the background-work row carries its state and deadline; an ended one has no chip", () => {
    expect(routineChips([row("waiting")], "m")[0]!.routine).toMatchObject({ state: "waiting", deadline: T0 + HOUR });
    expect(routineChips([row("broken")], "m")[0]!.routine).toMatchObject({ state: "checkBroken" });
    expect(routineChips([row("done", "fired")], "m")).toEqual([]);
  });
});
