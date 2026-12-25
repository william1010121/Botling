// The bounds on a Codex coordinator's command monitors (app_monitor_start, approveMonitor, completeMonitor), seen through the session.
import { describe, expect, it } from "vitest";
import { CodexSession, type CodexConfig, type CodexOutput } from "../../src/core/agent/codex";
import type { CommandMonitor } from "../../src/core/agent/monitors";

const OWNER = "owner-session", THREAD = "coord-thread", TURN = "t1";

/** A session whose coordinator has a turn under way, so it can call its tools. */
function working(restoredMonitors: CommandMonitor[] = []) {
  const config: CodexConfig = { cwd: "/tmp/bot", instructions: "You are a test bot.", workerInstructions: "You are a worker.",
    resumeThread: null, model: null, workerModel: null, effort: null, restoredWorkers: [], ownerSession: OWNER, restoredMonitors };
  const session = new CodexSession(config);
  const receive = (value: unknown) => session.receive(JSON.stringify(value));
  session.start();
  receive({ id: 1, result: {} });
  receive({ id: 2, result: { thread: { id: THREAD } } });
  session.send("go");
  receive({ id: 3, result: { turn: { id: TURN } } });
  let calls = 0;
  const start = (command: string) => {
    const id = 100 + ++calls;
    const out = receive({ method: "item/tool/call", id, params: { threadId: THREAD, turnId: TURN, callId: `call-${calls}`, tool: "app_monitor_start", arguments: { command } } });
    const reply = out.flatMap((o: CodexOutput) => (o.kind === "write" && o.value.id === id ? [o.value.result as { success: boolean; contentItems: { text: string }[] }] : []))[0]!;
    return { success: reply.success, payload: JSON.parse(reply.contentItems[0]!.text) as { monitor_id?: string; error?: string } };
  };
  return { session, start };
}

const settled = (n: number, wake: CommandMonitor["wake"]): CommandMonitor => ({ id: `old-${n}`, owner: OWNER.toUpperCase(), command: "make", cwd: "/tmp/bot",
  state: "succeeded", stdout: "", stderr: "", detail: "", wake, createdAt: n });
const LIMIT = { success: false, payload: { error: "Monitor limit reached; cancel active monitors or resolve pending results." } };

describe("how many monitors a coordinator keeps", () => {
  it("at 128, drops the oldest settled one to make room", () => {
    const h = working(Array.from({ length: 128 }, (_, n) => settled(n, "delivered")));
    expect(h.start("make test").success).toBe(true);
    const ids = h.session.monitorRecords.map((record) => record.id);
    expect(ids).toHaveLength(128);
    expect(ids).not.toContain("old-0");
    expect(ids).toContain("old-1");
  });

  it("at 128 with none that may be dropped, refuses another", () => {
    const h = working(Array.from({ length: 128 }, (_, n) => settled(n, "uncertain")));
    expect(h.start("make test")).toEqual(LIMIT);
    expect(h.session.monitorRecords).toHaveLength(128);
  });

  it("allows 16 active at once and refuses the 17th", () => {
    const h = working();
    for (let n = 0; n < 16; n++) expect(h.start(`make ${n}`).success).toBe(true);
    expect(h.start("make 16")).toEqual(LIMIT);
    expect(h.session.monitorRecords).toHaveLength(16);
  });
});

describe("which commands a monitor takes", () => {
  it.each([
    ["more than 16384 bytes", "a".repeat(16_385)],
    ["a NUL character", "ls\0 -l"],
  ])("refuses one with %s", (_what, command) => {
    const h = working();
    expect(h.start(command).success).toBe(false);
    expect(h.session.monitorRecords).toEqual([]);
  });

  it("takes one of exactly 16384 bytes", () => {
    expect(working().start("a".repeat(16_384)).success).toBe(true);
  });
});

describe("when a monitor may be approved or completed", () => {
  it("runs nothing approved after the app-server went away", () => {
    const h = working();
    const id = h.start("make test").payload.monitor_id!;
    h.session.exited("gone");
    expect(h.session.approveMonitor(id, true)).toEqual([]);
    expect(h.session.monitorRecords[0]!.state).toBe("awaitingApproval");
  });

  it("takes no result for a command that is not running", () => {
    const h = working();
    const id = h.start("make test").payload.monitor_id!;
    expect(h.session.completeMonitor(id, { exitCode: 0 }, null)).toEqual([]);
    expect(h.session.monitorRecords[0]).toMatchObject({ state: "awaitingApproval", wake: "none" });
  });
});
