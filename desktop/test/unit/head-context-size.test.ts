// Claude and Codex heads say how big their conversation is after each turn (the result's `context`), so a head at
// HEAD_FRESH_SESSION_TOKENS starts a new session at its next turn (bot-cold-resume.test.ts), as an Antigravity head does
// (agy-context-size.test.ts). The size is the LAST model call's prompt, never a running total:
// - Claude: an assistant line's message.usage is one API call's (input_tokens + cache_read_input_tokens +
//   cache_creation_input_tokens: a real main-bot transcript, 2026-12-17, grew 260000 → 261083 → … → 266666 one call at a time,
//   then 31262 right after an auto-compaction); the result line's usage is the turn's sum over its calls.
// - Codex: thread/tokenUsage/updated `tokenUsage.last.totalTokens` (a real rollout: last ~58k while total was 3.4M; after a
//   compaction Codex sends last {input 0, output 0, total 29570}, the compacted size).
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { ClaudeHead, type HeadConfig } from "../../src/core/agent/head";
import { CodexSession, type CodexConfig, type CodexOutput } from "../../src/core/agent/codex";
import { ENGINE_CAPABILITIES, HEAD_FRESH_SESSION_TOKENS } from "../../src/core/agent/capabilities";
import { until } from "../helpers";
import { fakeProcessTree } from "../helpers/typed-fakes-b";

const base: HeadConfig = { command: "claude", cwd: "/tmp", sessionId: "s", resume: false, allowedTools: [] };

function claude() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const items: any[] = [];
  const head = new ClaudeHead({ ...base, harmless: true }, { onItem: (item) => items.push(item), onExit: () => {} },
    fakeProcessTree({ platform: "test", verified: true, spawn: () => ({ pid: 1, child, terminate: async () => ({ killed: [], forced: false }) }) }));
  head.start();
  const lines = async (...messages: unknown[]) => {
    for (const m of messages) child.stdout.write(`${JSON.stringify(m)}\n`);
    await until(() => child.stdout.readableLength === 0 && child.stdout.writableLength === 0, { what: "the head to read its stdout" });
  };
  const result = () => items.findLast((i) => i.kind === "result");
  return { lines, result, items };
}

const call = (id: string, input: number, read: number, write: number, parent: string | null = null, model = "claude-opus-5-5") => ({
  type: "assistant", parent_tool_use_id: parent,
  message: { id, model, content: [{ type: "text", text: "x" }], usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 50 } },
});
const result = (input: number, read: number, write: number) => ({
  type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.1,
  usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 500 },
});

describe("Claude head: the result's context is the last main-conversation call's prompt", () => {
  it("input + cache read + cache creation of the last call, not the result's turn-wide sum", async () => {
    const h = claude();
    await h.lines(call("m1", 2, 258_855, 1_143), call("m2", 2, 259_998, 1_083), result(4, 518_853, 2_226));
    expect(h.result()).toMatchObject({ kind: "result", ok: true, context: 261_083 });
  });

  it("a message split over lines (one per content block) counts once; a subagent's call or an empty synthetic one does not count", async () => {
    const h = claude();
    await h.lines(call("m1", 2, 40_000, 500), call("m1", 2, 40_000, 500), call("sub", 2, 400_000, 0, "toolu_1"),
      call("syn", 0, 0, 0, null, "<synthetic>"), result(2, 40_000, 500));
    expect(h.result()).toMatchObject({ context: 40_502 });
  });

  it("after an auto-compaction the next call's smaller prompt is the size", async () => {
    const h = claude();
    await h.lines(call("m1", 2, 265_624, 1_040), { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 268_002 } },
      call("m2", 2, 9_004, 22_256), result(4, 274_628, 23_296));
    expect(h.result()).toMatchObject({ context: 31_262 });
  });

  it("a turn with no model call keeps the size the last one measured; none measured yet: no context", async () => {
    const h = claude();
    await h.lines(result(0, 0, 0));
    expect(h.result()).not.toHaveProperty("context");
    await h.lines(call("m1", 2, 90_000, 10), result(2, 90_000, 10));
    await h.lines(result(0, 0, 0));
    expect(h.result()).toMatchObject({ context: 90_012 });
  });
});

const COORD = "coord-thread";
const config = (): CodexConfig => ({
  cwd: "/tmp/bot", instructions: "You are a test bot.", workerInstructions: "You are a worker.", resumeThread: null,
  model: null, workerModel: null, effort: null, restoredWorkers: [],
});
const note = (method: string, params: unknown) => JSON.stringify({ method, params });
const breakdown = (input: number, cached: number, output: number, total = input + output) =>
  ({ totalTokens: total, inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 });
const usage = (thread: string, last: ReturnType<typeof breakdown>, total: ReturnType<typeof breakdown>) =>
  note("thread/tokenUsage/updated", { threadId: thread, turnId: "t", tokenUsage: { last, total, modelContextWindow: 258_400 } });

function codex() {
  const session = new CodexSession(config());
  session.start();
  session.receive(JSON.stringify({ id: 1, result: {} }));
  session.receive(JSON.stringify({ id: 2, result: { thread: { id: COORD } } }));
  let turns = 0;
  const turn = (...lines: string[]) => {
    const id = `t${++turns}`;
    const start = session.send(`message ${id}`).map((o) => o.kind === "write" ? (o as { value: any }).value : null).find((w) => w?.method === "turn/start");
    if (!start) throw new Error("no turn/start was sent");
    session.receive(JSON.stringify({ id: start.id, result: { turn: { id } } }));
    const out: CodexOutput[] = [];
    for (const line of [...lines, note("item/completed", { threadId: COORD, turnId: id, item: { type: "agentMessage", id: `m${id}`, text: "ok", phase: "final_answer" } }),
      note("turn/completed", { threadId: COORD, turn: { id, status: "completed" } })]) out.push(...session.receive(line));
    return out.filter((o) => o.kind === "item").map((o) => (o as { item: any }).item).findLast((i) => i.kind === "result");
  };
  return { turn };
}

describe("Codex head: the result's context is tokenUsage.last.totalTokens of the coordinator thread", () => {
  it("the last call's size, not the thread's running total", () => {
    const c = codex();
    expect(c.turn(usage(COORD, breakdown(57_630, 57_420, 32), breakdown(3_255_258, 3_200_000, 9_662)),
      usage(COORD, breakdown(58_377, 58_166, 43), breakdown(3_429_488, 3_380_000, 9_824)))).toMatchObject({ ok: true, context: 58_420 });
  });

  it("after a compaction (last: no input or output, its total the compacted size) the size drops with it", () => {
    const c = codex();
    expect(c.turn(usage(COORD, breakdown(242_493, 240_071, 1_150), breakdown(15_779_036, 15_000_000, 53_170)),
      usage(COORD, breakdown(0, 0, 0, 29_570), breakdown(15_779_036, 15_000_000, 53_170)))).toMatchObject({ context: 29_570 });
  });

  it("a worker's or another thread's usage, or a value that is no count, changes nothing", () => {
    const c = codex();
    expect(c.turn(usage(COORD, breakdown(20_000, 0, 10), breakdown(20_000, 0, 10)), usage("other-thread", breakdown(400_000, 0, 0), breakdown(400_000, 0, 0)),
      usage(COORD, { ...breakdown(1, 0, 0), totalTokens: -5 }, breakdown(1, 0, 0)))).toMatchObject({ context: 20_010 });
    expect(c.turn()).toMatchObject({ context: 20_010 });
  });

  it("none measured yet: no context", () => {
    expect(codex().turn()).not.toHaveProperty("context");
  });

  // CS-03 survivors of the 2026-12-18 mutation batch (.bot/remote-test-logs/head-fresh-150k): the guards on the size itself.
  it("a usage note with no thread id, a fraction or a numeric string changes nothing; a real 0 is a size", () => {
    const c = codex();
    const noThread = JSON.stringify({ method: "thread/tokenUsage/updated", params: { turnId: "t", tokenUsage: { last: breakdown(300_000, 0, 0), total: breakdown(300_000, 0, 0) } } });
    expect(c.turn(usage(COORD, breakdown(20_000, 0, 10), breakdown(20_000, 0, 10)), noThread,
      usage(COORD, { ...breakdown(1, 0, 0), totalTokens: 170_000.5 }, breakdown(1, 0, 0)),
      usage(COORD, { ...breakdown(1, 0, 0), totalTokens: "200000" as unknown as number }, breakdown(1, 0, 0)))).toMatchObject({ context: 20_010 });
    expect(c.turn(usage(COORD, breakdown(0, 0, 0, 0), breakdown(20_000, 0, 10)))).toMatchObject({ context: 0 });
  });

  it("a usage note that comes before the coordinator thread is known (no thread id yet) is not its size", () => {
    const session = new CodexSession(config());
    session.start();
    session.receive(JSON.stringify({ id: 1, result: {} }));
    session.receive(note("thread/tokenUsage/updated", { threadId: null, turnId: "t", tokenUsage: { last: breakdown(300_000, 0, 0), total: breakdown(300_000, 0, 0) } }));
    session.receive(JSON.stringify({ id: 2, result: { thread: { id: COORD } } }));
    const start = session.send("message t1").map((o) => o.kind === "write" ? (o as { value: any }).value : null).find((w) => w?.method === "turn/start");
    session.receive(JSON.stringify({ id: start.id, result: { turn: { id: "t1" } } }));
    const out = [note("item/completed", { threadId: COORD, turnId: "t1", item: { type: "agentMessage", id: "m1", text: "ok", phase: "final_answer" } }),
      note("turn/completed", { threadId: COORD, turn: { id: "t1", status: "completed" } })].flatMap((line) => session.receive(line));
    const done = out.filter((o) => o.kind === "item").map((o) => (o as { item: any }).item).findLast((i) => i.kind === "result");
    expect(done).toMatchObject({ kind: "result", ok: true });
    expect(done).not.toHaveProperty("context");
  });
});

it("one 150k cap for every head engine", () => {
  expect(HEAD_FRESH_SESSION_TOKENS).toBe(150_000);
  for (const engine of ["claude", "codex", "agy"] as const) expect(ENGINE_CAPABILITIES[engine].freshSessionAtContext, engine).toBe(HEAD_FRESH_SESSION_TOKENS);
});
