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
  const heads: Head[] = [], agy: any[] = [], reportsWaiting = { value: false }, offered: string[] = [];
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
  return { heads, Head, agy, reportsWaiting, offered };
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
    offerInsert(_id: string, text: string) { fixture.offered.push(text); return true; }
  } };
});

import { Bot } from "../../src/core/bot";
import { mainProfile } from "../../src/core/store/workspace";
import { botPrompts, PAUSE_NOTE } from "../../src/core/prompts";
import { NOTE_OVERTAKEN } from "../../src/core/prompt-arch/notes";
import { tempDir, until } from "../helpers";
import { fakeItem, fakeLedger } from "../helpers/typed-fakes-b";

const bots: Bot[] = [];
afterEach(async () => { for (const b of bots.splice(0)) await b.shutdown({ tidy: false }); fixture.heads.length = 0; fixture.agy.length = 0; fixture.offered.length = 0; fixture.reportsWaiting.value = false; });

function make(folder = tempDir("reports"), engine: "claude" | "agy" = "claude") {
  const profile = mainProfile(folder);
  mkdirSync(profile.storeDir, { recursive: true });
  writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine, model: "m", heads: { engines: [engine], answerWith: engine } }));
  const b = new Bot({ profile, deferStartup: true, ledger: fakeLedger(),
    headConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
    agyConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: folder, transport: "acp" } as any; },
    prompts: (e, heads) => botPrompts({ profile, engine: e, heads }), emit() {}, log() {}, idleMs: 600_000, approvalTimeoutMs: 1000, interruptGraceMs: 10 });
  bots.push(b);
  return { b, folder };
}
const settle = () => new Promise((r) => setImmediate(r));
type Head = InstanceType<typeof fixture.Head>;
const end = async (head: Head, text = "ok") => { head.item(fakeItem({ kind: "result", ok: true, text, subtype: "end_turn" })); await settle(); await settle(); };
const reportsIn = (text: string) => [...text.matchAll(/<app_task_result task_id="([^"]+)" run="(\d+)"/g)].map((m) => `${m[1]}:${m[2]}`);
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
  // Another finishes during the report turn: one waiting note goes first, then it.
  await done(1);
  expect(await next(head)).toContain("note one");
  expect(reportsIn(await next(head))).toEqual([`${workers[1]!.id}:1`]);
  expect(await next(head)).toContain("note two");
  expect(await next(head)).toContain("note three");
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
  expect(await next(head)).toContain("note one");
  expect(reportsIn(await next(head))).toEqual([`${workers[1]!.id}:1`]);
  expect(await next(head)).toContain("note two");
});

it("the app's waiting messages keep yours from neither joining your turn nor pausing the app's", async () => {
  const { b, head, note } = await busy(2);
  await note(1, "note one");
  await note(1, "note two");
  b.send("added while you answer me");
  await until(() => head.sent.length === 2);
  expect(head.sent[1]!.text).toContain("added while you answer me");
  expect(await next(head)).toContain("note one");
  b.send("stop and hear me");
  await until(() => head.sent.length === 4);
  expect(head.sent[3]!.text).toContain(PAUSE_NOTE);
  expect(head.sent[3]!.text).toContain("stop and hear me");
});

it("a note its worker's report overtook says the worker has finished", async () => {
  const { head, note, done } = await busy(2);
  await note(1, "from the other worker");
  await note(0, "a question, long answered");
  await done(0);
  await next(head);
  const other = await next(head);
  expect(other).toContain("from the other worker");
  expect(other).not.toContain(NOTE_OVERTAKEN);
  const overtaken = await next(head);
  expect(overtaken).toContain("a question, long answered");
  expect(overtaken).toContain(NOTE_OVERTAKEN);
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

it("an Antigravity turn takes your message in although the app's messages wait", async () => {
  const { b } = make(undefined, "agy");
  b.send("start");
  await until(() => fixture.agy[0]?.sent.length === 1);
  b.appMessage("(App: a note)");
  b.send("hear this now");
  await settle();
  expect(fixture.offered.join("\n")).toContain("hear this now");
});
