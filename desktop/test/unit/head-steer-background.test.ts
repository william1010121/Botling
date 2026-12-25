// What you write while the bot's own claude head runs a foreground shell command: a "now" message is read only when that
// command returns, so the command goes to the background first (`background_tasks`), and from there it is background work
// like one started with run_in_background. The bot, its real ClaudeHead, a fake claude process.
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ spawned: [] as { child: any; writes: any[] }[], make: null as null | (() => { child: any; writes: any[] }) }));
vi.mock("../../src/core/process/tree", async (original) => ({ ...await original<typeof import("../../src/core/process/tree")>(), processTreeAdapter: () => ({ platform: "test", verified: true,
  spawn: () => {
    const made = fixture.make!();
    fixture.spawned.push(made);
    return { pid: 0, child: made.child, terminate: async () => { made.child.emit("close", 0, null); return { killed: [], forced: false }; }, gone: () => true };
  } }) }));

import { Bot } from "../../src/core/bot";
import type { BackgroundTask } from "../../src/core/background-tasks";
import type { ProcessLedger } from "../../src/core/process/ledger";
import { botPrompts } from "../../src/core/prompts";
import { mainProfile } from "../../src/core/store/workspace";
import { tempDir, until } from "../helpers";
import { fake } from "../helpers/typed-fakes";

fixture.make = () => {
  const writes: any[] = [];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  child.stdin.on("data", (chunk) => { for (const line of String(chunk).split("\n").filter(Boolean)) writes.push(JSON.parse(line)); });
  child.stdin.on("finish", () => child.emit("close", 0, null));
  return { child, writes };
};

const bots: Bot[] = [];
afterEach(async () => { for (const bot of bots.splice(0)) await bot.shutdown({ tidy: false }); fixture.spawned.length = 0; });

// The event shapes and their order are copied from a real `claude -p` run (2.1.358) through ClaudeHead.
const started = (id: string, task: string) => ({ type: "system", subtype: "task_started", task_id: task, tool_use_id: id, description: "sleep then mark", is_backgrounded: false, task_type: "local_bash" });
const call = (id: string, input: Record<string, unknown> = {}, parent: string | null = null) =>
  ({ type: "assistant", parent_tool_use_id: parent, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "sleep 60", ...input } }] } });
const returned = (id: string, more: Record<string, unknown> = {}) => ({ type: "user", parent_tool_use_id: null,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Command was manually backgrounded by user with ID: b1." }] }, ...more });
const lifecycle = (uuid: string, state: string) => ({ type: "command_lifecycle", command_uuid: uuid, state });
const reply = (text: string) => [{ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text }] } },
  { type: "result", subtype: "success", result: text }];

async function working() {
  const folder = tempDir("head-steer-background"), profile = mainProfile(folder);
  mkdirSync(profile.storeDir, { recursive: true });
  writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine: "claude", model: "m", heads: { engines: ["claude"], answerWith: "claude" } }));
  const bot = new Bot({ profile, deferStartup: true, ledger: fake<ProcessLedger>({ record() {}, forget() {} }),
    headConfig(_p, config) { return { ...config, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
    prompts: (engine, heads) => botPrompts({ profile, engine, heads }), emit() {}, log() {}, idleMs: 600_000, approvalTimeoutMs: 1_000, interruptGraceMs: 10 });
  bots.push(bot);
  bot.send("run it");
  await until(() => fixture.spawned[0]?.writes.length, { what: "the head's initialize" });
  const { child, writes } = fixture.spawned[0]!;
  const say = async (...messages: unknown[]) => {
    for (const message of messages) child.stdout.write(`${JSON.stringify(message)}\n`);
    await until(() => child.stdout.readableLength === 0 && child.stdout.writableLength === 0, { what: "the head to read its stdout" });
  };
  const init = writes.find((w) => w.request?.subtype === "initialize");
  if (init) await say({ type: "control_response", response: { subtype: "success", request_id: init.request_id, response: {} } });
  const users = () => writes.filter((w) => w.type === "user");
  await until(() => users().length, { what: "the first message" });
  const session = { type: "system", subtype: "init", session_id: bot.session.sessionId };
  await say(lifecycle(users()[0].uuid, "queued"), lifecycle(users()[0].uuid, "started"), session);
  const moved = () => writes.filter((w) => w.request?.subtype === "background_tasks").map((w) => w.request.tool_use_id);
  const tell = async (words: string) => { bot.send(words); await until(() => users().length === 2, { what: "the second message" }); return users()[1]; };
  const tasks = () => bot.records.flatMap((record) => (record.backgroundTasks ?? []) as BackgroundTask[]);
  return { bot, writes, say, users, moved, tell, tasks, session };
}

/** From the move on: the call returns, claude answers you, then the command ends and claude starts a turn about it. */
async function finishes(t: Awaited<ReturnType<typeof working>>, second: { uuid: string }) {
  const first = t.users()[0].uuid;
  await t.say({ type: "system", subtype: "task_updated", task_id: "b1", patch: { is_backgrounded: true } },
    returned("tu1", { tool_use_result: { backgroundTaskId: "b1" } }), { type: "result", subtype: "success", result: "" },
    lifecycle(first, "cancelled"), lifecycle(second.uuid, "started"), t.session, ...reply("PONG"), lifecycle(second.uuid, "completed"));
  await until(() => !t.bot.turn, { what: "the answered turn to end" });
  expect(t.tasks()).toEqual([expect.objectContaining({ id: "tu1", kind: "command", status: "running", detail: "sleep 60" })]);
  expect(t.bot.tasks.backgroundWorkRunning).toBe(true);
  expect(t.bot.records.at(-1)!.text).toBe("PONG");

  await t.say({ type: "system", subtype: "task_updated", task_id: "b1", patch: { status: "completed" } },
    { type: "system", subtype: "task_notification", task_id: "b1", tool_use_id: "tu1", status: "completed", summary: "completed (exit code 0)" },
    t.session, ...reply("DONE"));
  await until(() => !t.bot.turn && t.bot.records.at(-1)!.text === "DONE", { what: "claude's own turn about the command" });
  expect(t.tasks()).toEqual([expect.objectContaining({ id: "tu1", status: "completed" })]);
  expect(t.bot.tasks.backgroundWorkRunning).toBe(false);
}

describe("words for the bot while its own command runs in the foreground", () => {
  it("move the command first; it is listed as background work until it ends, then claude reports it", async () => {
    const t = await working();
    await t.say(call("tu1"), started("tu1", "b1"));
    expect(t.moved()).toEqual([]);
    const second = await t.tell("status?");
    expect(t.writes.slice(-2).map((w) => w.request?.subtype ?? w.priority)).toEqual(["background_tasks", "now"]);
    expect(t.moved()).toEqual(["tu1"]);
    await finishes(t, second);
  });

  it("in its first seconds: move it once it has its task, while the words are unread", async () => {
    const t = await working();
    await t.say(call("tu1"));
    const second = await t.tell("status?");
    expect(t.moved()).toEqual([]);
    await t.say(lifecycle(second.uuid, "queued"), started("tu1", "b1"));
    expect(t.moved()).toEqual(["tu1"]);
    await finishes(t, second);
  });

  it("move nothing that starts after the words were read", async () => {
    const t = await working();
    const second = await t.tell("status?");
    await t.say(lifecycle(second.uuid, "queued"), lifecycle(second.uuid, "started"), call("tu1"), started("tu1", "b1"));
    expect(t.moved()).toEqual([]);
  });

  it("move nothing when nobody writes", async () => {
    const t = await working();
    await t.say(call("tu1"), started("tu1", "b1"), returned("tu1"), ...reply("done"));
    await until(() => !t.bot.turn, { what: "the turn to end" });
    expect(t.moved()).toEqual([]);
    expect(t.tasks()).toEqual([]);
  });

  it("leave a subagent's command, one already in the background and one that returned alone", async () => {
    const t = await working();
    await t.say(call("sub", {}, "agent-1"), started("sub", "b2"),
      call("bg", { run_in_background: true }), call("old"), started("old", "b3"), returned("old"));
    const second = await t.tell("status?");
    await t.say(lifecycle(second.uuid, "queued"), call("sub2", {}, "agent-1"), started("sub2", "b4"));
    expect(t.moved()).toEqual([]);
  });
});
