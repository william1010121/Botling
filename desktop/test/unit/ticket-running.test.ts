// Ticket mode's 在跑 (core/bot/running.ts): workers and registered runs grouped by matter, one wake-up per event also
// over a restart, and none beside a worker's own report; and the filing around it (復原, 另開一張, merged reports).
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fileReply, partReports, reorganise, ticketBoard, undoReorganise, unfileReply } from "../../plugin-sdk/tickets/chat";
import { liveApprovalCommand } from "../../src/contract/live-source";
import { BotRunning, SLOW_READ_MS, STALL_MS, type RunningHost } from "../../src/core/bot/running";
import { BotTickets } from "../../src/core/bot/tickets";
import { BotWorkers } from "../../src/core/bot/workers";
import { SubagentBook, jobOf } from "../../src/core/subagents";
import { tempDir } from "../helpers";
import { foreign } from "../helpers/typed-fakes";

interface FakeRow { id: string; title: string; status: string; group: string; startedAt: number; endedAt: number | null }

function world(dir = tempDir("running")) {
  const rows: FakeRow[] = [], reports = new Map<string, { report: { state: string } }>(), allowed = new Set<string>();
  const clock = { at: 1_000_000 };
  const output: { text: string; fail: boolean; b?: string } = { text: "step 1/10", fail: false };
  const woken: { text: string; end: (status?: string) => void; turn: { done: Promise<string>; carries?: unknown[] } }[] = [];
  const settings = { ticketMode: true };
  const facts = { readOnly: false };
  const host = foreign<RunningHost>({
    settings, turn: null,
    get readOnly() { return facts.readOnly; },
    id: "bot-a", profile: { storeDir: dir, folder: dir, problem: null }, log: () => {}, updated: () => {}, problem: null, shuttingDown: false,
    cards: { commandApproval: (command: string) => ({ folder: dir, approved: allowed.has(command) }), approveCommand: (command: string) => { allowed.add(command); } },
    deliverTo: (_head: unknown, text: string) => {
      let resolve = (_status: string) => {};
      const turn: { done: Promise<string>; carries?: unknown[] } = { done: new Promise<string>(done => { resolve = done; }) };
      woken.push({ text, end: (status = "done") => resolve(status), turn });
      return turn;
    },
    members: [{ workers: { workerViews: reports } }],
    subagentRowBook: { subagentRows: () => rows.map(row => ({
      id: row.id, title: row.title, status: row.status, group: { id: `g:${row.group.toLowerCase()}`, title: row.group },
      startedAt: row.startedAt, endedAt: row.endedAt,
    })) },
    routines: { reachableHead: () => ({}) },
  });
  const running = () => new BotRunning(host, () => clock.at, async (...args: unknown[]) => {
    if (output.fail) throw new Error("no such file");
    // `b.log` can say something else than the other sources.
    return JSON.stringify(args).includes("b.log") ? output.b ?? output.text : output.text;
  });
  const worker = (id: string, group: string, status = "running") => {
    const row = { id, title: id, status, group, startedAt: clock.at, endedAt: status === "running" ? null : clock.at };
    rows.push(row);
    return row;
  };
  const finish = (row: FakeRow) => { clock.at += 1000; row.status = "completed"; row.endedAt = clock.at; };
  return { dir, clock, output, rows, reports, allowed, woken, worker, finish, running, settings, facts, host };
}

/** A slow read of the runs is due again. */
async function later(app: ReturnType<typeof world>, running: BotRunning, ms = SLOW_READ_MS) {
  app.clock.at += ms;
  await running.tick();
}

describe("grouping by matter", () => {
  it("puts a matter's workers, runs and next step in one entry, with numbers only from the source", async () => {
    const app = world(), running = app.running();
    app.worker("check", "SPDIM");
    app.worker("figure", "Paper");
    running.run({ name: "train", matter: "SPDIM", source: "train.log" }, "claude");
    running.run({ name: "sweep", matter: "spdim" }, "claude");
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
    app.output.text = "569/800";
    await running.tick();
    const view = running.view();
    expect(view.map(matter => [matter.title, matter.rows.map(row => row.kind)])).toEqual([["SPDIM", ["worker", "run", "run", "next"]], ["Paper", ["worker"]]]);
    expect(view[0]!.rows[1]).toMatchObject({ state: "running", current: 569, total: 800 });
    expect(view[0]!.rows[2]).not.toHaveProperty("percent");
    expect(view[0]!.rows[2]).not.toHaveProperty("current");
  });

  it("refuses a next step when nothing of that matter runs", () => {
    expect(() => world().running().after({ matter: "Nothing", text: "then this" }, "claude")).toThrow("Nothing is running");
  });
});

describe("waking", () => {
  it("wakes once when everything a next step waits for has ended, also after a restart", async () => {
    const app = world(), running = app.running();
    const check = app.worker("check", "SPDIM");
    running.run({ name: "train", matter: "SPDIM", source: "train.log" }, "claude");
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
    await running.tick();
    app.output.text = "800/800\nDONE";
    await later(app, running);
    expect(app.woken).toHaveLength(0);
    app.finish(check);
    await running.tick();
    await running.tick();
    expect(app.woken).toHaveLength(1);
    expect(app.woken[0]!.text).toContain("put it in the paper");
    // A new process over the same files: nothing is told again, and the step of the turn that was lost stays, not done.
    const again = app.running();
    await later(app, again);
    await later(app, again);
    expect(app.woken).toHaveLength(1);
    expect(again.view()[0]!.rows.at(-1)).toMatchObject({ kind: "next", state: "undone", name: "put it in the paper" });
  });

  it("tells of a failure and of a stall once each", async () => {
    const app = world(), running = app.running();
    running.run({ name: "train", matter: "SPDIM", source: "train.log" }, "claude");
    await running.tick();
    await later(app, running, STALL_MS + 1);
    await later(app, running);
    expect(app.woken.map(wake => wake.text.includes("stalled"))).toEqual([true]);
    expect(running.view()[0]!.rows[0]!.state).toBe("stalled");
    app.output.text = "FAILED out of memory";
    await later(app, running);
    await later(app, app.running());
    expect(app.woken).toHaveLength(2);
    expect(app.woken[1]!.text).toContain("failed");
  });

  it("leaves it to the worker's report turn while that report is on its way", async () => {
    const app = world(), running = app.running();
    const check = app.worker("check", "SPDIM");
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
    app.finish(check);
    app.reports.set("check", { report: { state: "pending" } });
    await running.tick();
    expect(app.woken).toHaveLength(0);
    let end = () => {};
    const note = running.reportNote(foreign({ report: true, done: new Promise<void>(resolve => { end = resolve; }) }));
    expect(note).toContain("put it in the paper");
    app.reports.set("check", { report: { state: "delivered" } });
    await running.tick();
    expect(app.woken).toHaveLength(0);
    end();
  });

  it("does not wake for a run the bot ends itself, and hands the next step back", () => {
    const app = world(), running = app.running();
    const { id } = running.run({ name: "train", matter: "SPDIM" }, "claude") as { id: string };
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
    expect(running.run({ id, state: "done" }, "claude").next).toContain("put it in the paper");
    void running.tick();
    expect(app.woken).toHaveLength(0);
    expect(running.view()).toEqual([]);
  });
});

describe("a source that cannot be read", () => {
  it("says so, and says when the host is not allowed yet", async () => {
    const app = world(), running = app.running();
    app.output.fail = true;
    running.run({ name: "train", matter: "A", source: "gone.log" }, "claude");
    expect(running.run({ name: "far", matter: "A", source: "ssh:lab:~/train.log" }, "claude").note).toContain("not allowed");
    await running.tick();
    expect(running.view()[0]!.rows.map(row => row.state)).toEqual(["unreadable", "approve"]);
    expect(running.view()[0]!.rows[1]!.host).toBe("lab");
    app.allowed.add(liveApprovalCommand("lab"));
    app.output.fail = false;
    await later(app, running);
    expect(running.view()[0]!.rows[1]!.state).toBe("running");
    expect(app.woken).toHaveLength(0);
  });
});

const file = (folder: string, reply: string, tag: NonNullable<Parameters<typeof fileReply>[1]["tag"]>) =>
  fileReply(folder, { bot: "bot-a", reply, words: "w", tag });
const cards = (folder: string) => ticketBoard(folder).map(card => [card.id, card.state, card.conclusion, card.messages.map(row => row.reply)]);

describe("filing into an existing ticket", () => {
  it("takes it back, or gives it its own ticket, and one undo restores the filing", async () => {
    const folder = tempDir("filing");
    await file(folder, "r1", { id: "new", title: "Others", state: "open", conclusion: "Before." });
    await file(folder, "r2", { id: "T-01", state: "done", conclusion: "SPDIM wins." });
    const filed = cards(folder);
    await unfileReply(folder, "r2", false);
    expect(cards(folder)).toEqual([["T-01", "open", "Before.", ["r1"]]]);
    await undoReorganise(folder);
    expect(cards(folder)).toEqual(filed);
    await unfileReply(folder, "r2", true);
    expect(cards(folder)).toEqual([["T-01", "open", "Before.", ["r1"]], ["T-02", "done", "SPDIM wins.", ["r2"]]]);
  });

  it("removes a ticket the reply itself made", async () => {
    const folder = tempDir("filing");
    await file(folder, "r1", { id: "new", title: "Once" });
    await unfileReply(folder, "r1", false);
    expect(cards(folder)).toEqual([]);
  });

  it("finds each merged ticket's report under the ticket it was merged into", async () => {
    const folder = tempDir("filing");
    for (const [reply, title] of [["r1", "a"], ["r2", "b"], ["r3", "c"]] as const) await file(folder, reply, { id: "new", title });
    const report = (id: string, name: string) => writeFileSync(join(folder, ".bot", "tickets", id, name), "# r");
    report("T-02", "report.md");
    report("T-02", "report.html");
    await reorganise(folder, [{ op: "merge", from: ["T-02", "T-03"], into: "T-01" }]);
    // The shape of a merged project: tickets/T-xx/merged/T-yy/report.{html,md}, nested once merged again.
    mkdirSync(join(folder, ".bot", "tickets", "T-01", "merged", "T-03", "merged", "T-09"), { recursive: true });
    writeFileSync(join(folder, ".bot", "tickets", "T-01", "merged", "T-03", "merged", "T-09", "report.html"), "<p>r</p>");
    const found = partReports(folder, "T-01", ["T-02", "T-03", "T-09"]);
    expect(found[0]).toBe(join(folder, ".bot", "tickets", "T-01", "merged", "T-02", "report.md"));
    expect(found[1]).toBeNull();
    expect(found[2]).toContain(join("merged", "T-09", "report.html"));
  });
});

const settled = () => new Promise(resolve => setImmediate(resolve));
/** A run with a recorded step, finished: the app has just woken the bot. */
async function woke() {
  const app = world(), running = app.running();
  const { id } = running.run({ name: "train", matter: "SPDIM", source: "train.log" }, "claude") as { id: string };
  running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
  app.output.text = "DONE";
  await running.tick();
  expect(app.woken).toHaveLength(1);
  return { app, running, id };
}
const next = (running: BotRunning) => running.view().flatMap(matter => matter.rows).find(row => row.kind === "next");

describe("the user's next step is never lost", () => {
  it("leaves once the woken turn ended done, and stays as not done after any other end", async () => {
    const done = await woke();
    done.app.woken[0]!.end("done");
    await settled();
    expect(done.running.view()).toEqual([]);
    for (const status of ["failed", "stopped"]) {
      const { app, running } = await woke();
      app.woken[0]!.end(status);
      await settled();
      await later(app, running);
      expect(next(running)).toMatchObject({ state: "undone" });
      expect(app.woken).toHaveLength(1);
    }
  });

  it("is cleared by the app's own retry that succeeds, not by one after the user spoke", async () => {
    const retried = await woke();
    retried.app.woken[0]!.end("stopped");
    await settled();
    // The app's retry is made with what the cut-off turn carried (progress.ts).
    const carries = retried.app.woken[0]!.turn.carries;
    retried.running.resume(foreign({ origin: "app", automaticRecovery: true, carries, done: Promise.resolve("done") }));
    await settled();
    expect(retried.running.view()).toEqual([]);
    const spoke = await woke();
    spoke.app.woken[0]!.end("stopped");
    await settled();
    spoke.running.resume(foreign({ origin: "user", done: Promise.resolve("done") }));
    spoke.running.resume(foreign({ origin: "app", automaticRecovery: true, carries: spoke.app.woken[0]!.turn.carries, done: Promise.resolve("done") }));
    await settled();
    expect(next(spoke.running)).toMatchObject({ state: "undone" });
  });

  it("was recorded as told before it was sent, so a crash between the two does not send it again", async () => {
    const app = world(), running = app.running();
    Object.assign(app.host, { deliverTo: () => { throw new Error("gone"); } });
    const { id } = running.run({ name: "train", matter: "SPDIM" }, "claude") as { id: string };
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
    app.rows.push({ id: "w", title: "w", status: "running", group: "SPDIM", startedAt: app.clock.at, endedAt: null });
    running.run({ id, state: "done" }, "claude");
    app.finish(app.rows[0]!);
    await running.tick();
    expect(JSON.parse(readFileSync(join(app.dir, "running.json"), "utf8")).next[0].wokenAt).toBeGreaterThan(0);
    const again = app.running();
    await again.tick();
    expect(next(again)).toMatchObject({ state: "undone" });
  });

  it("is kept until the turn ends when the bot itself closes the run", async () => {
    const app = world(), running = app.running();
    let end = (_status: string) => {};
    Object.assign(app.host, { turn: { done: new Promise<string>(resolve => { end = resolve; }) } });
    const { id } = running.run({ name: "train", matter: "SPDIM" }, "claude") as { id: string };
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
    expect(running.run({ id, state: "done" }, "claude").next).toContain("put it in the paper");
    end("failed");
    await settled();
    expect(next(running)).toMatchObject({ state: "undone" });
  });

  it("is not done, and never wakes, when the run it waited for is taken off the list", async () => {
    const app = world(), running = app.running();
    const { id } = running.run({ name: "train", matter: "SPDIM", source: "train.log" }, "claude") as { id: string };
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
    expect(next(running)!.note).toBe("train");
    running.dismiss(id);
    await later(app, running);
    expect(app.woken).toHaveLength(0);
    expect(next(running)).toMatchObject({ state: "undone" });
    running.dismiss(next(running)!.id);
    expect(running.view()).toEqual([]);
  });

  it("still waits for what else of the matter runs", async () => {
    const app = world(), running = app.running();
    const { id } = running.run({ name: "train", matter: "SPDIM" }, "claude") as { id: string };
    const check = app.worker("check", "SPDIM");
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
    running.dismiss(id);
    expect(next(running)).toMatchObject({ state: "waiting", note: "check" });
    app.finish(check);
    await running.tick();
    expect(app.woken).toHaveLength(1);
  });
});

/** Two runs and a step: `a` fails and wakes turn A while `b` runs; `b` ends and queues turn B, which carries the step. */
async function wokenTwice() {
  const app = world(), running = app.running();
  app.output.b = "step 1";
  running.run({ name: "a", matter: "SPDIM", source: "a.log" }, "claude");
  running.run({ name: "b", matter: "SPDIM", source: "b.log" }, "claude");
  running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
  app.output.text = "FAILED";
  await running.tick();
  expect(app.woken[0]!.text).toContain("Other work of it still runs");
  app.output.b = "DONE";
  await later(app, running, 20 * 60_000);
  await running.tick();
  expect(app.woken).toHaveLength(2);
  expect(app.woken[1]!.text).toContain("Do it now");
  return { app, running };
}

describe("two woken turns of one matter", () => {
  it("leaves the step to the turn that carries it when the earlier one ends", async () => {
    for (const first of ["done", "failed"]) {
      const { app, running } = await wokenTwice();
      app.woken[0]!.end(first);
      await settled();
      await running.tick();
      expect(next(running)).not.toMatchObject({ state: "undone" });
      expect(next(running)).toBeDefined();
      app.woken[1]!.end("failed");
      await settled();
      expect(next(running)).toMatchObject({ state: "undone" });
    }
  });

  it("does not settle a newer step recorded while the older one's turn is under way", async () => {
    const { app, running } = await woke();
    app.clock.at += 1000;
    const check = app.worker("check", "SPDIM");
    running.after({ matter: "SPDIM", text: "then the figure" }, "claude");
    app.finish(check);
    await running.tick();
    expect(app.woken[1]!.text).toContain("then the figure");
    app.woken[0]!.end("done");
    await settled();
    expect(next(running)).toBeDefined();
    app.woken[1]!.end("failed");
    await settled();
    expect(next(running)).toMatchObject({ state: "undone" });
  });

  it("removes the step once the turn that carries it ends done", async () => {
    const { app, running } = await wokenTwice();
    app.woken[0]!.end("done");
    app.woken[1]!.end("done");
    await settled();
    expect(next(running)).toBeUndefined();
  });
});

describe("another turn's recovery", () => {
  it("does not settle the step of a woken turn that failed", async () => {
    const { app, running } = await woke();
    app.woken[0]!.end("failed");
    await settled();
    running.resume(foreign({ origin: "app", done: Promise.resolve("done") }));
    running.resume(foreign({ origin: "app", automaticRecovery: true, done: Promise.resolve("done") }));
    running.resume(foreign({ origin: "app", automaticRecovery: true, carries: [{ matter: "g:paper", title: "Paper", at: 1 }], done: Promise.resolve("done") }));
    await settled();
    expect(next(running)).toMatchObject({ state: "undone" });
  });
});

describe("a report turn composed again", () => {
  it("is told the same words, so the step it carries is in what was sent", async () => {
    const app = world(), running = app.running();
    const check = app.worker("check", "SPDIM");
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
    app.finish(check);
    let end = (_status: string) => {};
    const turn = foreign<Parameters<BotRunning["reportNote"]>[0]>({ report: true, done: new Promise<string>(resolve => { end = resolve; }) });
    const first = running.reportNote(turn);
    expect(first).toContain("put it in the paper");
    // Its resume failed: the same turn is composed and sent once more.
    expect(running.reportNote(turn)).toBe(first);
    end("done");
    await settled();
    expect(running.view()).toEqual([]);
  });
});

describe("a partner head closing the run itself", () => {
  it("keeps the step until that head's turn ends, not the owner's", async () => {
    const app = world(), running = app.running();
    let end = (_status: string) => {};
    const partner = foreign<Parameters<BotRunning["run"]>[2]>({ done: new Promise<string>(resolve => { end = resolve; }) });
    const { id } = running.run({ name: "train", matter: "SPDIM" }, "codex") as { id: string };
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "codex");
    expect(running.run({ id, state: "done" }, "codex", partner).next).toContain("put it in the paper");
    expect(next(running)).toBeDefined();
    end("failed");
    await settled();
    expect(next(running)).toMatchObject({ state: "undone" });
  });
});

describe("a report turn a head opens itself", () => {
  it("carries what is due, so there is no second wake-up", async () => {
    const app = world(), running = app.running();
    const check = app.worker("check", "SPDIM");
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "codex");
    app.finish(check);
    app.reports.set("check", { report: { state: "dispatching" } });
    expect(running.headNote()).toContain("put it in the paper");
    const turn: { done: Promise<string>; matter?: { id: string; title: string } } = { done: Promise.resolve("done") };
    running.began(foreign(turn));
    expect(turn.matter).toEqual({ id: "g:spdim", title: "SPDIM" });
    app.reports.set("check", { report: { state: "acknowledged" } });
    await settled();
    await running.tick();
    expect(app.woken).toHaveLength(0);
    expect(running.view()).toEqual([]);
  });
});

describe("ticket mode off", () => {
  it("reads, wakes and registers nothing, and finds the unfinished rows again when on", async () => {
    const app = world(), running = app.running();
    const { id } = running.run({ name: "train", matter: "SPDIM", source: "train.log" }, "claude") as { id: string };
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
    app.settings.ticketMode = false;
    app.output.text = "DONE";
    await later(app, running);
    running.watch();
    expect(app.woken).toHaveLength(0);
    expect(running.reportNote(foreign({ report: true }))).toBeNull();
    expect(running.headNote()).toBeNull();
    expect(running.lines()).toEqual([]);
    expect(() => running.run({ name: "x", matter: "SPDIM" }, "claude")).toThrow("off");
    expect(() => running.run({ id, state: "done" }, "claude")).toThrow("off");
    expect(() => running.after({ matter: "SPDIM", text: "other" }, "claude")).toThrow("off");
    app.settings.ticketMode = true;
    expect(running.view()[0]!.rows.map(row => [row.kind, row.state])).toEqual([["run", "running"], ["next", "waiting"]]);
  });

  it("wakes nothing while the bot is read-only", async () => {
    const app = world(), running = app.running();
    running.run({ name: "train", matter: "SPDIM", source: "train.log" }, "claude");
    app.output.text = "DONE";
    app.facts.readOnly = true;
    await later(app, running);
    expect(app.woken).toHaveLength(0);
  });
});

describe("limits and quiet runs", () => {
  it("takes no more than 20 runs at once", () => {
    const running = world().running();
    for (let i = 0; i < 20; i++) running.run({ name: `r${i}`, matter: "A" }, "claude");
    expect(() => running.run({ name: "one more", matter: "A" }, "claude")).toThrow("At most 20");
  });

  it("does not take a full bar with a short silence for the end, and brings a quiet one back on later output", async () => {
    const app = world(), running = app.running();
    const check = app.worker("check", "SPDIM");
    running.run({ name: "train", matter: "SPDIM", source: "train.log" }, "claude");
    running.after({ matter: "SPDIM", text: "put it in the paper" }, "claude");
    const state = () => running.view()[0]!.rows.find(row => row.kind === "run")?.state;
    app.output.text = "epoch 1: 100%|##########| 50/50 [01:00<00:00, 1.2s/it]";
    await running.tick();
    await later(app, running);
    expect(state()).toBe("running");
    await later(app, running, STALL_MS);
    expect(state()).toBe("done");
    app.output.text = "epoch 2:  10%|#         | 5/50 [00:06<00:54, 1.2s/it]";
    await later(app, running);
    expect(state()).toBe("running");
    app.finish(check);
    await running.tick();
    expect(app.woken).toHaveLength(0);
  });
});

describe("a failed worker", () => {
  it("stays, as failed, until the turn on its report has ended", () => {
    const app = world(), running = app.running();
    const check = app.worker("check", "SPDIM", "failed");
    for (const state of ["pending", "dispatching", "delivered"]) {
      app.reports.set(check.id, { report: { state } });
      expect(running.view()[0]!.rows).toMatchObject([{ kind: "worker", state: "failed" }]);
    }
    app.reports.set(check.id, { report: { state: "acknowledged" } });
    expect(running.view()).toEqual([]);
  });
});

describe("a worker started in a turn about a matter", () => {
  const job = (turn: object, rows: Record<string, object> = {}) => BotWorkers.prototype.jobOfTurn.call(foreign({
    turn, subagents: { get: (id: string) => rows[id] }, owner: { records: [] }, options: {},
  }));
  const listed = (found: ReturnType<typeof job>) => {
    const book = new SubagentBook();
    book.started({ id: "w2", description: "more", type: "general", prompt: "p", background: true }, 1, found);
    return jobOf(book.get("w2")!).group;
  };

  it("belongs to it: woken for it, or on the report of one of its workers", () => {
    const report = "<task-result>all 800 epochs ran</task-result>";
    expect(listed(job({ id: "t9", origin: "app", words: report, matter: { id: "g:spdim", title: "SPDIM" } }))).toEqual({ id: "g:spdim", title: "SPDIM" });
    expect(listed(job({ id: "t9", origin: "app", words: report, matter: { id: "t:t1", title: "Compare" } }))).toEqual({ id: "t:t1", title: "Compare" });
    expect(listed(job({ id: "t9", origin: "background", words: "", reportOf: "w1" }, { w1: { turnId: "t1", turnTitle: "Compare" } })))
      .toEqual({ id: "t:t1", title: "Compare" });
  });

  it("follows the report's own worker when the turn was also told of another matter", () => {
    expect(listed(job({ id: "t9", origin: "app", report: true, words: "", reportOf: "w1", matter: { id: "g:paper", title: "Paper" } }, { w1: { turnId: "t1", turnTitle: "Compare" } })))
      .toEqual({ id: "t:t1", title: "Compare" });
  });

  it("is never titled with a report's text", () => {
    expect(listed(job({ id: "t9", origin: "app", report: true, words: "<task-result>…</task-result>" }))).toEqual({ id: "t:t9", title: "" });
  });
});

describe("the pane's approval press", () => {
  function pane() {
    const app = world(), approved: string[] = [];
    Object.assign(app.host, { cards: {
      commandApproval: (command: string) => ({ folder: app.dir, approved: approved.includes(command) }),
      approveCommand: (command: string) => { approved.push(command); },
    } });
    const tickets = new BotTickets(foreign(app.host));
    // No ssh from a test.
    tickets.running.watch = () => {};
    tickets.running.run({ name: "far", matter: "A", source: "ssh:lab:~/train.log" }, "claude");
    const command = liveApprovalCommand("lab");
    const allow = (host: string, what = command, folder = app.dir) =>
      tickets.pane({ type: "tickets.pane", botId: "bot-a", do: "allow", host, command: what, folder });
    return { app, approved, tickets, allow };
  }

  it("allows the host a run reads, as the sheet showed it, and says it was accepted", async () => {
    const { approved, tickets, allow } = pane();
    await tickets.running.tick();
    await expect(allow("lab")).resolves.toEqual({ needsApproval: null, accepted: true });
    expect(approved).toEqual([liveApprovalCommand("lab")]);
  });

  it("approves nothing for a host no run reads, or for other words than the sheet's", async () => {
    const { app, approved, tickets, allow } = pane();
    Object.assign(tickets.running, { view: () => [] });
    await expect(allow("lab")).resolves.toEqual({ needsApproval: null });
    Object.assign(tickets.running, { view: () => [{ matter: "g:a", title: "A", rows: [{ id: "r", kind: "run", name: "far", state: "approve", host: "lab" }] }] });
    await expect(allow("lab", "ssh other rm")).rejects.toThrow("not what was asked");
    await expect(allow("lab", liveApprovalCommand("lab"), app.dir + "/elsewhere")).rejects.toThrow("not what was asked");
    expect(approved).toEqual([]);
  });
});

describe("taking a filing back: what stays", () => {
  it("refuses a reply whose filing was not recorded", async () => {
    const folder = tempDir("filing");
    await file(folder, "r1", { id: "new", title: "Once" });
    const path = join(folder, ".bot", "tickets", "T-01", "chat.json");
    const chat = JSON.parse(readFileSync(path, "utf8"));
    for (const message of chat.messages) delete message.was;
    writeFileSync(path, JSON.stringify(chat));
    await expect(unfileReply(folder, "r1", false)).rejects.toThrow("cannot be taken back");
    expect(cards(folder)).toHaveLength(1);
  });

  it("leaves a newer conclusion alone, and a ticket that has other replies", async () => {
    const folder = tempDir("filing");
    await file(folder, "r1", { id: "new", title: "Others", state: "open", conclusion: "one" });
    await file(folder, "r2", { id: "T-01", conclusion: "two" });
    await file(folder, "r3", { id: "T-01", conclusion: "three" });
    await unfileReply(folder, "r2", false);
    expect(cards(folder)).toEqual([["T-01", "open", "three", ["r1", "r3"]]]);
    await unfileReply(folder, "r1", false);
    expect(cards(folder)).toEqual([["T-01", "open", "three", ["r3"]]]);
  });

  it("does not follow a link to a merged ticket's report", async () => {
    const folder = tempDir("filing"), outside = join(tempDir("outside"), "secret.md");
    writeFileSync(outside, "# s");
    await file(folder, "r1", { id: "new", title: "a" });
    const part = join(folder, ".bot", "tickets", "T-01", "merged", "T-02");
    mkdirSync(part, { recursive: true });
    symlinkSync(outside, join(part, "report.md"));
    expect(partReports(folder, "T-01", ["T-02"])).toEqual([null]);
  });
});
