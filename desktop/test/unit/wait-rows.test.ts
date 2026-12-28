// The right pane's rows (core/bot/waiting-rows.ts): what waits and what is just at work, the newest line of the output the
// engine reported, how fresh it is, and what the chat state counts for the pane (renderer/payload.ts).
import { execFileSync } from "node:child_process";
import { closeSync, constants, mkdtempSync, openSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { BotView } from "../../src/contract";
import type { WaitRow } from "../../src/contract/waits";
import { editorMessageAllowed } from "../../src/editor-host-wire";
import { BotWaits, type WaitsHost } from "../../src/core/bot/waiting-rows";
import { rowProgress } from "../../src/core/live-sources/progress";
import { foreign } from "../helpers/typed-fakes";
import { STALL_MS } from "../../src/core/bot/running";
import { SubagentBook } from "../../src/core/subagents";
import { toSwiftDate } from "../../src/core/store/records";
import { chatState } from "../../src/renderer/payload";

const NOW = 1_800_000_000_000;
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "wait-rows-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = (name: string, text: string, modified = NOW) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  utimesSync(path, modified / 1000, modified / 1000);
  return path;
};

interface Row { id: string; title: string; status: string; startedAt: number; waitingOn?: object; wait?: object; subBot?: string }
function host(rows: Row[], options: { files?: Record<string, string>; steps?: Record<string, string>; satellite?: string; records?: object[]; turn?: object[]; types?: Record<string, string>; notes?: Record<string, object> } = {}) {
  const records = new Map(rows.map(row => [row.id, { id: row.id, status: row.status, type: options.types?.[row.id], steps: options.steps?.[row.id] ? [{ title: options.steps[row.id] }] : [] }]));
  return foreign<WaitsHost>({
    records: options.records ?? [],
    subagentRowBook: { subagentRows: () => rows },
    members: [{ ...(options.turn ? { turn: { tasks: options.turn } } : {}), subagents: { get: (id: string) => records.get(id), waitOutputOf: (record: { id: string }) => options.files?.[record.id],
      satelliteOf: (id: string) => id === options.satellite ? { name: "box" } : undefined, notesOf: (id: string) => options.notes?.[id] } }],
  });
}
const waiting = (id: string, more: object = {}): Row => ({ id, title: id, status: "running", startedAt: NOW - 3_600_000,
  waitingOn: { kind: "command", title: "npm run train", since: NOW - 600_000, queued: 0 }, ...more });

it("shows what a worker waits for and the newest line of its output, cleaned and clipped, with how fresh it is", async () => {
  const output = file("a.output", `epoch 1\n\x1b[32mepoch 2\x1b[0m\u0007 ${"x".repeat(400)}\n\n`, NOW - 120_000);
  const [row] = await new BotWaits(host([waiting("a")], { files: { a: output } }), () => NOW).rows();
  expect(row).toMatchObject({ id: "a", kind: "worker", real: true, on: { type: "command", text: "npm run train" }, startedAt: NOW - 600_000, output: true, changedAt: NOW - 120_000 });
  expect(row!.line).toHaveLength(200);
  expect(row!.line).toMatch(/^epoch 2 x+…$/);
  expect(row!.stalled).toBeUndefined();
});

it("is stalled once the output has been unchanged for STALL_MS, and reads only the end of a long file", async () => {
  const output = file("a.output", `${"old\n".repeat(100_000)}last line\n`, NOW - STALL_MS);
  const [row] = await new BotWaits(host([waiting("a")], { files: { a: output } }), () => NOW).rows();
  expect(row).toMatchObject({ stalled: true, line: "last line" });
});

it("lists running workers that wait for nothing after those that wait, with their step and no output", async () => {
  const rows: Row[] = [
    { id: "busy", title: "Busy", status: "running", startedAt: NOW - 60_000 },
    { id: "done", title: "Done", status: "completed", startedAt: NOW },
    { id: "room", title: "Room", status: "running", startedAt: NOW, subBot: "x" },
    { id: "check", title: "Check", status: "completed", startedAt: NOW - 90_000, wait: { label: "build", until: NOW + 1, lastCheck: NOW - 30_000 } },
  ];
  const found = await new BotWaits(host(rows, { steps: { busy: "Read src/main.ts" } }), () => NOW).rows();
  expect(found).toEqual([
    { id: "check", kind: "worker", name: "Check", real: true, startedAt: NOW - 90_000, on: { type: "check", text: "build" }, lastCheck: NOW - 30_000 },
    { id: "busy", kind: "worker", name: "Busy", real: false, startedAt: NOW - 60_000, on: { type: "working", text: "Read src/main.ts" } },
  ]);
});

it("lists the bot's own running commands and Monitors, not those a listed worker owns, nor agents", async () => {
  const output = file("t.output", "50%\r75%\n");
  const task = { kind: "command", title: "Run the sweep", detail: "python sweep.py", status: "running", startedAt: toSwiftDate(NOW - 5_000) };
  const records = [{ id: "reply", backgroundTasks: [
    { ...task, id: "t1", outputFile: output }, { ...task, id: "t2", status: "completed" }, { ...task, id: "t3", kind: "agent" },
    { ...task, id: "t4", owner: { id: "w", label: "w" } }, { ...task, id: "t5", kind: "monitor", title: "watch" },
  ] }];
  const found = await new BotWaits(host([{ id: "w", title: "W", status: "running", startedAt: NOW }], { records }), () => NOW).rows();
  expect(found.map(row => row.id)).toEqual(["task:t1", "task:t5", "w"]);
  expect(found[0]).toMatchObject({ kind: "command", name: "Run the sweep", real: true, startedAt: NOW - 5_000, line: "75%", on: { type: "command", text: "" }, command: "python sweep.py", progress: { percent: 75 } });
  expect(found[1]!.output).toBeUndefined();
});

it("reads neither a link, nor a folder, nor a path a satellite's worker reported", async () => {
  const real = file("real", "secret\n");
  symlinkSync(real, join(dir, "link"));
  const found = await new BotWaits(host([waiting("a"), waiting("b"), waiting("c")], { files: { a: join(dir, "link"), b: dir, c: real }, satellite: "c" }), () => NOW).rows();
  for (const row of found) expect(row).not.toHaveProperty("line");
});

it("takes an Antigravity status file's change from its output, not from the header it rewrites", async () => {
  const status = (elapsed: number, out: string) => file("job.txt", `status: running\npid: 1\nelapsed: ${elapsed}s\ncommand: "x"\n--- output (head and tail) ---\n${out}`, NOW);
  const path = status(1, "step 1\n");
  let now = NOW;
  const waits = new BotWaits(host([waiting("a")], { files: { a: path } }), () => now);
  let [row] = await waits.rows();
  expect(row!.line).toBe("step 1");
  // Just seen: since when it has been so is not known yet.
  expect(row!.changedAt).toBeUndefined();
  now += STALL_MS;
  status(1_800, "step 1\n");
  [row] = await waits.rows();
  // Watched from here, not told by the engine: how long was seen, and never "stuck".
  expect(row).toMatchObject({ changedAt: NOW });
  expect(row!.stalled).toBeUndefined();
  status(1_801, "step 1\nstep 2\n");
  [row] = await waits.rows();
  expect(row).toMatchObject({ changedAt: now, line: "step 2" });
  expect(row!.stalled).toBeUndefined();
});

it("keeps the output file of a wait out of every view", () => {
  const book = new SubagentBook([]);
  const child = { id: "a", status: "running" };
  const resolve = foreign<{ resolve(id: string): unknown }>(book);
  resolve.resolve = () => child;
  book.waitingOn("a", { kind: "command", title: "t", since: 1, queued: 0, outputFile: "/tmp/x" });
  expect(book.waitOf(child as never)).toEqual({ kind: "command", title: "t", since: 1, queued: 0 });
  expect(book.waitOutputOf(child as never)).toBe("/tmp/x");
});

it("counts for the pane what is at work and, of that, what waits", () => {
  const row = (more: object) => ({ id: "w", title: "w", status: "running", head: "claude", startedAt: 0, endedAt: null, unsettledAt: null, settled: false, prompt: "", ...more });
  const bot = { id: "B", name: "Main", role: "main", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 1, problem: null, heads: ["claude"], job: null, subagentRows: [row({})] } as unknown as BotView;
  const chat = { botId: "B", messages: [], running: null, live: [], runs: [], heads: null };
  expect(chatState(bot, chat).state.waits).toEqual({ rows: 1, real: 0 });
  expect(chatState({ ...bot, subagentRows: [row({ waitingOn: { kind: "command", title: "t", since: 1, queued: 0 } })] } as BotView, chat).state.waits).toEqual({ rows: 1, real: 1 });
  expect(chatState({ ...bot, subagentRows: [row({ status: "completed" })] } as BotView, chat).state.waits).toBeUndefined();
  const messages = [{ id: "r", role: "bot" as const, text: "", time: new Date(0).toISOString(), backgroundTasks: [{ id: "t", kind: "command" as const, title: "c", status: "running" as const, started: 0, ended: null, detail: null, fires: null, schedule: null, recurring: null, summary: null }] }];
  expect(chatState({ ...bot, subagentRows: [] }, { ...chat, messages }).state.waits).toEqual({ rows: 1, real: 1 });
});

const command = (id: string, more: object = {}) => ({ id, kind: "command", title: "Run the sweep", detail: "python sweep.py", status: "running", startedAt: toSwiftDate(NOW - 5_000), ...more });

it("lists the bot's own command while its turn is still going, once, also after the reply keeps it", async () => {
  const during = await new BotWaits(host([], { turn: [command("t1")] }), () => NOW).rows();
  expect(during.map(row => row.id)).toEqual(["task:t1"]);
  const after = await new BotWaits(host([], { turn: [command("t1")], records: [{ id: "reply", backgroundTasks: [command("t1")] }] }), () => NOW).rows();
  expect(after.map(row => row.id)).toEqual(["task:t1"]);
});

it("says a Monitor of the bot's own by its description alone", async () => {
  const owner = "0f0f0f0f-0000-4000-8000-000000000001";
  const [row] = await new BotWaits(host([], { turn: [command("m", { kind: "monitor", title: "Coordinator monitor: Watch the deploy", detail: `Owner session: ${owner}\ntail -f deploy.log` })] }), () => NOW).rows();
  expect(row).toMatchObject({ name: "Watch the deploy", on: { type: "monitor", text: "" } });
  expect(JSON.stringify(row)).not.toMatch(/Owner session|Coordinator monitor|0f0f0f0f/);
});

it("counts the bot's own background sub-agent as waited for, not a worker of its own, a retry or an ending process", async () => {
  const running = (id: string, more: object = {}): Row => ({ id, title: id, status: "running", startedAt: NOW, ...more });
  const rows = [running("sub"), running("worker"), running("retry", { waitingOn: { kind: "apiRetry", title: "", since: NOW, queued: 0 } }),
    running("end", { waitingOn: { kind: "process", title: "", since: NOW, queued: 0 } })];
  const agent = (id: string) => command(id, { kind: "agent" });
  const found = await new BotWaits(host(rows, { turn: [agent("sub"), agent("worker")], types: { sub: "general-purpose", worker: "claude-worker" } }), () => NOW).rows();
  expect(found.map(row => [row.id, row.real, row.on.type])).toEqual([["sub", true, "agent"], ["worker", false, "working"], ["retry", false, "apiRetry"], ["end", false, "process"]]);
});

it("reads no output when only the rows are asked for", async () => {
  const output = file("a.output", "line\n");
  const [row] = await new BotWaits(host([waiting("a")], { files: { a: output } }), () => NOW).rows(true);
  expect(row).not.toHaveProperty("line");
  expect(row).not.toHaveProperty("output");
  expect(row).toMatchObject({ unread: true });
});

it("takes only the end of a file: words before the last 8 KiB are not read", async () => {
  const [row] = await new BotWaits(host([waiting("a")], { files: { a: file("long", `early words\n${"\n".repeat(20_000)}`) } }), () => NOW).rows();
  expect(row).toMatchObject({ output: true });
  expect(row).not.toHaveProperty("line");
});

it("does not wait on a FIFO reported as an output file", async () => {
  const fifo = join(dir, "fifo");
  execFileSync("mkfifo", [fifo]);
  const read = new BotWaits(host([waiting("a")], { files: { a: fifo } }), () => NOW).rows();
  const done = await Promise.race([read.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1_000))]);
  // Lets a blocked open go, so a failure here ends the test run too.
  if (!done) closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
  expect(done).toBe(true);
});

/** A bot whose one member is a real book, as the running app's. */
const booked = (book: SubagentBook, rows: Row[]) => ({ records: [], subagentRowBook: { subagentRows: () => rows }, members: [{ subagents: book }] }) as unknown as WaitsHost;
const record = (more: object) => ({ id: "a", description: "a", prompt: "", status: "running", background: true, startedAt: 0, steps: [], ...more });

it("shows what app_wait's check last printed: its numbers, the worker's last words and the check command", async () => {
  const book = new SubagentBook([record({ status: "completed", wait: { routine: "r", label: "288 runs", until: 1 } }) as never]);
  book.text("a", "Submitted. I collect the angles next.");
  book.checked("a", { routine: "r", command: "ssh box ./check.sh", output: "warming\n\x1b[32mrunning 93/288\x1b[0m\n", broken: false });
  const rows: Row[] = [{ id: "a", title: "A", status: "completed", startedAt: NOW, wait: { routine: "r", label: "288 runs", lastCheck: NOW - 1 } }];
  const [row] = await new BotWaits(booked(book, rows), () => NOW).rows();
  expect(row).toMatchObject({ on: { type: "check", text: "288 runs" }, progress: { current: 93, total: 288, percent: 32.3 },
    said: "Submitted. I collect the angles next.", command: "ssh box ./check.sh" });
  expect(row!.line).toBeUndefined();
  // No numbers: the line itself, and no bar.
  book.checked("a", { routine: "r", command: "c", output: "still running\n", broken: false });
  let [next] = await new BotWaits(booked(book, rows), () => NOW).rows();
  expect(next).toMatchObject({ line: "still running" });
  expect(next!.progress).toBeUndefined();
  // A check that could not run, or one of an earlier wait, leaves no number.
  for (const check of [{ routine: "r", output: "1/2\n", broken: true }, { routine: "old", output: "1/2\n", broken: false }]) {
    book.checked("a", { command: "c", ...check });
    [next] = await new BotWaits(booked(book, rows), () => NOW).rows();
    expect(next!.progress).toBeUndefined();
  }
});

it("shows the registered progress on a waiting row, over the check's numbers, which fill in when it has none", async () => {
  const book = new SubagentBook([record({ status: "completed", wait: { routine: "r", label: "the job", until: 1 } }) as never]);
  const rows: Row[] = [{ id: "a", title: "A", status: "completed", startedAt: NOW, wait: { routine: "r", label: "the job", lastCheck: NOW - 1 } }];
  const read = async () => (await new BotWaits(booked(book, rows), () => NOW).rows())[0]!;
  const bar = { current: 55, total: 144, percent: 38.2 };
  book.checked("a", { routine: "r", command: "check", output: "running\n", broken: false });
  book.progressed("a", { label: "runs done", command: "count", progress: bar });
  let row = await read();
  expect(row).toMatchObject({ on: { type: "check", text: "the job" }, label: "runs done", command: "count", progress: bar, lastCheck: NOW - 1 });
  expect(row.line).toBeUndefined();
  book.checked("a", { routine: "r", command: "check", output: "93/288\n", broken: false });
  expect((await read()).progress).toEqual(bar);
  // No number of its own: the check's, and an unreadable command does not hide it.
  book.progressed("a", { label: "runs done", command: "count", failed: true });
  row = await read();
  expect(row).toMatchObject({ label: "runs done", progress: { current: 93, total: 288 } });
  expect(row.unreadable).toBeUndefined();
  // Neither has one.
  book.checked("a", { routine: "r", command: "check", output: "running\n", broken: false });
  row = await read();
  expect(row).toMatchObject({ label: "runs done", unreadable: true });
  expect(row.progress).toBeUndefined();
  book.progressed("a", { label: "runs done", command: "count", line: "55" });
  expect((await read()).line).toBe("55");
});

it("names a working worker's command by its description, keeps the command, and adds the progress it registered", async () => {
  const book = new SubagentBook([record({}) as never]);
  book.text("a", "Running the sweep now; the table comes next.");
  book.toolUse({ id: "s1", tool: "Bash", title: "Run R=/tmp/x; ssh box", detail: "R=/tmp/x; ssh box run", parent: "a",
    input: { command: "R=/tmp/x; ssh box run", description: "Run all 144 runs" } });
  const rows: Row[] = [{ id: "a", title: "A", status: "running", startedAt: NOW }];
  const waits = new BotWaits(booked(book, rows), () => NOW);
  let [row] = await waits.rows();
  expect(row).toMatchObject({ real: false, on: { type: "working", text: "Run all 144 runs" }, command: "R=/tmp/x; ssh box run", said: "Running the sweep now; the table comes next." });
  expect(row!.progress).toBeUndefined();
  // The call that registers the progress command does not take the headline.
  book.toolUse({ id: "p1", tool: "mcp__botling__app_progress", title: "mcp__botling__app_progress ls | wc -l", detail: "ls | wc -l", parent: "a", input: {} });
  expect((await waits.rows())[0]!.on.text).toBe("Run all 144 runs");
  book.progressed("a", { label: "runs done", command: "c", progress: { current: 55, total: 144, percent: 38.2 } });
  [row] = await waits.rows();
  expect(row).toMatchObject({ label: "runs done", progress: { current: 55, total: 144, percent: 38.2 } });
  book.progressed("a", { label: "runs done", command: "c", failed: true });
  [row] = await waits.rows();
  expect(row).toMatchObject({ unreadable: true });
  expect(row!.progress).toBeUndefined();
  book.progressed("a", null);
  [row] = await waits.rows();
  expect(row!.label).toBeUndefined();
});

it("shows what a progress command printed without a total, not the output file's tail", async () => {
  const output = file("q.output", "compiling\n");
  const notes = { a: { progress: { label: "runs done", command: "c", line: "55" } } };
  const [row] = await new BotWaits(host([waiting("a")], { files: { a: output }, notes }), () => NOW).rows();
  expect(row).toMatchObject({ label: "runs done", line: "55", output: true });
});

it("carries a registered label and progress in a peek, for the closed pane's chip", async () => {
  const progress = { current: 1, total: 146, percent: 0.7 };
  const notes = { a: { progress: { label: "main runs", command: "c", progress } } };
  const [row] = await new BotWaits(host([{ id: "a", title: "A", status: "running", startedAt: NOW }], { notes }), () => NOW).rows(true);
  expect(row).toMatchObject({ unread: true, real: false, label: "main runs", progress });
});

it("takes numbers from the last lines only", () => {
  expect(rowProgress("Downloading 100%\nunpacked\ntraining\nstill training\n")).toEqual({ line: "still training" });
  expect(rowProgress("[3/10]\nloss 0.2\n\n\n").progress).toMatchObject({ current: 3, total: 10 });
  expect(rowProgress('{\n "step": 2,\n "total": 8,\n "a": 1,\n "b": 2\n}\n').progress).toMatchObject({ current: 2, total: 8 });
});

it("reads the progress a command's own output file shows", async () => {
  const output = file("p.output", "epoch 1\n[55/144] done\n");
  const [row] = await new BotWaits(host([waiting("a")], { files: { a: output } }), () => NOW).rows();
  expect(row).toMatchObject({ progress: { current: 55, total: 144, percent: 38.2 }, line: "[55/144] done" });
});

// The window hands the answer to its chat page over the shell's bridge, which drops a whole message holding a field it
// does not list. It listed the first rows' fields only, so one worker's latest words emptied the pane: no clock at all
// (2026-12-27: 「我現在也沒有看到小時鐘」).
const crosses = (rows: readonly object[]) => editorMessageAllowed("down", { botling: "waitRows", botID: "B", rows });

it("lets every field a row may hold through the shell's bridge to the chat page", () => {
  const full: Required<WaitRow> = { id: "w1", kind: "worker", name: "Trainer", real: true, on: { type: "check", text: "288 runs" }, startedAt: NOW,
    line: "55", output: true, unread: true, changedAt: NOW, stalled: true, lastCheck: NOW, broken: true,
    progress: { current: 55, total: 144, percent: 38.2 }, label: "runs done", unreadable: true, command: "ls | wc -l", said: "Next: angles." };
  for (const [field, value] of Object.entries(full)) {
    const base = { id: "w1", kind: "worker", name: "Trainer", real: true, on: full.on, startedAt: NOW };
    expect(crosses([{ ...base, [field]: value }]), field).toBe(true);
  }
  expect(crosses([full])).toBe(true);
  expect(crosses([{ ...full, secret: "x" }])).toBe(false);
});

it("lets the rows of a waiting worker and a working one through the bridge, as read", async () => {
  const notes = { b: { progress: { label: "main runs", command: "c", progress: { current: 1, total: 146, percent: 0.7 } } } };
  const rows = await new BotWaits(host([
    { id: "a", title: "A", status: "waiting", startedAt: NOW, wait: { label: "two checks", lastCheck: NOW, broken: false } },
    { id: "b", title: "B", status: "running", startedAt: NOW },
  ], { notes }), () => NOW).rows(true);
  expect(rows).toMatchObject([{ lastCheck: NOW }, { label: "main runs", progress: { current: 1 }, command: "c" }]);
  expect(crosses(rows)).toBe(true);
});
