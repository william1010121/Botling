// agents.json is rewritten whole on every progress, and it was 6-8 MB (969 rows; ~9 KB for each idle worker, most of it
// the prompt and last report copied from the host book). What is written for an agent that stays with its own host and
// is finished is its short form; the host book is the source of the text and `reconcile` fills it in again at start.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRegistry, newMoveId, type HostFacts, type StartupHost } from "../../src/core/agent-registry";
import { AgentStore, PERSISTED_TEXT_LIMIT, PROGRESS_SAVE_MS } from "../../src/core/store/agent-store";
import type { SubagentRecord } from "../../src/core/subagents";
import { tempDir } from "../helpers";

const A = "AAAAAAAA-0000-4000-8000-000000000001";
const B = "BBBBBBBB-0000-4000-8000-000000000002";
const codexHost: HostFacts = { botId: A, engine: "codex", sessionId: "coord-1", folder: "/w/a", kind: "codex-thread" };
const sub = (id: string, more: Partial<SubagentRecord> = {}): SubagentRecord =>
  ({ id, description: `Task ${id}`, prompt: "p".repeat(4_000), status: "running", background: true, startedAt: 800_000_000, steps: [], ...more });
const read = (dir: string) => (JSON.parse(readFileSync(join(dir, "agents.json"), "utf8")) as { agents: Array<{ nativeId: string; summary: { prompt: string; lastReport: string | null } }> }).agents;

afterEach(() => { vi.useRealTimers(); });

describe("what agents.json holds", () => {
  it("a finished agent of its own host is written short; a running one and one owned elsewhere are written whole; memory is untouched", () => {
    const dir = tempDir("agents-slim");
    const r = new AgentRegistry(new AgentStore(dir));
    const long = "r".repeat(4_000);
    const idle = r.observe(codexHost, sub("task-idle", { type: "codex-worker", status: "completed", result: long }));
    const done = r.observe({ ...codexHost, kind: "claude-sidechain", engine: "claude" }, sub("toolu_done", { status: "completed", result: long }));
    r.observe(codexHost, sub("task-run", { type: "codex-worker" }));
    const away = r.observe(codexHost, sub("task-away", { type: "codex-worker", status: "completed", result: long }));
    const move = { id: newMoveId(), agentId: away.id, kind: "owner" as const, from: { owner: { botId: A, engine: "codex" as const } }, to: { owner: { botId: B, engine: "claude" as const } }, phase: "intent" as const, at: 1 };
    r.beginMove(move); r.commitMove(move.id); r.endMove(move.id);
    r.save(true);
    const rows = new Map(read(dir).map((row) => [row.nativeId, row]));
    for (const id of ["task-idle", "toolu_done"]) {
      expect(rows.get(id)!.summary.prompt.length).toBe(PERSISTED_TEXT_LIMIT);
      expect(rows.get(id)!.summary.lastReport!.length).toBe(PERSISTED_TEXT_LIMIT);
    }
    expect(rows.get("task-run")!.summary.prompt.length).toBe(4_000);
    expect(rows.get("task-away")!.summary.prompt.length).toBe(4_000);
    expect(rows.get("task-away")!.summary.lastReport!.length).toBe(4_000);
    expect(r.get(idle.id)!.summary.prompt.length).toBe(4_000);
    expect(r.get(done.id)!.summary.lastReport!.length).toBe(4_000);
  });

  it("the text comes back from the host book at the next start", () => {
    const dir = tempDir("agents-slim-reload");
    const first = new AgentRegistry(new AgentStore(dir));
    const book = sub("task-idle", { type: "codex-worker", status: "completed", result: "r".repeat(4_000) });
    const made = first.observe(codexHost, book);
    first.save(true);
    const again = new AgentRegistry(new AgentStore(dir));
    expect(again.get(made.id)!.summary.prompt.length).toBe(PERSISTED_TEXT_LIMIT);
    const startup: { hosts: StartupHost[]; bots: Set<string> } = { hosts: [{ ...codexHost, running: false, list: [book] }], bots: new Set([A]) };
    again.reconcile(startup);
    expect(again.get(made.id)!.summary.prompt.length).toBe(4_000);
    expect(again.get(made.id)!.summary.lastReport!.length).toBe(4_000);
  });

  it("the short form is 300 characters, and a progress save that is flushed (at quit) is written short too", () => {
    expect(PERSISTED_TEXT_LIMIT).toBe(300);
    const dir = tempDir("agents-slim-flush");
    const r = new AgentRegistry(null);
    r.observe(codexHost, sub("task-idle", { type: "codex-worker", status: "completed", result: "r".repeat(4_000) }));
    const store = new AgentStore(dir);
    store.saveSoon(() => ({ format: "botling-agents-v1" as const, agents: r.all, moves: [] }));
    store.flush();
    const row = read(dir)[0]!;
    expect(row.summary.prompt.length).toBe(300);
    expect(row.summary.lastReport!.length).toBe(300);
  });

  it("a short text is written as it is", () => {
    const dir = tempDir("agents-slim-short");
    const r = new AgentRegistry(new AgentStore(dir));
    r.observe(codexHost, sub("task-idle", { type: "codex-worker", status: "completed", prompt: "short", result: "ok" }));
    r.save(true);
    expect(read(dir)[0]!.summary).toMatchObject({ prompt: "short", lastReport: "ok" });
  });
});

describe("progress saves", () => {
  it("many progress saves inside the window are one write, PROGRESS_SAVE_MS after the first", () => {
    vi.useFakeTimers();
    const dir = tempDir("agents-progress");
    const store = new AgentStore(dir);
    let builds = 0;
    const file = () => { builds++; return { format: "botling-agents-v1" as const, agents: [], moves: [] }; };
    for (let i = 0; i < 20; i++) { store.saveSoon(file); vi.advanceTimersByTime(PROGRESS_SAVE_MS / 40); }
    expect(existsSync(join(dir, "agents.json"))).toBe(false);
    vi.advanceTimersByTime(PROGRESS_SAVE_MS);
    expect(existsSync(join(dir, "agents.json"))).toBe(true);
    expect(builds).toBe(1);
    expect(PROGRESS_SAVE_MS).toBeGreaterThanOrEqual(1_000);
  });
});
