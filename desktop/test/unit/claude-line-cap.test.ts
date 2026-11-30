// The claude CLI's stdout is read line by line. A line that never ends (a runaway or broken CLI) must not grow the
// reader's buffer without bound: past 8 MB the run fails cleanly, the CLI is ended, and the buffer stays empty
// (the same cap agy's ACP reader has; botlingd grew from ~575 MB to ~12 GB in 100 s on 2026-11-21).
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { ClaudeHead, type HeadConfig, type HeadExit } from "../../src/core/agent/head";
import { until } from "../helpers";
import { MAX_CLI_LINE_CHARS, StreamJsonReader, type TurnOutcome } from "../../src/core/agent/runner";

const MB = 1024 * 1024;
const base: HeadConfig = { command: "claude", cwd: "/tmp", sessionId: "s", resume: false, allowedTools: [] };

function headWithTransport() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const exits: HeadExit[] = [];
  const items: unknown[] = [];
  let terminated = 0;
  const head = new ClaudeHead({ ...base, harmless: true }, { onItem: (item) => items.push(item), onExit: (exit) => exits.push(exit) },
    { platform: "test", verified: true, spawn: () => ({ pid: 1, child, terminate: async () => { terminated++; return { killed: [], forced: false }; } }) } as any);
  head.start();
  // The head reads stdout in its "data" handler: once nothing is left in the stream, every line written so far has been handled.
  const settle = () => until(() => child.stdout.readableLength === 0 && child.stdout.writableLength === 0, { what: "the head to read its stdout" });
  return { head, child, exits, items, terminated: () => terminated, settle };
}

describe("the cap on a claude stdout line", () => {
  it("is 8 MB, like agy's", () => {
    expect(MAX_CLI_LINE_CHARS).toBe(8 * MB);
  });

  it("ClaudeHead: 9 MB without a newline ends the CLI, reports a clean failure and keeps no buffer", async () => {
    const t = headWithTransport();
    const piece = "x".repeat(MB);
    for (let i = 0; i < 9; i++) t.child.stdout.write(piece);
    await t.settle();
    expect(t.terminated()).toBe(1);
    expect((t.head as any).buffer.length).toBe(0);
    // Nothing more is kept once it failed.
    t.child.stdout.write(piece);
    await t.settle();
    expect((t.head as any).buffer.length).toBe(0);
    expect(t.terminated()).toBe(1);
    t.child.emit("close", null, "SIGTERM");
    expect(t.exits).toHaveLength(1);
    expect(t.exits[0]!.stderr).toMatch(/exceeds the 8 MB limit/);
    expect(t.items).toEqual([]);
  });

  it("ClaudeHead: a long line under the cap, and many short lines in one chunk, still go through", async () => {
    const t = headWithTransport();
    const big = JSON.stringify({ type: "system", subtype: "x", pad: "y".repeat(5 * MB) });
    // The line arrives in 1 MB pieces, newline last.
    for (let i = 0; i < big.length; i += MB) t.child.stdout.write(big.slice(i, i + MB));
    t.child.stdout.write("\n");
    await t.settle();
    expect(t.terminated()).toBe(0);
    expect((t.head as any).buffer.length).toBe(0);
    t.child.stdout.write(Array.from({ length: 200 }, () => JSON.stringify({ type: "system", subtype: "y" })).join("\n") + "\n");
    await t.settle();
    expect(t.terminated()).toBe(0);
  });

  it("ClaudeHead: a single 9 MB line that does end in a newline is refused too", async () => {
    const t = headWithTransport();
    t.child.stdout.write("x".repeat(9 * MB) + "\n");
    await t.settle();
    expect(t.terminated()).toBe(1);
    expect((t.head as any).buffer.length).toBe(0);
  });

  it("StreamJsonReader: 9 MB without a newline finishes the turn as failed once, and the buffer does not grow", () => {
    const outcomes: TurnOutcome[] = [];
    const reader = new StreamJsonReader({ onDelta() {}, onFinish: (outcome) => outcomes.push(outcome) });
    const piece = "x".repeat(MB);
    for (let i = 0; i < 9; i++) reader.push(piece);
    expect(outcomes).toEqual([{ status: "failed", text: "", error: expect.stringMatching(/exceeds the 8 MB limit/) }]);
    expect((reader as any).buffer.length).toBe(0);
    reader.push(piece);
    expect((reader as any).buffer.length).toBe(0);
    expect(outcomes).toHaveLength(1);
  });

  it("StreamJsonReader: a turn that already finished is not finished again by a runaway line after it", () => {
    const outcomes: TurnOutcome[] = [];
    const reader = new StreamJsonReader({ onDelta() {}, onFinish: (outcome) => outcomes.push(outcome) });
    reader.push(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    reader.push("x".repeat(9 * MB));
    expect(outcomes).toEqual([{ status: "done", text: "" }]);
  });

  it("StreamJsonReader: a normal turn with a 5 MB line is read as before", () => {
    const outcomes: TurnOutcome[] = [];
    const deltas: string[] = [];
    const reader = new StreamJsonReader({ onDelta: (text) => deltas.push(text), onFinish: (outcome) => outcomes.push(outcome) });
    const pad = JSON.stringify({ type: "system", pad: "z".repeat(5 * MB) });
    reader.push(pad.slice(0, 2 * MB));
    reader.push(pad.slice(2 * MB) + "\n" + JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } } }) + "\n");
    reader.push(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
    expect(deltas).toEqual(["hi"]);
    expect(outcomes).toEqual([{ status: "done", text: "hi" }]);
  });
});
