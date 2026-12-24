// Ticket mode's 在跑 (core/bot/running.ts): workers and registered runs grouped by matter, one wake-up per event also
// over a restart, and none beside a worker's own report; and the filing around it (復原, 另開一張, merged reports).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fileReply, partReports, reorganise, ticketBoard, undoReorganise, unfileReply } from "../../plugin-sdk/tickets/chat";
import { liveApprovalCommand } from "../../src/contract/live-source";
import { BotRunning, SLOW_READ_MS, STALL_MS, type RunningHost } from "../../src/core/bot/running";
import { tempDir } from "../helpers";
import { foreign } from "../helpers/typed-fakes";

interface FakeRow { id: string; title: string; status: string; group: string; startedAt: number; endedAt: number | null }

function world(dir = tempDir("running")) {
  const rows: FakeRow[] = [], reports = new Map<string, { report: { state: string } }>(), allowed = new Set<string>();
  const clock = { at: 1_000_000 };
  const output = { text: "step 1/10", fail: false };
  const woken: { text: string; end: () => void }[] = [];
  const host = foreign<RunningHost>({
    id: "bot-a", profile: { storeDir: dir, folder: dir, problem: null }, log: () => {}, updated: () => {}, readOnly: false, problem: null, shuttingDown: false,
    cards: { commandApproval: (command: string) => ({ folder: dir, approved: allowed.has(command) }), approveCommand: (command: string) => { allowed.add(command); } },
    deliverTo: (_head: unknown, text: string) => {
      let end = () => {};
      const done = new Promise<void>(resolve => { end = resolve; });
      woken.push({ text, end });
      return { done };
    },
    members: [{ workers: { workerViews: reports } }],
    subagentRowBook: { subagentRows: () => rows.map(row => ({
      id: row.id, title: row.title, status: row.status, group: { id: `g:${row.group.toLowerCase()}`, title: row.group },
      startedAt: new Date(row.startedAt).toISOString(), endedAt: row.endedAt === null ? null : new Date(row.endedAt).toISOString(),
    })) },
    routines: { reachableHead: () => ({}) },
  });
  const running = () => new BotRunning(host, () => clock.at, async () => {
    if (output.fail) throw new Error("no such file");
    return output.text;
  });
  const worker = (id: string, group: string, status = "running") => {
    const row = { id, title: id, status, group, startedAt: clock.at, endedAt: status === "running" ? null : clock.at };
    rows.push(row);
    return row;
  };
  const finish = (row: FakeRow) => { clock.at += 1000; row.status = "completed"; row.endedAt = clock.at; };
  return { dir, clock, output, rows, reports, allowed, woken, worker, finish, running };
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
    // A new process over the same files: nothing is told again, and the step of the turn that was lost leaves the list.
    const again = app.running();
    await later(app, again);
    expect(app.woken).toHaveLength(1);
    expect(again.view()).toEqual([]);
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
