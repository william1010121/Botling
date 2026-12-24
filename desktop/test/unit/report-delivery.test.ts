// A finished worker's report reaches a busy head within a bounded time. Before this, a report was offered only when no
// message waited at all; workers' notes and routines came faster than the head answered them, so reports waited for hours
// (2026-12-24, Math: 36 reports, up to 116 minutes, their slots left empty).
import { afterEach, expect, it, vi } from "vitest";
import type { HeadConfig, HeadHandlers } from "../../src/core/agent/head";
import type { StreamItem } from "../../src/core/agent/stream";
import type { WorkerDependency } from "../../src/core/agent/codex-types";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const fixture = vi.hoisted(() => {
  const heads: Head[] = [], agy: any[] = [], reportsWaiting = { value: false };
  class Head {
    running = false; pid = 0; exited = Promise.resolve(); completionDependencies: WorkerDependency[] = []; sent: { text: string; id: string }[] = [];
    constructor(readonly config: HeadConfig, readonly handlers: HeadHandlers) { heads.push(this); }
    start() { this.running = true; queueMicrotask(() => this.handlers.onItem({ kind: "init", sessionId: this.config.sessionId })); }
    send(text: string, id: string) { this.sent.push({ text, id }); }
    interrupt() {}
    answer() {}
    allow() {}
    item(item: StreamItem) { this.handlers.onItem(item); }
    finish() { if (!this.running) return; this.running = false; this.handlers.onExit({ code: 0, signal: null, stderr: "", expected: true, silent: false }); }
    async terminate() { this.finish(); return { killed: [], forced: false }; }
  }
  return { heads, Head, agy, reportsWaiting };
});
vi.mock("../../src/core/agent/head", async (original) => {
  const { HEAD_CAPABILITIES } = await import("../../src/core/agent/head-adapter");
  return { ...await original<Record<string, unknown>>(), ClaudeHead: class extends fixture.Head {
    readonly engine = "claude" as const; readonly capabilities = HEAD_CAPABILITIES.claude; get nativeConfig() { return Reflect.get(this, "config"); }
  } };
});
vi.mock("../../src/core/agent/agy-acp-head", async (original) => {
  const { HEAD_CAPABILITIES } = await import("../../src/core/agent/head-adapter");
  return { ...await original<Record<string, unknown>>(), AgyAcpHead: class extends fixture.Head {
    readonly engine = "agy" as const; readonly capabilities = HEAD_CAPABILITIES.agy;
    constructor(config: any, handlers: HeadHandlers) { super(config, handlers); fixture.agy.push(this); }
    reportsWaiting() { return fixture.reportsWaiting.value; }
  } };
});

vi.mock("../../src/core/agent/codex", async (original) => {
  const { HEAD_CAPABILITIES } = await import("../../src/core/agent/head-adapter");
  return { ...await original<Record<string, unknown>>(), CodexHead: class extends fixture.Head {
    readonly engine = "codex" as const; readonly capabilities = HEAD_CAPABILITIES.codex;
  } };
});

import { Bot } from "../../src/core/bot";
import { CodexThreads } from "../../src/core/agent/codex";
import { JOINED_NOTES_LIMIT, NOTE_TAIL, STILL_RUNNING_TAIL, workerNoteTail, workerNoteText, type WorkerNoteKind } from "../../src/core/worker-core/report";
import { mainProfile } from "../../src/core/store/workspace";
import { botPrompts } from "../../src/core/prompts";
import { NOTE_OVERTAKEN } from "../../src/core/prompt-arch/notes";
import { takeHandover, writeHandover } from "../../src/core/hot-swap";
import { tempDir, until } from "../helpers";
import { fakeItem, fakeLedger } from "../helpers/typed-fakes-b";

const bots: Bot[] = [];
afterEach(async () => { for (const b of bots.splice(0)) await b.shutdown({ tidy: false }); fixture.heads.length = 0; fixture.agy.length = 0; fixture.reportsWaiting.value = false; });

function make(folder = tempDir("reports"), engine: "claude" | "codex" | "agy" = "claude") {
  const profile = mainProfile(folder);
  mkdirSync(profile.storeDir, { recursive: true });
  writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine, model: "m", heads: { engines: [engine], answerWith: engine } }));
  const b = new Bot({ profile, deferStartup: true, ledger: fakeLedger(),
    headConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
    agyConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: folder, transport: "acp" } as any; },
    codexConfig(_p, c) { return { command: "/never-spawn", cwd: folder, threads: new CodexThreads(join(folder, "threads")), sessionId: c.sessionId, resume: c.resume, model: c.codexModel, effort: c.effort, instructions: c.systemPrompt, workerInstructions: null }; },
    prompts: (e, heads) => botPrompts({ profile, engine: e, heads }), emit() {}, log() {}, idleMs: 600_000, approvalTimeoutMs: 1000, interruptGraceMs: 10 });
  bots.push(b);
  return { b, folder };
}
const settle = () => new Promise((r) => setImmediate(r));
type Head = InstanceType<typeof fixture.Head>;
const end = async (head: Head, text = "ok") => { head.item(fakeItem({ kind: "result", ok: true, text, subtype: "end_turn" })); await settle(); await settle(); };
const reportsIn = (text: string) => [...text.matchAll(/<app_task_result task_id="([^"]+)" run="(\d+)"/g)].map((m) => `${m[1]}:${m[2]}`);
const notesIn = (text: string) => [...text.matchAll(/<app_worker_note [^>]*>\n([\s\S]*?)\n<\/app_worker_note>/g)].map((m) => m[1]!);
const allReports = (...heads: Head[]) => heads.flatMap((head) => head.sent.flatMap((m) => reportsIn(m.text)));

/** A head at work on your message, with `count` workers it started in that turn. */
async function busy(count: number) {
  const { b, folder } = make();
  b.send("start");
  await until(() => fixture.heads[0]?.sent.length === 1);
  const head = fixture.heads[0]!;
  const workers: { id: string; head: Head }[] = [];
  for (let i = 0; i < count; i++) {
    const started: any = await head.handlers.onAppTool!("app_handoff", { name: `w${i}`, instructions: `do ${i}` });
    await until(() => fixture.heads[i + 1]?.sent.length === 1);
    workers.push({ id: started.task_id, head: fixture.heads[i + 1]! });
  }
  const note = async (i: number, message: string) => {
    await workers[i]!.head.handlers.onAppTool!("app_notify_owner", { kind: "report", message });
    await settle();
  };
  const done = async (i: number) => { await end(workers[i]!.head, `worker ${i} finished`); await until(() => b.workers.claudeWorkerHost!.core.get(workers[i]!.id)!.status === "done"); };
  return { b, folder, head, workers, note, done };
}
/** The head ends its turn and is given what comes next. */
async function next(head: Head) {
  const before = head.sent.length;
  await end(head);
  await until(() => head.sent.length === before + 1);
  return head.sent.at(-1)!.text;
}

it("a head kept busy by workers' notes gets a finished report at its next turn end, and each only once", async () => {
  const { head, workers, note, done } = await busy(3);
  await note(2, "note one");
  await note(2, "note two");
  await note(2, "note three");
  await done(0);
  expect(head.sent).toHaveLength(1);
  const first = await next(head);
  expect(reportsIn(first)).toEqual([`${workers[0]!.id}:1`]);
  // Another finishes during the report turn: the waiting notes go first, as one turn, then it.
  await done(1);
  const joined = await next(head);
  expect(notesIn(joined)).toEqual(["note one", "note two", "note three"]);
  expect(reportsIn(await next(head))).toEqual([`${workers[1]!.id}:1`]);
  await end(head);
  expect(allReports(head)).toEqual([`${workers[0]!.id}:1`, `${workers[1]!.id}:1`]);
});

it("reports that wait together go in one delivery, ahead of the app's messages but after yours", async () => {
  const { b, head, workers, note, done } = await busy(3);
  await note(2, "an early note");
  await done(0);
  await done(1);
  expect(reportsIn(await next(head)).sort()).toEqual([`${workers[0]!.id}:1`, `${workers[1]!.id}:1`].sort());
  expect(await next(head)).toContain("an early note");
  // Your message that waits (first in line) still goes before a report.
  b.holdForSwap(true);
  await end(head);
  b.send("my own words");
  await done(2);
  const before = head.sent.length;
  b.holdForSwap(false);
  await until(() => head.sent.length === before + 1);
  expect(head.sent.at(-1)!.text).toContain("my own words");
  expect(reportsIn(await next(head))).toEqual([`${workers[2]!.id}:1`]);
});

it("your waiting messages go first, in your order, before the app's earlier ones and before reports", async () => {
  const { b, head, workers, note, done } = await busy(3);
  await note(2, "note one");
  await note(2, "note two");
  b.holdForSwap(true);
  b.send("my first words");
  b.send("my second words");
  await done(0);
  await end(head);
  const before = head.sent.length;
  b.holdForSwap(false);
  await until(() => head.sent.length === before + 1);
  expect(head.sent.at(-1)!.text).toContain("my first words");
  expect(await next(head)).toContain("my second words");
  expect(reportsIn(await next(head))).toEqual([`${workers[0]!.id}:1`]);
  await done(1);
  // Your message does not reset the turns between reports and the app's messages: after it, the note, then the report.
  b.holdForSwap(true);
  b.send("my third words");
  await end(head);
  const then = head.sent.length;
  b.holdForSwap(false);
  await until(() => head.sent.length === then + 1);
  expect(head.sent.at(-1)!.text).toContain("my third words");
  expect(notesIn(await next(head))).toEqual(["note one", "note two"]);
  expect(reportsIn(await next(head))).toEqual([`${workers[1]!.id}:1`]);
});

it("a note its worker's report overtook says so in the joined turn, and the other note does not", async () => {
  const { head, note, done } = await busy(2);
  await note(1, "from the other worker");
  await note(0, "a note, long answered");
  await done(0);
  await next(head);
  const joined = await next(head);
  expect(notesIn(joined)).toEqual(["from the other worker", "a note, long answered"]);
  expect(joined.split(NOTE_OVERTAKEN)).toHaveLength(2);
  // Right before the note it is about, after the other one.
  expect(joined.indexOf(NOTE_OVERTAKEN)).toBeGreaterThan(joined.indexOf("from the other worker"));
  expect(joined).toContain(`${NOTE_OVERTAKEN}\n\n<app_worker_note`);
});

it("a report that waits through a quit and a new start is delivered once", async () => {
  const { b, folder, head, workers, note, done } = await busy(2);
  await note(1, "a note that waits");
  await done(0);
  await b.shutdown({ tidy: false });
  bots.length = 0;
  expect(allReports(head)).toEqual([]);
  fixture.heads.length = 0;
  const { b: again } = make(folder);
  again.send("back");
  await until(() => fixture.heads[0]?.sent.length === 1);
  const second = fixture.heads[0]!;
  again.appMessage("(App: something waiting)");
  await settle();
  const told = await next(second);
  expect(reportsIn(told)).toContain(`${workers[0]!.id}:1`);
  expect(await next(second)).toContain("something waiting");
  await end(second);
  expect(allReports(second).filter((ref) => ref === `${workers[0]!.id}:1`)).toHaveLength(1);
});

it("a follow-up sent before the report arrived hands that report back, and it is not sent again", async () => {
  const { head, workers, done } = await busy(1);
  await done(0);
  const sent: any = await head.handlers.onAppTool!("app_send_message", { task_id: workers[0]!.id, message: "one more thing" });
  expect(sent).toMatchObject({ run: 2, status: "accepted" });
  expect(reportsIn(sent.unread_report)).toEqual([`${workers[0]!.id}:1`]);
  expect(sent.unread_report).toContain("worker 0 finished");
  await end(head);
  await end(workers[0]!.head, "second run finished");
  await until(() => head.sent.length === 2);
  expect(allReports(head)).toEqual([`${workers[0]!.id}:2`]);
  // Already given: the next follow-up carries none.
  const again: any = await head.handlers.onAppTool!("app_send_message", { task_id: workers[0]!.id, message: "and again" });
  expect(again.unread_report).toBeUndefined();
});

it("an Antigravity head with a report waiting is left free to start it before the app's waiting message", async () => {
  const { b } = make(undefined, "agy");
  b.send("start");
  await until(() => fixture.agy[0]?.sent.length === 1);
  const head = fixture.agy[0] as Head & { config: any };
  b.appMessage("(App: a note)");
  await settle();
  expect(head.config.canStartReport()).toBe(false);
  fixture.reportsWaiting.value = true;
  await end(head);
  expect(head.sent).toHaveLength(1);
  expect(head.config.canStartReport()).toBe(true);
  head.item(fakeItem({ kind: "backgroundTurn", taskId: "11111111-1111-4111-8111-111111111111", run: 1 }));
  await settle();
  // The report turn is under way; the waiting note goes right after it, even with another report behind it.
  expect(head.config.canStartReport()).toBe(false);
  await end(head);
  await until(() => head.sent.length === 2);
  expect(head.sent[1]!.text).toContain("a note");
});

/** A head of `engine` at work on your message; notes and app messages sent now wait in its line. */
async function working(engine: "claude" | "codex" | "agy" = "claude", folder?: string) {
  const { b, folder: at } = make(folder, engine);
  b.send("start");
  await until(() => fixture.heads[0]?.sent.length === 1);
  const head = fixture.heads[0]!;
  let ids = 0;
  const note = (message: string, kind: WorkerNoteKind = "report", extra: { stillRunning?: true } = {}) => {
    const n = { id: `task-${++ids}`, run: 1, kind, name: `w${ids}`, message, files: [] as string[], ...extra };
    const text = workerNoteText(n);
    expect(b.workerNote(n, text)).toBe(true);
    return { text, element: workerNoteText(n, "").trimEnd() };
  };
  return { b, folder: at, head, note };
}
const joinedText = (notes: { element: string }[], tail = NOTE_TAIL.report) => `${notes.map((n) => n.element).join("\n\n")}\n${tail}`;
const relayLines = (b: Bot) => b.records.filter((r) => r.role === "relay").map((r) => r.text);

for (const engine of ["claude", "codex", "agy"] as const) {
  it(`${engine}: your message, then questions, then the rest in order with the progress notes as one turn`, async () => {
    const { b, head, note } = await working(engine);
    b.holdForSwap(true);
    const p1 = note("progress one");
    b.appMessage("(App: a routine)");
    const q1 = note("first question?", "question");
    const p2 = note("progress two");
    const q2 = note("second question?", "question");
    b.send("my own words");
    await end(head);
    b.holdForSwap(false);
    await until(() => head.sent.length === 2);
    expect(head.sent.at(-1)!.text).toContain("my own words");
    expect(await next(head)).toContain(q1.text);
    expect(await next(head)).toContain(q2.text);
    expect(await next(head)).toContain(joinedText([p1, p2]));
    expect(await next(head)).toContain("a routine");
    await end(head);
    expect(head.sent).toHaveLength(6);
    expect(relayLines(b)).toEqual(["Note from worker \"w1\": progress one", "Question from worker \"w2\": first question?",
      "Note from worker \"w3\": progress two", "Question from worker \"w4\": second question?"]);
  });
}

it("a single waiting note is sent exactly as written; joined ones have the tail once", async () => {
  const { head, note } = await working();
  const one = note("alone");
  expect(await next(head)).toBe(one.text);
  const a = note("a"), b = note("b"), c = note("c");
  expect(await next(head)).toBe(joinedText([a, b, c]));
  expect(workerNoteTail(a.text)).toBe(NOTE_TAIL.report);
});

it("joined notes stop at the size limit, and what does not fit goes in the next turn, in order", async () => {
  const { head, note } = await working();
  const sent = [1, 2, 3, 4, 5].map((i) => note(`${i} ${"x".repeat(19_000)}`));
  const first = await next(head), second = await next(head);
  expect(first).toBe(joinedText(sent.slice(0, 3)));
  expect(second).toBe(joinedText(sent.slice(3)));
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(JOINED_NOTES_LIMIT);
  await end(head);
  expect(head.sent).toHaveLength(3);
});

it("the app's still-running note, a question, another plugin's note and a call-in's note stay on their own", async () => {
  const { b, head, note } = await working();
  const still = note("Still running after 45 min", "report", { stillRunning: true });
  const plain = note("plain");
  const theirs = note("a plugin's");
  const elsewhere = note("goes back to a chat");
  const last = note("last");
  b.queue[2]!.plugin = "someone.else";
  b.queue[3]!.relayTo = {} as NonNullable<(typeof b.queue)[number]["relayTo"]>;
  expect(await next(head)).toBe(still.text);
  expect(still.text).toContain(STILL_RUNNING_TAIL);
  expect(await next(head)).toBe(joinedText([plain, last]));
  expect(await next(head)).toBe(theirs.text);
  b.queue[0]!.relayTo = undefined;
  expect(await next(head)).toBe(elsewhere.text);
});

for (const how of ["stopped", "failed"] as const) {
  it(`every note of a joined turn that is ${how} ends as it does, none is sent again, and the line goes on`, async () => {
    const { b, head, note } = await working();
    note("first"); note("second"); note("third");
    b.appMessage("(App: after)");
    const waiting = [...b.queue];
    const statuses: string[] = [];
    for (const turn of waiting.slice(0, 3)) void turn.done.then((status) => statuses.push(status));
    if (how === "failed") {
      const send = head.send.bind(head);
      head.send = () => { head.send = send; throw new Error("no"); };
      await end(head);
    } else {
      expect(notesIn(await next(head))).toEqual(["first", "second", "third"]);
      expect(b.queue).toEqual([waiting[3]]);
      await b.stop(waiting[0]!.id);
    }
    await until(() => statuses.length === 3);
    expect(statuses).toEqual([how, how, how]);
    // A stopped head that did not answer is ended, so what waits may go to a new one.
    const sent = () => fixture.heads.flatMap((h) => h.sent.map((m) => m.text));
    await until(() => sent().some((text) => text.includes("(App: after)")));
    expect(sent().filter((text) => text.includes("second"))).toHaveLength(how === "stopped" ? 1 : 0);
    expect(relayLines(b)).toHaveLength(3);
  });
}

it("waiting notes keep their kind through a core swap and a restart: questions first, progress joined", async () => {
  for (const way of ["swap", "restart"] as const) {
    const { b, folder, note } = await working();
    b.holdForSwap(true);
    const p1 = note("progress one"), p2 = note("progress two"), q = note("a question?", "question");
    // A swap goes through its file, as the app's does: what the reader drops is lost.
    if (way === "swap") writeHandover(folder, b.swapEntries(false));
    const saved = way === "swap" ? takeHandover(folder)!.entries : JSON.parse(JSON.stringify(b.restartEntries()));
    await b.shutdown({ tidy: false });
    bots.length = 0;
    fixture.heads.length = 0;
    const { b: again } = make(folder);
    if (way === "swap") {
      again.holdForSwap(true);
      again.adoptSwap(saved);
      again.holdForSwap(false);
    } else {
      again.adoptRestart({ ...saved[0], continue: false });
    }
    await until(() => fixture.heads[0]?.sent.length === 1);
    const head = fixture.heads[0]!;
    expect(head.sent[0]!.text).toContain(q.text);
    expect(await next(head)).toContain(joinedText([p1, p2]));
    await end(head);
    expect(head.sent).toHaveLength(2);
    await again.shutdown({ tidy: false });
    bots.length = 0;
    fixture.heads.length = 0;
  }
});

it("a saved waiting message with no note kind, or one it cannot read, is sent on its own as before", async () => {
  const { b, folder, note } = await working();
  b.holdForSwap(true);
  const p1 = note("old build"), p2 = note("odd record"), p3 = note("new one"), p4 = note("new two");
  const saved = JSON.parse(JSON.stringify(b.swapEntries(false)));
  delete saved[0].queued[0].workerNote;
  saved[0].queued[1].workerNote = { kind: "alarm" };
  await b.shutdown({ tidy: false });
  bots.length = 0;
  fixture.heads.length = 0;
  const { b: again } = make(folder);
  again.holdForSwap(true);
  again.adoptSwap(saved);
  again.holdForSwap(false);
  await until(() => fixture.heads[0]?.sent.length === 1);
  const head = fixture.heads[0]!;
  expect(head.sent[0]!.text).toContain(p1.text);
  expect(await next(head)).toContain(p2.text);
  expect(await next(head)).toContain(joinedText([p3, p4]));
});

it("many waiting questions do not keep a finished report or a routine out", async () => {
  const { head, workers, done, b } = await busy(2);
  for (let i = 1; i <= 4; i++) await workers[1]!.head.handlers.onAppTool!("app_notify_owner", { kind: "question", message: `question ${i}?` });
  await settle();
  b.appMessage("(App: a routine)");
  await done(0);
  expect(reportsIn(await next(head))).toEqual([`${workers[0]!.id}:1`]);
  for (let i = 1; i <= 4; i++) expect(await next(head)).toContain(`question ${i}?`);
  expect(await next(head)).toContain("a routine");
});

it("a joined turn put back in line for a restart keeps every note, through a quit too, and goes once", async () => {
  const { b, head, note } = await working();
  const a = note("a"), c = note("c");
  b.folderMoved({ told: "its folder moved", shown: "new folder" });
  const busyWork = vi.spyOn(b, "restartWorkRunning", "get").mockReturnValue(true);
  await end(head);
  // Held behind the head's own work: one message with both notes, still in line and in what a quit would save.
  expect(head.sent).toHaveLength(1);
  expect(b.queue.map((turn) => turn.words)).toEqual([joinedText([a, c])]);
  expect(b.restartEntries()[0]!.queued.map((turn) => turn.words)).toEqual([joinedText([a, c])]);
  busyWork.mockReturnValue(false);
  b.restarts.checkSettingsHold();
  await until(() => fixture.heads[1]?.sent.length === 1);
  expect(fixture.heads[1]!.sent[0]!.text).toContain(joinedText([a, c]));
  await end(fixture.heads[1]!);
  expect(fixture.heads.flatMap((h) => h.sent)).toHaveLength(2);
});
