// Words sent into a running Claude worker are read only when its tool call returns (2026-12-25: behind `sleep 590` they
// waited 7 min 26 s). So a foreground Bash of the worker is moved to the background (`background_tasks`), which does not
// stop it, and it then counts as background work like one started with run_in_background: it holds the report.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeWorkers } from "../../src/core/agent/claude-workers";
import { ClaudeHead } from "../../src/core/agent/head";
import { parseLine } from "../../src/core/agent/stream";
import { HeadEvents } from "../../src/core/bot/head-events";
import type { ProcessTreeAdapter } from "../../src/core/process/tree";
import { claudeHarness, type FakeHead } from "../claude-workers-fake";

// The event shapes are copied from a real `claude -p --output-format stream-json --verbose` run (2.1.358).
const started = (task: string, tool: string, more: Record<string, unknown> = {}) => ({ type: "system", subtype: "task_started",
  task_id: task, run_id: `r-${task}`, tool_use_id: tool, description: `run ${task}`, is_backgrounded: false, task_type: "local_bash", ...more });
const updated = (task: string, patch: Record<string, unknown>) => ({ type: "system", subtype: "task_updated", task_id: task, run_id: `r-${task}`, patch });
const notified = (task: string, tool: string, status = "completed") => ({ type: "system", subtype: "task_notification", task_id: task, run_id: `r-${task}`,
  tool_use_id: tool, status, output_file: "/tmp/o", summary: `Background command "run ${task}" completed (exit code 0)` });
const toolResult = (tool: string) => ({ type: "user", parent_tool_use_id: null,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: tool, content: "ok", is_error: false }] } });
const lifecycle = (uuid: string, state: string) => ({ type: "command_lifecycle", command_uuid: uuid, state });

const made: ClaudeWorkers[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => { vi.useRealTimers(); for (const w of made.splice(0)) await w.close(); });
const wait = (ms = 20) => vi.advanceTimersByTimeAsync(ms);

async function open() {
  const h = claudeHarness(undefined, { keepAliveMs: 10 });
  made.push(h.workers);
  const { task_id } = await h.workers.tool("app_handoff", { instructions: "Build" }) as { task_id: string };
  const head = h.heads[0]!;
  const line = (message: unknown, to: FakeHead = head) => { for (const item of parseLine(JSON.stringify(message))) h.say(to, item); };
  const tell = (words: string) => expect(h.workers.sendToWorker(task_id, words)).toMatchObject({ ok: true, how: "steered" });
  const moved = () => head.log.filter((entry) => entry.startsWith("background "));
  const waits = () => h.items.filter((i) => i.kind === "subagentWaitingOn");
  return { h, task_id, head, line, tell, moved, waits };
}

describe("words for a worker with a foreground command running", () => {
  it("move the command to the background first, then go in once", async () => {
    const { head, line, tell } = await open();
    line(started("b1", "tu1"));
    tell("Status?");
    expect(head.log.slice(1)).toEqual(["background tu1", "send Status?"]);
  });

  it("move every foreground command of a parallel batch", async () => {
    const { line, tell, moved } = await open();
    line(started("b1", "tu1"));
    line(started("b2", "tu2"));
    tell("Status?");
    expect(moved()).toEqual(["background tu1", "background tu2"]);
  });

  it("move nothing when none runs: finished, moved already, started in the background, or an agent", async () => {
    const { head, line, tell, moved } = await open();
    line(started("b1", "tu1"));
    line(toolResult("tu1"));
    line(started("b2", "tu2"));
    line(updated("b2", { is_backgrounded: true }));
    line(started("b3", "tu3", { is_backgrounded: true }));
    line(started("b4", "tu4", { task_type: "local_agent" }));
    line(started("b5", "tu5"));
    line(notified("b5", "tu5"));
    tell("Status?");
    expect(moved()).toEqual([]);
    expect(head.log.at(-1)).toBe("send Status?");
  });

  it("move a command that only now gets its task (the CLI refuses in its first seconds), while the words are unread", async () => {
    const { head, line, tell, moved } = await open();
    tell("Status?");
    line(lifecycle(head.sent.at(-1)!.uuid, "queued"));
    line(started("b1", "tu1"));
    expect(moved()).toEqual(["background tu1"]);
    line(lifecycle(head.sent.at(-1)!.uuid, "completed"));
    line(started("b2", "tu2"));
    expect(moved()).toEqual(["background tu1"]);
    expect(head.sent.map((m) => m.text)).toEqual(["Build", "Status?"]);
  });

  it("still reach a head that cannot move a command", async () => {
    const { head, line, tell } = await open();
    head.background = undefined;
    line(started("b1", "tu1"));
    tell("Status?");
    expect(head.sent.map((m) => m.text)).toEqual(["Build", "Status?"]);
  });
});

describe("a command moved to the background", () => {
  it("holds the report like one started there, shows on the row, and the report follows its end", async () => {
    const { h, task_id, head, line, waits } = await open();
    line(started("b1", "tu1"));
    line(updated("b1", { is_backgrounded: true }));
    line(toolResult("tu1"));
    h.result(head, "The build is still running.");
    await wait(30);
    expect(h.reports).toEqual([]);
    expect(waits().at(-1)).toMatchObject({ id: task_id, on: { kind: "command", title: "run b1", queued: 0 } });
    expect(head.finished).toBe(false);
    line(updated("b1", { status: "completed", end_time: 1 }));
    line(notified("b1", "tu1"));
    line({ type: "system", subtype: "init", session_id: head.config.sessionId });
    h.result(head, "Built.");
    await wait(20);
    expect(h.reports).toHaveLength(1);
    expect(h.reports[0]!.text).toContain("Built.");
    expect(h.reports[0]!.text).toContain("The build is still running.");
  });

  it("releases the report when it fails", async () => {
    const { h, head, line } = await open();
    line(started("b1", "tu1"));
    line(updated("b1", { is_backgrounded: true }));
    line(toolResult("tu1"));
    h.result(head, "Waiting.");
    await wait(30);
    expect(h.reports).toEqual([]);
    line(notified("b1", "tu1", "failed"));
    line({ type: "system", subtype: "init", session_id: head.config.sessionId });
    h.result(head, "The build failed.");
    await wait(20);
    expect(h.reports).toHaveLength(1);
    expect(h.reports[0]!.text).toContain("The build failed.");
  });

  it("does not hold the report when it only ran in the foreground", async () => {
    const { h, head, line } = await open();
    line(started("b1", "tu1"));
    line(updated("b1", { status: "completed", end_time: 1 }));
    line(notified("b1", "tu1"));
    line(toolResult("tu1"));
    h.result(head, "Built.");
    await wait(20);
    expect(h.reports).toHaveLength(1);
  });

  it("is gone with its process when the worker is stopped", async () => {
    const { h, task_id, line } = await open();
    line(started("b1", "tu1"));
    line(updated("b1", { is_backgrounded: true }));
    line(started("b2", "tu2"));
    await h.workers.tool("app_cancel_task", { task_id });
    await wait(20);
    const proc = (h.workers as unknown as { adapter: { procs: Map<string, { background: Map<string, unknown>; foreground: Map<string, unknown> }> } }).adapter.procs.get(task_id)!;
    expect([proc.background.size, proc.foreground.size]).toEqual([0, 0]);
  });
});

describe("a bot's own head", () => {
  it("drops the foreground command items before they touch the bot", () => {
    const head = {} as never;
    // Anything but the two reads of the stale-head check would be the item acting on the bot.
    const host = new Proxy({ head, ending: new WeakSet() }, { get(target, key) {
      if (key in target) return Reflect.get(target, key);
      throw new Error(`touched ${String(key)}`);
    } });
    const events = new HeadEvents(host as never, host as never);
    for (const item of [started("b1", "tu1"), updated("b1", { is_backgrounded: true })].flatMap((m) => parseLine(JSON.stringify(m)))) {
      expect(() => events.onItem(head, item as never)).not.toThrow();
    }
  });
});

describe("ClaudeHead.background", () => {
  it("writes one background_tasks control request for the call, and a refusal changes nothing", () => {
    const writes: { type: string; request?: unknown; request_id?: string }[] = [];
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin.on("data", (chunk) => { for (const text of String(chunk).split("\n").filter(Boolean)) writes.push(JSON.parse(text)); });
    const head = new ClaudeHead({ command: "claude", cwd: "/tmp", sessionId: "s", resume: false, allowedTools: ["Bash"], harmless: true },
      { onItem() {}, onExit() {} }, { platform: "test", verified: true,
        spawn: () => ({ pid: 1, child, terminate: async () => ({ killed: [], forced: false }) }) } as unknown as ProcessTreeAdapter);
    head.start();
    head.background("tu1");
    head.send("Status?", "A0000000-0000-0000-0000-000000000000");
    expect(writes.map((w) => w.type)).toEqual(["control_request", "user"]);
    expect(writes[0]!.request).toEqual({ subtype: "background_tasks", tool_use_id: "tu1" });
    expect(writes[1]).not.toHaveProperty("priority");
    child.stdout.write(`${JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: writes[0]!.request_id, error: "no" } })}\n`);
    expect(writes).toHaveLength(2);
  });
});
