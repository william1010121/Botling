// A worker's own background command that ends after its cache window: the worker is not woken on a cold cache, the
// result goes to its owner once, and the command is never stopped for it. Fake heads and fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { workerCacheWindowMs } from "../../src/contract/worker-cache-window";
import { BACKGROUND_WAIT_CAP_MS, backgroundCapDecision } from "../../src/core/agent/background-cap";
import { CLAUDE_WORKER_KEEP_ALIVE_MS, claudeLateWindowMs } from "../../src/core/agent/claude-workers";
import { ClaudeHead, type HeadConfig } from "../../src/core/agent/head";
import { endNotices, HELD_WAKE_REASON, LATE_RETRY_MS, outputTail } from "../../src/core/agent/late-background";
import { WAIT_WAKE_LEAD, WORKER_COLD_SENTENCE } from "../../src/core/prompt-arch/notes";
import { settleAtLoad, WorkerCore } from "../../src/core/worker-core";
import { WorkerLedger } from "../../src/core/worker-core/ledger";
import { reportTag } from "../../src/core/worker-core/report";
import { deliverWorkerReport } from "../../src/core/bot/worker-report";
import { claudeHarness, type FakeHead } from "../claude-workers-fake";
import { claudeProc } from "../helpers/private-access";
import { until } from "../helpers";

const WINDOW = 600_000;
type Handoff = { task_id: string };
const made: ReturnType<typeof claudeHarness>["workers"][] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => { vi.useRealTimers(); for (const w of made.splice(0)) await w.close(); });
const wait = (ms = 20) => vi.advanceTimersByTimeAsync(ms);

async function open(options: Parameters<typeof claudeHarness>[1] = {}, dir?: string) {
  const h = claudeHarness(dir, { keepAliveFor: () => WINDOW, ...options });
  made.push(h.workers);
  const { task_id } = await h.workers.tool("app_handoff", { name: "Batch", instructions: "Run the batch" }) as Handoff;
  return { h, task_id, head: h.heads[0]! };
}
const start = (h: ReturnType<typeof claudeHarness>, head: FakeHead, id: string, title: string) =>
  h.say(head, { kind: "backgroundStarted", id, description: title, monitor: false });
const notice = (id: string, summary: string, file?: string) =>
  `<task-notification>\n<task-id>t-${id}</task-id>\n<tool-use-id>${id}</tool-use-id>\n${file ? `<output-file>${file}</output-file>\n` : ""}<status>completed</status>\n<summary>${summary}</summary>\n</task-notification>`;
/** A command ends as claude says it: the task notification, then its prompt through the hook; a blocked one gives an empty result. */
function end(h: ReturnType<typeof claudeHarness>, head: FakeHead, id: string, summary = `${id} completed (exit code 0)`, file?: string): boolean {
  h.say(head, { kind: "subagentEnded", id, status: "completed", summary });
  const held = head.handlers.onBackgroundWake!(notice(id, summary, file));
  if (held) h.say(head, { kind: "result", ok: true, text: `UserPromptSubmit operation blocked by hook:\n${HELD_WAKE_REASON}`, error: "", subtype: "success" });
  return held;
}
const outputFile = (text: string) => { const file = join(mkdtempSync(join(tmpdir(), "late-")), "out"); writeFileSync(file, text); return file; };

describe("while the report is still held for the command", () => {
  it("ends past the window: the worker is not woken, the report carries the result and its last words once, and nothing is stopped", async () => {
    const { h, task_id, head } = await open();
    start(h, head, "bg1", "mutation batch");
    h.result(head, "Started the batch; I will report.");
    await wait(WINDOW + 1);
    expect(end(h, head, "bg1", "mutation batch failed with exit code 3", outputFile("2 survivors\n"))).toBe(true);
    await wait();
    expect(h.reports).toHaveLength(1);
    const text = h.reports[0]!.text;
    for (const part of [task_id, WORKER_COLD_SENTENCE, "mutation batch failed with exit code 3", "Output file: ", "2 survivors", "Started the batch; I will report.", "Run the batch"]) expect(text).toContain(part);
    expect(text).not.toContain(HELD_WAKE_REASON);
    expect(text).not.toContain("To continue this worker");
    expect(head.sent).toHaveLength(1);
    expect(head.terminated).toBe(false);
    // Handed over: nothing left to say again after a restart.
    expect(h.workers.core.get(task_id)!.engineData.watched).toBeUndefined();
    await wait(60 * 60_000);
    expect(h.reports).toHaveLength(1);
  });

  it("ends at the window exactly: the same worker resumes; a millisecond later it does not", async () => {
    for (const [after, held] of [[WINDOW, false], [WINDOW + 1, true]] as const) {
      const { h, head } = await open();
      start(h, head, "bg1", "batch");
      h.result(head, "Started.");
      await wait(after);
      expect(end(h, head, "bg1")).toBe(held);
      await wait();
      expect(h.reports).toHaveLength(held ? 1 : 0);
    }
  });

  it("several commands give one report, when the last has ended; the others run on", async () => {
    const { h, head } = await open();
    start(h, head, "a", "first"); start(h, head, "b", "second");
    h.result(head, "Both running.");
    await wait(WINDOW + 1);
    expect(end(h, head, "a", "first completed (exit code 0)")).toBe(true);
    await wait(60_000);
    expect(h.reports).toEqual([]);
    expect(head.terminated || head.finished).toBe(false);
    expect(end(h, head, "b", "second failed with exit code 1")).toBe(true);
    await wait();
    expect(h.reports).toHaveLength(1);
    expect(h.reports[0]!.text).toContain("first completed (exit code 0)");
    expect(h.reports[0]!.text).toContain("second failed with exit code 1");
  });

  it("words already queued for the worker wake it anyway: the notice passes", async () => {
    const { h, task_id, head } = await open();
    start(h, head, "bg1", "batch");
    h.result(head, "Started.");
    await wait(WINDOW + 1);
    await h.workers.sendToWorker(task_id, "also check the log");
    expect(end(h, head, "bg1")).toBe(false);
  });

  it("words sent after one command ended past the window take its result with them", async () => {
    const { h, task_id, head } = await open();
    start(h, head, "a", "first"); start(h, head, "b", "second");
    h.result(head, "Both running.");
    await wait(WINDOW + 1);
    expect(end(h, head, "a", "first completed (exit code 0)")).toBe(true);
    await h.workers.sendToWorker(task_id, "how is it going");
    const sent = head.sent.at(-1)!.text;
    expect(sent).toContain("first completed (exit code 0)");
    expect(sent).toContain("how is it going");
  });

  it("the process dying says what never finished and which words it never read", async () => {
    const { h, task_id, head } = await open();
    start(h, head, "bg1", "mutation batch");
    h.result(head, "Started.");
    await h.workers.sendToWorker(task_id, "stop after the first file");
    head.exit(9);
    await wait();
    expect(h.reports).toHaveLength(1);
    expect(h.reports[0]!.text).toContain("mutation batch");
    expect(h.reports[0]!.text).toContain("never finished");
    expect(h.reports[0]!.text).toContain("stop after the first file");
    expect(h.reports[0]!.text).toContain("Started.");
  });

  it("the user stopping it hands on an end already held, once", async () => {
    const { h, task_id, head } = await open();
    start(h, head, "a", "first"); start(h, head, "b", "second");
    h.result(head, "Both running.");
    await wait(WINDOW + 1);
    end(h, head, "a", "first completed (exit code 0)");
    await h.workers.stopWorker(task_id);
    await wait(LATE_RETRY_MS * 3);
    const told = h.reports.filter((r) => r.text.includes("first completed (exit code 0)"));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain("This worker was stopped");
    expect(told[0]!.text).not.toContain("app_handoff");
  });
});

describe("after the report went out (the hold's cap)", () => {
  async function released(options: Parameters<typeof claudeHarness>[1] = {}) {
    const x = await open(options);
    start(x.h, x.head, "bg1", "long soak");
    claudeProc(x.h.workers, x.task_id).background.get("bg1")!.since = Date.now() - (BACKGROUND_WAIT_CAP_MS + 120_000);
    x.h.result(x.head, "The soak is running.");
    await wait();
    return x;
  }

  it("says the command still runs, keeps its process, and past the window hands the end to the owner once", async () => {
    const { h, head } = await released();
    expect(h.reports[0]!.text).toContain("Still running in the background");
    await wait(WINDOW + 1);
    expect(head.finished || head.terminated).toBe(false);
    expect(end(h, head, "bg1", "long soak completed (exit code 0)")).toBe(true);
    await wait();
    expect(h.reports).toHaveLength(2);
    expect(h.reports[1]!.text).toContain(WORKER_COLD_SENTENCE);
    expect(h.reports[1]!.text).toContain("long soak completed (exit code 0)");
    expect(h.reports[1]!.text).toContain("The soak is running.");
    await wait(WINDOW * 3);
    expect(h.reports).toHaveLength(2);
    expect(head.sent).toHaveLength(1);
  });

  it("inside the window the same worker takes it in a next run", async () => {
    const { h, head } = await released();
    await wait(60_000);
    expect(end(h, head, "bg1", "long soak completed (exit code 0)")).toBe(true);
    await wait();
    expect(h.reports).toHaveLength(1);
    expect(head.sent).toHaveLength(2);
    expect(head.sent[1]!.text).toContain("long soak completed (exit code 0)");
    h.result(head, "Collected.");
    await wait();
    expect(h.reports.map((r) => r.run)).toEqual([1, 2]);
  });

  it("a report the owner has not taken yet gets the end added: one report, not two", async () => {
    const x = await open();
    x.h.refuseReports();
    start(x.h, x.head, "bg1", "long soak");
    claudeProc(x.h.workers, x.task_id).background.get("bg1")!.since = Date.now() - (BACKGROUND_WAIT_CAP_MS + 120_000);
    x.h.result(x.head, "The soak is running.");
    await wait(WINDOW + 1);
    end(x.h, x.head, "bg1", "long soak completed (exit code 0)");
    await wait();
    x.h.acceptReports();
    x.h.workers.redeliver();
    expect(x.h.reports).toHaveLength(1);
    expect(x.h.reports[0]!.text).toContain("long soak completed (exit code 0)");
    expect(x.h.reports[0]!.text).toContain("The soak is running.");
  });

  it("the process dying is said once", async () => {
    const { h, head } = await released();
    head.exit(9);
    await wait(LATE_RETRY_MS * 3);
    expect(h.reports).toHaveLength(2);
    expect(h.reports[1]!.text).toContain("never finished");
  });
});

describe("handing over without losing or repeating", () => {
  const longAgo = (h: ReturnType<typeof claudeHarness>, task_id: string) => {
    for (const task of claudeProc(h.workers, task_id).background.values()) task.since = Date.now() - (BACKGROUND_WAIT_CAP_MS + 120_000);
  };
  const ledger = () => new WorkerLedger(join(mkdtempSync(join(tmpdir(), "late-ledger-")), "workers.json"));

  it("an end while a report waits in the owner's line is sent after it, and each result is read once", async () => {
    let core!: WorkerCore, queue = false;
    const offered: { text: string; extra: any }[] = [];
    const host: any = { turns: { turn: null, draining: null, next() {} }, group: { deliverTo: (_e: any, text: string, _u: any, extra: any) => { offered.push({ text, extra }); return { done: new Promise(() => {}) }; } },
      workers: { callInWork: { relay: () => undefined }, hostFacts: () => ({ engine: "claude" }), pluginBehind: () => ({}) } };
    const { h, task_id, head } = await open({ core: (options) => core = new WorkerCore({ ...options, store: ledger(),
      port: { ack: "none", deliver: (r) => (!queue ? "taken" : deliverWorkerReport(host, core, r, reportTag(r, "none")) ? "queued" : "busy") } }) });
    start(h, head, "a", "first"); start(h, head, "b", "second");
    longAgo(h, task_id);
    h.result(head, "Both running.");
    await wait(WINDOW + 1);
    queue = true;
    end(h, head, "a", "AAA-DONE");
    await wait();
    end(h, head, "b", "BBB-DONE");
    await wait(LATE_RETRY_MS * 2);
    const sent: string[] = [];
    for (let i = 0; i < 2; i++) {
      expect(offered).toHaveLength(i + 1);
      const dispatch = offered[i]!.extra.prepareReport();
      sent.push(`${offered[i]!.text}\n${dispatch.text}`);
      dispatch.settle(true);
      await wait(LATE_RETRY_MS * 2);
    }
    expect(sent[0]).toContain("AAA-DONE");
    expect(sent[1]).toContain("BBB-DONE");
    expect(sent[1]).not.toContain("AAA-DONE");
    expect(core.get(task_id)!.report.state).toBe("acknowledged");
  });

  it("a late note whose delivery failed twice is still carried by the next one", async () => {
    let core!: WorkerCore, queue = false;
    const offered: { text: string; extra: any }[] = [];
    const host: any = { turns: { turn: null, draining: null, next() {} }, group: { deliverTo: (_e: any, text: string, _u: any, extra: any) => { offered.push({ text, extra }); return { done: new Promise(() => {}) }; } },
      workers: { callInWork: { relay: () => undefined }, hostFacts: () => ({ engine: "claude" }), pluginBehind: () => ({}) } };
    const { h, task_id, head } = await open({ core: (options) => core = new WorkerCore({ ...options, store: ledger(),
      port: { ack: "none", deliver: (r) => (!queue ? "taken" : deliverWorkerReport(host, core, r, reportTag(r, "none")) ? "queued" : "busy") } }) });
    start(h, head, "a", "first"); start(h, head, "b", "second");
    longAgo(h, task_id);
    h.result(head, "Both running.");
    await wait(WINDOW + 1);
    queue = true;
    end(h, head, "a", "AAA-DONE");
    await wait();
    offered[0]!.extra.prepareReport().settle(false);
    await wait();
    h.workers.redeliver();
    await wait();
    offered.at(-1)!.extra.prepareReport().settle(false);
    await wait();
    expect(core.get(task_id)!.report.state).toBe("unresolved");
    end(h, head, "b", "BBB-DONE");
    await wait(LATE_RETRY_MS * 2);
    expect(core.get(task_id)!.report.text).toContain("AAA-DONE");
    expect(core.get(task_id)!.report.text).toContain("BBB-DONE");
  });

  it("an end in a run with its own app_wait reaches the owner after the wait, not the parked report", async () => {
    let core!: WorkerCore;
    const { h, task_id, head } = await open({ core: (options) => core = new WorkerCore({ ...options, store: ledger(), waits: { create: () => "routine-1", cancel() {} } }) });
    start(h, head, "a", "first");
    await core.registerWait(task_id, { label: "remote job", command: "true", handover: "collect x" });
    h.result(head, "Waiting.");
    await wait(WINDOW + 1);
    end(h, head, "a", "AAA-DONE");
    await wait(LATE_RETRY_MS * 3);
    // Its own wait goes first.
    expect(h.reports).toEqual([]);
    await core.sendToWorker(task_id, `${WAIT_WAKE_LEAD}is over)`);
    await wait();
    h.result(h.heads.at(-1)!, "Collected the remote job.");
    await wait(LATE_RETRY_MS * 3);
    expect(h.reports.filter((r) => r.text.includes("AAA-DONE"))).toHaveLength(1);
  });

  it("an end inside the window does not resume over a report the owner has not taken", async () => {
    const { h, task_id, head } = await open();
    h.refuseReports();
    start(h, head, "bg1", "long soak");
    longAgo(h, task_id);
    h.result(head, "The soak is running.");
    await wait();
    end(h, head, "bg1", "long soak completed (exit code 0)");
    await wait();
    expect(head.sent).toHaveLength(1);
    h.acceptReports();
    h.workers.redeliver();
    expect(h.reports[0]!.text).toContain("The soak is running.");
    expect(h.reports[0]!.text).toContain("long soak completed (exit code 0)");
  });

  it("an end while a turn is under way is left to claude, though an earlier report is held", async () => {
    const { h, head } = await open();
    start(h, head, "bg1", "batch");
    h.result(head, "Started.");
    h.say(head, { kind: "delta", text: "another turn" });
    await wait(WINDOW + 1);
    expect(head.handlers.onBackgroundWake!(notice("bg1", "done"))).toBe(false);
  });
});

describe("a stopped worker", () => {
  const at = () => join(mkdtempSync(join(tmpdir(), "late-ledger-")), "workers.json");
  async function parked(file = at(), dir?: string) {
    let core!: WorkerCore;
    const options: Parameters<typeof claudeHarness>[1] = { core: (o, legacy) => core = new WorkerCore({ ...o, store: new WorkerLedger(file, legacy), waits: { create: () => "routine-1", cancel() {} } }) };
    const x = await open(options, dir);
    start(x.h, x.head, "a", "first");
    await core.registerWait(x.task_id, { label: "remote job", command: "true", handover: "collect x" });
    // Past the report's hold for the command: the run ends now, parked on its wait.
    claudeProc(x.h.workers, x.task_id).background.get("a")!.since = Date.now() - (BACKGROUND_WAIT_CAP_MS + 120_000);
    x.h.result(x.head, "Waiting.");
    await wait(1_000);
    expect(core.get(x.task_id)!.status).not.toBe("running");
    return { ...x, core, options, file };
  }

  for (const [how, ends] of [["stopWorker", "before"], ["stopWorker", "after"], ["cancel", "before"]] as const) {
    it(`parked in app_wait, ${how}, its command ending ${ends} that inside the window: not resumed, and said to be stopped`, async () => {
      const { h, task_id, head, core } = await parked();
      if (ends === "before") end(h, head, "a", "AAA-DONE");
      await wait();
      await core[how](task_id);
      await wait();
      if (ends === "after") end(h, head, "a", "AAA-DONE");
      await wait(LATE_RETRY_MS * 3);
      expect(h.heads.flatMap((x) => x.sent.map((s) => s.text)).join("\n")).not.toContain("AAA-DONE");
      const told = h.reports.filter((r) => r.text.includes("AAA-DONE"));
      expect(told).toHaveLength(1);
      expect(told[0]!.text).toContain("This worker was stopped");
      expect(told[0]!.text).not.toContain("Start a fresh worker");
    });
  }

  it("stays stopped over a restart, until a later message runs it again", async () => {
    const first = await parked();
    await first.core.stopWorker(first.task_id);
    await first.h.workers.close();
    const h = claudeHarness(first.h.dir, { keepAliveFor: () => WINDOW, ...first.options });
    made.push(h.workers);
    expect(h.workers.core.get(first.task_id)!.engineData.stopped).toBe(true);
    await h.workers.sendToWorker(first.task_id, "go on");
    expect(h.workers.core.get(first.task_id)!.engineData.stopped).toBeUndefined();
  });

  it("a wait that ends by itself is no stop; an end held up past the window then goes to the owner, without a wake", async () => {
    const { h, task_id, head, core } = await parked();
    end(h, head, "a", "AAA-DONE");
    await wait(WINDOW + LATE_RETRY_MS);
    core.releaseWait(task_id, "routine-1", "the wait is over");
    await wait(LATE_RETRY_MS * 3);
    expect(head.sent).toHaveLength(1);
    const told = h.reports.filter((r) => r.text.includes("AAA-DONE"));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain("It was not resumed.");
    expect(told[0]!.text).toContain("Start a fresh worker");
    expect(core.get(task_id)!.engineData.stopped).toBeUndefined();
  });
});

describe("the app going away", () => {
  for (const released of [true, false]) {
    it(`keeps what it watched (${released ? "report already out" : "report held"}) and says it at the next start`, async () => {
      // The app's own ledger (the old journal keeps no engine data).
      const at = mkdtempSync(join(tmpdir(), "late-ledger-"));
      const core: Parameters<typeof claudeHarness>[1] = { core: (options, legacy) => new WorkerCore({ ...options, store: new WorkerLedger(join(at, "workers.json"), legacy) }) };
      const first = await open(core);
      start(first.h, first.head, "bg1", "long soak");
      if (released) claudeProc(first.h.workers, first.task_id).background.get("bg1")!.since = Date.now() - (BACKGROUND_WAIT_CAP_MS + 120_000);
      first.h.result(first.head, "Running.");
      await wait();
      await first.h.workers.close();
      const h = claudeHarness(first.h.dir, { keepAliveFor: () => WINDOW, ...core });
      made.push(h.workers);
      const record = h.workers.core.get(first.task_id)!;
      expect(record.report.text).toContain("long soak");
      expect(record.report.text).toContain("never finished");
      expect(record.engineData.watched).toBeUndefined();
      h.workers.redeliver();
      // A held report is still one nobody has had: it goes to the owner now.
      expect(h.reports).toHaveLength(1);
      expect(record.report.text).toContain("Running.");
    });
  }

  it("an end held for the report is owed to the owner after a crash", () => {
    const record: any = { status: "running", engineData: { watched: { running: ["b"], ended: ["- a completed"] } }, report: { state: "none", text: null }, run: 1 };
    expect(settleAtLoad(record, "crash", 1)).toBe(true);
    expect(record.report.text).toContain("- a completed");
    expect(record.report.text).toContain('"b" never finished');
    expect(record.report.state).toBe("pending");
    expect(record.engineData.outlivedWait).toBe(true);
    const odd: any = { status: "running", engineData: { watched: { running: "oops", ended: [5, "- c completed"] } }, report: { state: "none", text: null }, run: 1 };
    expect(settleAtLoad(odd, "crash", 1)).toBe(true);
    expect(odd.report.text).toContain("- c completed");
    expect(odd.report.text).not.toContain("never finished:");
    const done: any = { status: "done", engineData: { watched: { running: [], ended: ["- a completed"] } }, report: { state: "acknowledged", text: "words", status: "done" }, run: 1 };
    expect(settleAtLoad(done, "restart", 1)).toBe(true);
    expect(done.report).toMatchObject({ state: "pending", attempts: 0 });
    expect(done.report.text).toContain("- a completed");
    expect(done.report.text).toContain("words");
  });
});

// 2026-12-27: a worker's command (`python3 build.py; ls -l`, the `ls` an eza alias reading an open stdin) never exited;
// its finished report was held for it, and the app's restart then dropped it.
describe("a held report behind a command that says nothing more", () => {
  const QUIET = 10 * 60_000;
  /** One slot: a second worker waits for this one's run to be over, as anything that depends on it does. */
  async function held(options: Parameters<typeof claudeHarness>[1] = {}, file: string | null = outputFile("skipped by capacity\n"), monitor = false) {
    const notes: { id: string; text: string }[] = [];
    const taking = { notes: true };
    let core!: WorkerCore;
    const at = mkdtempSync(join(tmpdir(), "late-ledger-"));
    const all: Parameters<typeof claudeHarness>[1] = { maxRunning: 1,
      core: (o, legacy) => core = new WorkerCore({ ...o, store: new WorkerLedger(join(at, "workers.json"), legacy),
        note: (note, text) => { if (!taking.notes) return false; notes.push({ id: note.id, text }); return true; } }), ...options };
    const x = await open(all);
    x.h.say(x.head, { kind: "backgroundStarted", id: "bg1", description: "build the zip", monitor });
    if (file) x.h.say(x.head, { kind: "toolResult", id: "bg1", output: "", failed: false, launch: { outputFile: file } } as any);
    await x.h.workers.tool("app_handoff", { name: "Next", instructions: "Use the zip" });
    x.h.result(x.head, "Done: the zip is written.");
    await wait();
    expect(x.h.reports).toEqual([]);
    expect(x.h.heads).toHaveLength(1);
    return { ...x, file, notes, taking, core, options: all };
  }
  const notReleased = (x: Awaited<ReturnType<typeof held>>) => {
    expect(x.h.reports).toEqual([]);
    expect(x.h.heads).toHaveLength(1);
    expect(x.core.get(x.task_id)!.status).toBe("running");
  };

  it("tells the owner the report once the output has been quiet, and releases nothing that waits for the worker", async () => {
    const x = await held();
    await wait(QUIET - 60_000);
    expect(x.notes).toEqual([]);
    await wait(120_000);
    expect(x.notes).toHaveLength(1);
    for (const part of [x.task_id, "Done: the zip is written.", "still running", "build the zip", "incomplete"]) expect(x.notes[0]!.text).toContain(part);
    notReleased(x);
    expect(x.head.terminated || x.head.finished).toBe(false);
    await wait(QUIET * 2);
    expect(x.notes).toHaveLength(1);
    notReleased(x);
  });

  it("an app that goes away after the note hands the report on once at the next start, as one nobody has had", async () => {
    const x = await held();
    await wait(QUIET + 60_000);
    expect(x.notes).toHaveLength(1);
    await x.h.workers.close();
    const h = claudeHarness(x.h.dir, x.options);
    made.push(h.workers);
    const record = h.workers.core.get(x.task_id)!;
    expect(record.status).toBe("interrupted");
    // Not "none": a restart does not also list this worker as having no result (bot/restart.ts `adoptRestart`).
    expect(record.report.state).toBe("pending");
    h.workers.redeliver();
    await wait(LATE_RETRY_MS * 3);
    h.workers.redeliver();
    const reports = h.reports.filter((report) => report.text.includes("Done: the zip is written."));
    expect(reports).toHaveLength(1);
    expect(reports[0]!.text.split("Done: the zip is written.")).toHaveLength(2);
    expect(x.notes).toHaveLength(1);
  });

  it("the command's real end past the window releases it, and reaches the owner once", async () => {
    const x = await held();
    await wait(QUIET + 60_000);
    expect(end(x.h, x.head, "bg1", "build killed")).toBe(true);
    await wait(LATE_RETRY_MS * 3);
    expect(x.h.reports).toHaveLength(1);
    expect(x.h.reports[0]!.text.split("build killed")).toHaveLength(2);
    expect(x.h.reports[0]!.text).toContain("Done: the zip is written.");
    expect(x.h.heads).toHaveLength(2);
    expect(x.notes).toHaveLength(1);
  });

  it("the command ending inside the window after the note wakes the worker, and one report releases what waits", async () => {
    const x = await held({ keepAliveFor: () => 60 * 60_000 });
    await wait(QUIET + 60_000);
    expect(x.notes).toHaveLength(1);
    expect(end(x.h, x.head, "bg1", "build done")).toBe(false);
    notReleased(x);
    x.h.say(x.head, { kind: "init", sessionId: "" });
    x.h.result(x.head, "The zip is verified.");
    await wait(QUIET * 2);
    expect(x.h.reports).toHaveLength(1);
    expect(x.h.reports[0]!.text.split("Done: the zip is written.")).toHaveLength(2);
    expect(x.h.reports[0]!.text).toContain("The zip is verified.");
    expect(x.h.heads).toHaveLength(2);
    expect(x.notes).toHaveLength(1);
  });

  it("an owner that never takes the note does not keep the report past the long cap", async () => {
    const x = await held();
    x.taking.notes = false;
    await wait(BACKGROUND_WAIT_CAP_MS + 120_000);
    expect(x.h.reports).toHaveLength(1);
    expect(x.h.heads).toHaveLength(2);
  });

  it("the long cap releases it, saying the command still runs", async () => {
    const x = await held();
    await wait(BACKGROUND_WAIT_CAP_MS + 120_000);
    expect(x.h.reports).toHaveLength(1);
    expect(x.h.reports[0]!.text).toContain("Still running in the background");
    expect(x.h.heads).toHaveLength(2);
    expect(x.head.terminated).toBe(false);
  });

  it("stopping the worker releases it, and no note or held report follows", async () => {
    const x = await held();
    await x.h.workers.stopWorker(x.task_id);
    await wait(QUIET * 2);
    expect(x.notes).toEqual([]);
    expect(x.h.heads).toHaveLength(2);
    expect(JSON.stringify(x.core.get(x.task_id)!.engineData.watched ?? null)).not.toContain("Done: the zip is written.");
  });

  it("offers the note again when the owner cannot take it", async () => {
    const x = await held();
    x.taking.notes = false;
    await wait(QUIET + 60_000);
    x.taking.notes = true;
    await wait(LATE_RETRY_MS * 2);
    expect(x.notes).toHaveLength(1);
    notReleased(x);
  });

  it("words queued for the worker go first; its next report is told after a new quiet time", async () => {
    const x = await held();
    await x.h.workers.sendToWorker(x.task_id, "also check the log");
    await wait(QUIET + 60_000);
    expect(x.notes).toEqual([]);
    x.h.say(x.head, { kind: "command", id: x.head.sent.at(-1)!.uuid, state: "started" });
    x.h.say(x.head, { kind: "init", sessionId: "" });
    x.h.result(x.head, "The log is clean.");
    await wait(QUIET + 60_000);
    expect(x.notes).toHaveLength(1);
    expect(x.notes[0]!.text).toContain("Done: the zip is written.");
    expect(x.notes[0]!.text).toContain("The log is clean.");
    notReleased(x);
  });

  it("tells it also when the command's later end would not be handed on (late path off)", async () => {
    const x = await held({ keepAliveFor: () => null });
    await wait(QUIET + 60_000);
    expect(x.notes).toHaveLength(1);
    notReleased(x);
  });

  it("says nothing while the command still prints", async () => {
    const x = await held();
    for (let i = 0; i < 4; i++) {
      await wait(QUIET / 2);
      utimesSync(x.file!, new Date(Date.now()), new Date(Date.now()));
    }
    expect(x.notes).toEqual([]);
    await wait(QUIET + 60_000);
    expect(x.notes).toHaveLength(1);
  });

  for (const [what, file, monitor] of [
    ["a Monitor", outputFile("watching\n"), true],
    ["a command whose output cannot be read", null, false],
  ] as const) {
    it(`says nothing for ${what}`, async () => {
      const x = await held({}, file, monitor);
      await wait(QUIET * 2);
      expect(x.notes).toEqual([]);
      notReleased(x);
    });
  }

  for (const late of ["on", "off"] as const) {
    it(`the app going away after the note keeps the run interrupted and the report for the owner (late path ${late})`, async () => {
      const first = await held(late === "off" ? { keepAliveFor: () => null } : {});
      await wait(QUIET + 60_000);
      await first.h.workers.close();
      const h = claudeHarness(first.h.dir, { keepAliveFor: () => WINDOW, ...first.options });
      made.push(h.workers);
      h.workers.redeliver();
      expect(h.workers.core.get(first.task_id)!.status).toBe("interrupted");
      const own = h.reports.filter((report) => report.id === first.task_id);
      expect(own).toHaveLength(1);
      expect(own[0]!.text).toContain("Done: the zip is written.");
    });
  }
});

/** The options the bot builds from the user's saved `workerCacheWindow`. */
const saved = (config: Record<string, number | "none">): Parameters<typeof claudeHarness>[1] => ({
  keepAliveFor: (model) => workerCacheWindowMs(config, "claude", model), lateWindowFor: (model) => claudeLateWindowMs(config, model),
});
const LONG = { command: "soak", run_in_background: true, timeout: 7_200_000 };
/** The head's cap hook for a background Bash, as the CLI would ask it. */
const capped = (head: FakeHead, extra: object = {}) => backgroundCapDecision(
  { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: LONG, ...extra }, head.handlers.lateBackground?.() === true);

describe("which Claude workers have the late path, and so no cap", () => {
  it("nothing set: 50 minutes is the window; the command keeps its timeout and a later end goes to the owner", async () => {
    const { h, task_id, head } = await open(saved({}));
    expect(capped(head)).toEqual({});
    start(h, head, "bg1", "long soak");
    h.result(head, "Started.");
    await wait(CLAUDE_WORKER_KEEP_ALIVE_MS + 120_000);
    expect(head.finished || head.terminated).toBe(false);
    expect(end(h, head, "bg1", "long soak completed (exit code 0)")).toBe(true);
    await wait();
    expect(h.reports.at(-1)!.text).toContain(WORKER_COLD_SENTENCE);
    expect(head.sent).toHaveLength(1);
    // Nothing set stays "no limit" for a follow-up: it is not refused.
    await wait(2 * 3600_000);
    await h.workers.sendToWorker(task_id, "one more thing");
    expect(h.workers.core.get(task_id)!.status).toBe("running");
  });

  it('"none": the late path is off and the cap stays', async () => {
    const { h, head } = await open(saved({ "claude/sonnet": "none" }));
    expect((capped(head) as any).hookSpecificOutput.updatedInput.timeout).toBe(BACKGROUND_WAIT_CAP_MS);
    start(h, head, "bg1", "batch");
    h.result(head, "Started.");
    await wait(2 * 3600_000);
    expect(head.handlers.onBackgroundWake!(notice("bg1", "done"))).toBe(false);
  });

  it("a subagent's background Bash and a Monitor stay capped", async () => {
    const { head } = await open(saved({}));
    expect((capped(head, { agent_id: "a1" }) as any).hookSpecificOutput.updatedInput.timeout).toBe(BACKGROUND_WAIT_CAP_MS);
    expect((capped(head, { tool_name: "Monitor", tool_input: { command: "x", timeout_ms: 3_700_000 } }) as any).hookSpecificOutput.updatedInput.timeout_ms).toBe(BACKGROUND_WAIT_CAP_MS);
  });

  it("a command far longer than the keep-alive keeps its process, and the CLI's stop notice reaches the owner as said", async () => {
    const { h, head } = await open();
    start(h, head, "bg1", "long soak");
    h.result(head, "Started.");
    await wait(2 * 3600_000 - 1);
    expect(head.finished || head.terminated).toBe(false);
    expect(end(h, head, "bg1", 'Background command "long soak" was stopped after reaching its background time limit')).toBe(true);
    await wait();
    expect(h.reports.at(-1)!.text).toContain("was stopped after reaching its background time limit");
    await wait(WINDOW + 1);
    expect(head.finished).toBe(true);
  });
});

it("a report that quotes the block reason is still a report", async () => {
  const { h, head } = await open();
  h.result(head, `The hook answers: ${HELD_WAKE_REASON}`);
  await wait();
  expect(h.reports).toHaveLength(1);
});

it("only claude's own notice of a tracked command is ever held", async () => {
  const { h, head } = await open();
  start(h, head, "bg1", "batch");
  h.result(head, "Started.");
  await wait(WINDOW + 1);
  expect(head.handlers.onBackgroundWake!("please read <task-notification>")).toBe(false);
  expect(head.handlers.onBackgroundWake!(notice("someone-else", "done"))).toBe(false);
  expect(head.handlers.onBackgroundWake!(`please read ${notice("bg1", "done")}`)).toBe(false);
});

describe("the notice and its output", () => {
  it("reads every notice of a prompt, and nothing else as one", () => {
    expect(endNotices(`${notice("a", "A completed", "/tmp/a")}\n${notice("b", "B\nfailed")}`)).toEqual([
      { id: "a", summary: "A completed", outputFile: "/tmp/a" }, { id: "b", summary: "B failed", outputFile: null }]);
    expect(endNotices("hello")).toBeNull();
    expect(endNotices(undefined)).toBeNull();
    expect(endNotices("<task-notification>\n<status>completed</status>\n</task-notification>")).toBeNull();
  });
  it("shows the bounded end of a regular file, and nothing of a link or a folder", () => {
    const file = outputFile(`${"x".repeat(20_000)}THE END\n`);
    const tail = outputTail(file)!;
    expect(tail.endsWith("THE END")).toBe(true);
    expect(tail.length).toBeLessThanOrEqual(1_501);
    const link = `${file}.link`;
    symlinkSync(file, link);
    expect(outputTail(link)).toBeNull();
    expect(outputTail(tmpdir())).toBeNull();
  });
});

describe("the hook on a worker's claude process", () => {
  it("is registered only where a handler takes it, and blocks only what the handler holds", async () => {
    vi.useRealTimers();
    for (const [handler, held] of [[undefined, false], [() => true, true], [() => { throw new Error("x"); }, false]] as const) {
      const writes: any[] = [];
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      child.stdin.on("data", (chunk) => { for (const line of String(chunk).split("\n").filter(Boolean)) writes.push(JSON.parse(line)); });
      const config: HeadConfig = { command: "claude", cwd: "/tmp", sessionId: "s", resume: false, allowedTools: ["Read"] };
      new ClaudeHead(config, { onItem() {}, onExit() {}, ...(handler ? { onBackgroundWake: handler } : {}) },
        { platform: "test", verified: true, spawn: () => ({ pid: 1, child, terminate: async () => ({ killed: [], forced: false }) }) } as any).start();
      const hooks = writes[0].request.hooks;
      expect(!!hooks.UserPromptSubmit).toBe(!!handler);
      if (!handler) continue;
      child.stdout.write(`${JSON.stringify({ type: "control_request", request_id: "h1", request: { subtype: "hook_callback", callback_id: hooks.UserPromptSubmit[0].hookCallbackIds[0], input: { prompt: "p" } } })}\n`);
      const answer: any = await until(() => writes.find((w) => w.response?.request_id === "h1"), { what: "the hook answer" });
      expect(answer.response.response).toEqual(held ? { decision: "block", reason: HELD_WAKE_REASON } : {});
    }
  });
});
