// The right pane's rows (core/bot/waiting-rows.ts): what waits and what is just at work, the newest line of the output the
// engine reported, how fresh it is, and what the chat state counts for the pane (renderer/payload.ts).
import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { BotView } from "../../src/contract";
import { BotWaits, type WaitsHost } from "../../src/core/bot/waiting-rows";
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
function host(rows: Row[], options: { files?: Record<string, string>; steps?: Record<string, string>; satellite?: string; records?: object[] } = {}) {
  const records = new Map(rows.map(row => [row.id, { id: row.id, status: row.status, steps: options.steps?.[row.id] ? [{ title: options.steps[row.id] }] : [] }]));
  return {
    records: options.records ?? [],
    subagentRowBook: { subagentRows: () => rows },
    members: [{ subagents: { get: (id: string) => records.get(id), waitOutputOf: (record: { id: string }) => options.files?.[record.id],
      satelliteOf: (id: string) => id === options.satellite ? { name: "box" } : undefined } }],
  } as unknown as WaitsHost;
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
  const task = { kind: "command", title: "Run the sweep", detail: "python sweep.py", status: "running", startedAt: toSwiftDate(new Date(NOW - 5_000)) };
  const records = [{ id: "reply", backgroundTasks: [
    { ...task, id: "t1", outputFile: output }, { ...task, id: "t2", status: "completed" }, { ...task, id: "t3", kind: "agent" },
    { ...task, id: "t4", owner: { id: "w", label: "w" } }, { ...task, id: "t5", kind: "monitor", title: "watch" },
  ] }];
  const found = await new BotWaits(host([{ id: "w", title: "W", status: "running", startedAt: NOW }], { records }), () => NOW).rows();
  expect(found.map(row => row.id)).toEqual(["task:reply:t1", "task:reply:t5", "w"]);
  expect(found[0]).toMatchObject({ kind: "command", name: "Run the sweep", real: true, startedAt: NOW - 5_000, line: "75%", on: { type: "command", text: "python sweep.py" } });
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
  expect(row).toMatchObject({ changedAt: NOW, stalled: true });
  status(1_801, "step 1\nstep 2\n");
  [row] = await waits.rows();
  expect(row).toMatchObject({ changedAt: now, line: "step 2" });
  expect(row!.stalled).toBeUndefined();
});

it("keeps the output file of a wait out of every view", () => {
  const book = new SubagentBook([]);
  const child = { id: "a", status: "running" };
  const resolve = book as unknown as { resolve(id: string): unknown };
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
