// The start projection (each worker core's first `projectAll`) writes agents.json at most once, however many bots and
// worker records there are: every one of those writes is the whole file, synced, on the server's only thread.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Core } from "../../src/core/server";
import { AgentRegistry, FINISHED_KEEP, type HostFacts } from "../../src/core/agent-registry";
import { AgentStore } from "../../src/core/store/agent-store";
import { saveProjectRow } from "../../src/core/projects";
import { Layout } from "../../src/core/store/workspace";
import { INDEX_FORMAT } from "../../src/core/store/subagent-store";
import { toSwiftDate } from "../../src/core/store/records";
import type { SubagentRecord } from "../../src/core/subagents";
import { tempDir } from "../helpers";

afterEach(() => { vi.restoreAllMocks(); });

const BOTS = 5, WORKERS = 120; // together past FINISHED_KEEP, so finished records are left out of the registry

function fixture() {
  const dir = tempDir("agents-start");
  const folder = tempDir("agents-start-project");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  const now = Date.now();
  for (let b = 0; b < BOTS; b++) {
    const id = `C0FFEE00-0000-4000-8000-00000000000${b}`;
    saveProjectRow(dir, { id, name: `bot-${b}`, folder, avatar: "square", job: "helps" });
    const store = Layout.bot(dir, id);
    mkdirSync(store, { recursive: true });
    const ids = Array.from({ length: WORKERS }, (_, i) => `task-${b}-${i}`);
    // Ended within the last day, one second apart: only the count decides who is left out.
    const endedAt = (i: number) => now - 3_600_000 - (b * WORKERS + i) * 1_000;
    writeFileSync(join(store, "subagents.json"), JSON.stringify({ format: INDEX_FORMAT, subagents: ids.map((task, i) => ({
      id: task, description: `Task ${task}`, prompt: "p", status: "completed", background: true, type: "general-purpose",
      startedAt: toSwiftDate(endedAt(i) - 1_000), endedAt: toSwiftDate(endedAt(i)), result: "done", stepCount: 1, toolCount: 1,
    })) }));
    writeFileSync(join(store, "worker-ledger.json"), JSON.stringify({ version: 3, imported: [], records: ids.map((task, i) => ({
      v: 3, id: task, engine: "claude", adapter: "claude-process", name: task, instructions: "x", type: "general-purpose", ownerSessionId: "s", run: 1,
      status: "done", report: { state: "acknowledged", text: "done", status: "done", attempts: 0 }, conversationId: `c-${task}`, processes: [],
      createdAt: endedAt(i) - 1_000, runStartedAt: endedAt(i) - 1_000, endedAt: endedAt(i), engineData: {},
    })) }));
  }
  const open = () => new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  return { dir, open };
}

describe("agents.json writes during the start projection", () => {
  it("is written at most once, with many bots and worker records", async () => {
    const h = fixture();
    const first = h.open();
    await new Promise((resolve) => setImmediate(resolve));
    await first.shutdown();

    const saves = vi.spyOn(AgentStore.prototype, "save");
    const seen = vi.spyOn(AgentRegistry.prototype, "observe");
    const batched = vi.spyOn(AgentRegistry.prototype, "startProjection");
    const core = h.open();
    try {
      saves.mockClear(); // the constructor's reconcile writes once
      await new Promise((resolve) => setImmediate(resolve));
      expect(seen.mock.calls.length).toBe(BOTS * WORKERS); // the projection did run
      expect(batched.mock.calls.length).toBe(BOTS); // every worker core's went through the batch
      expect(core.agents.all.length).toBe(FINISHED_KEEP);
      expect(saves.mock.calls.length).toBeLessThanOrEqual(1);
    } finally { await core.shutdown(); }
  });
});

const A = "AAAAAAAA-0000-4000-8000-000000000001";
const host: HostFacts = { botId: A, engine: "codex", sessionId: "coord", folder: "/w/a", kind: "codex-thread" };
const sub = (id: string, more: Partial<SubagentRecord> = {}): SubagentRecord =>
  ({ id, description: `Task ${id}`, prompt: "p", status: "running", background: true, startedAt: 800_000_000, steps: [], type: "codex-worker", ...more });
const statesOnDisk = (dir: string) => new AgentStore(dir).load()?.agents.map((r) => `${r.nativeId}:${r.state}`).sort() ?? [];
const turn = () => new Promise((resolve) => setImmediate(resolve));

describe("AgentRegistry.startProjection", () => {
  it("writes once for every queued projection, and a state change outside it is still written at once", async () => {
    const dir = tempDir("agents-batch");
    const registry = new AgentRegistry(new AgentStore(dir));
    const saves = vi.spyOn(AgentStore.prototype, "save");
    for (const bot of ["a", "b"]) registry.startProjection(() => { for (let i = 0; i < 5; i++) registry.observe(host, sub(`${bot}${i}`)); });
    await turn();
    expect(saves.mock.calls.length).toBe(1);
    expect(statesOnDisk(dir)).toHaveLength(10);
    registry.startProjection(() => {}); // nothing owed after that write
    await turn();
    expect(saves.mock.calls.length).toBe(1);
    registry.observe(host, sub("a0", { status: "failed" }));
    expect(saves.mock.calls.length).toBe(2);
    expect(statesOnDisk(dir)).toContain("a0:failed");
  });

  it("writes the state changes of a projection once", async () => {
    const dir = tempDir("agents-batch-changes");
    const registry = new AgentRegistry(new AgentStore(dir));
    for (const id of ["x", "y"]) registry.observe(host, sub(id));
    const saves = vi.spyOn(AgentStore.prototype, "save");
    registry.startProjection(() => { for (const id of ["x", "y"]) registry.observe(host, sub(id, { status: "failed" })); });
    await turn();
    expect(saves.mock.calls.length).toBe(1);
    expect(statesOnDisk(dir)).toEqual(["x:failed", "y:failed"]);
  });

  it("does not write for a new record that the retention removes at once", async () => {
    const dir = tempDir("agents-left-out");
    const registry = new AgentRegistry(new AgentStore(dir));
    registry.startProjection(() => { for (let i = 0; i < FINISHED_KEEP; i++) registry.observe(host, sub(`kept-${i}`, { status: "completed" })); });
    await turn();
    const saves = vi.spyOn(AgentStore.prototype, "save");
    registry.observe(host, sub("old", { status: "completed", endedAt: toSwiftDate(Date.now() - 3_600_000) }));
    expect(registry.byNative(A, "codex", "old")).toBeUndefined();
    expect(saves.mock.calls.length).toBe(0);
  });

  it("a failed end write stays owed and the next projection writes it", async () => {
    const dir = tempDir("agents-batch-failed");
    const registry = new AgentRegistry(new AgentStore(dir));
    const saves = vi.spyOn(AgentStore.prototype, "save").mockImplementationOnce(() => { throw new Error("disk full"); });
    registry.startProjection(() => { registry.observe(host, sub("kept")); });
    await turn();
    expect(statesOnDisk(dir)).toEqual([]);
    registry.startProjection(() => {});
    await turn();
    expect(saves.mock.calls.length).toBe(2);
    expect(statesOnDisk(dir)).toEqual(["kept:running"]);
  });

  it("a projection that throws neither stops the others nor leaves writes off", async () => {
    const dir = tempDir("agents-batch-throw");
    const registry = new AgentRegistry(new AgentStore(dir));
    registry.startProjection(() => { registry.observe(host, sub("before")); throw new Error("boom"); });
    registry.startProjection(() => { registry.observe(host, sub("after")); });
    await turn();
    expect(statesOnDisk(dir)).toEqual(["after:running", "before:running"]);
    registry.observe(host, sub("later"));
    expect(statesOnDisk(dir)).toContain("later:running");
  });

  it("a move intent made during a projection is still written at once", async () => {
    const dir = tempDir("agents-batch-move");
    const registry = new AgentRegistry(new AgentStore(dir));
    let onDisk = 0;
    registry.startProjection(() => {
      const made = registry.observe(host, sub("moving"));
      registry.beginMove({ id: "mv-1", agentId: made.id, kind: "owner", from: { owner: { botId: A, engine: "codex" } }, to: { owner: { botId: "B", engine: "codex" } }, phase: "intent", at: 1 });
      onDisk = new AgentStore(dir).load()?.moves.length ?? 0;
    });
    await turn();
    expect(onDisk).toBe(1);
  });
});
