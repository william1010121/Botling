// An Antigravity worker the app went away from mid-run (a crash): after the restart its ledger says it was interrupted
// (on disk, before its head is up), its row knows its saved ACP session and shows the run a Resume continues, and a
// Resume through `agent.message` (the command table) continues that same session (session/load, never session/new) as
// its next run, once. The ACP peer is a replay that knows only the saved session: nothing is launched, no model is asked.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Command } from "../../src/contract";
import type { AgyConfig } from "../../src/core/agent/agy";
import { AgyAcpProtocol } from "../../src/core/agent/agy-acp-protocol";
import { AgyWorkers, agyWorkerHost, type AgyWorkerHead } from "../../src/core/agent/agy-workers";
import type { HeadHandlers } from "../../src/core/agent/head";
import { saveProjectRow } from "../../src/core/projects";
import { Core } from "../../src/core/server";
import { INDEX_FORMAT } from "../../src/core/store/subagent-store";
import { Layout } from "../../src/core/store/workspace";
import { INTERRUPTED_REPORT } from "../../src/core/worker-core";
import { tempDir } from "../helpers";

const PROJECT = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const TASK = "13571234-1234-4234-8234-123456789012";
const DONE = "24681234-1234-4234-8234-123456789012";
const SESSION = "12345678-1234-4123-8456-123456789012";
const RESUME_WORDS = "Continue this task from its saved conversation.";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const clean of cleanups.splice(0).reverse()) await clean(); });

const ledgerRecord = (id: string, over: Record<string, unknown>) => ({ v: 3, id, engine: "agy", adapter: "agy-acp", name: "Resume fixture",
  instructions: "Original fixture task", type: null, ownerSessionId: "owner", run: 1, status: "running",
  report: { state: "none", attempts: 0, status: null, text: null }, conversationId: SESSION,
  // A pid no process has: its old group is confirmed gone before a resume may start (CS-15).
  processes: [{ pid: 2147483646, started: "fixture" }], createdAt: 1_000, runStartedAt: 1_000, endedAt: null, engineData: {}, ...over });

/** A data folder with one Antigravity project bot whose worker the app went away from at work (the index never got its ACP session). */
function crashedApp() {
  const dir = tempDir("agy-worker-resume");
  const folder = tempDir("agy-worker-resume-project");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  saveProjectRow(dir, { id: PROJECT, name: "botling", folder, avatar: "triangle" });
  const store = Layout.bot(dir, PROJECT);
  mkdirSync(join(store, "subagents"), { recursive: true });
  writeFileSync(join(store, "bot.json"), JSON.stringify({ engine: "agy", heads: { engines: ["agy"] } }));
  const row = (id: string, status: string) => ({ id, description: "Resume fixture", prompt: "Original fixture task", status, background: true, startedAt: 800_000_000,
    type: "agy-worker", execution: { run: 1, ownerSessionId: "owner", threadId: null, turnId: null }, stepCount: 0, toolCount: 0 });
  writeFileSync(join(store, "subagents.json"), JSON.stringify({ format: INDEX_FORMAT, subagents: [row(TASK, "running"), row(DONE, "completed")] }));
  writeFileSync(join(store, "worker-ledger.json"), JSON.stringify({ version: 3, imported: [], records: [
    ledgerRecord(TASK, {}),
    ledgerRecord(DONE, { status: "done", processes: [], endedAt: 2_000, report: { state: "acknowledged", attempts: 1, status: "completed", text: "Done before." } }),
  ] }));
  const ledger = () => (JSON.parse(readFileSync(join(store, "worker-ledger.json"), "utf8")) as { records: Record<string, any>[] }).records;
  return { dir, folder, store, ledger };
}

function start(dir: string, shutLater = true) {
  const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  if (shutLater) cleanups.push(() => core.shutdown());
  return core;
}

/** ACP over a replay peer: it answers only the saved session; any other session (or a new one) is an error it records. */
function replay(frames: Record<string, any>[], errors: Error[]) {
  return (config: AgyConfig, handlers: HeadHandlers): AgyWorkerHead => {
    const protocol: AgyAcpProtocol = new AgyAcpProtocol(config, (frame) => {
      frames.push(frame);
      queueMicrotask(() => {
        const answer = (result: unknown) => protocol.receive({ jsonrpc: "2.0", id: frame.id, result });
        const refuse = (message: string) => protocol.receive({ jsonrpc: "2.0", id: frame.id, error: { code: -32002, message } });
        if (frame.method === "initialize") return answer({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
        if (frame.id === undefined) return;
        if (frame.params?.sessionId !== SESSION) return refuse(`Unexpected ${frame.method} outside the saved session`);
        if (frame.method === "session/load") return answer({});
        if (frame.method === "session/set_config_option") return answer({ configOptions: [{ id: "mode", currentValue: "default" }] });
        if (frame.method === "session/prompt") {
          protocol.receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESSION,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checkpoint verified in the saved session." } } } });
          return answer({ stopReason: "end_turn" });
        }
        refuse(`Unexpected ${frame.method}`);
      });
    }, handlers.onItem, (error) => errors.push(error));
    return { start() {}, send(words, id) { void protocol.send(words, id); }, answer() {},
      async terminate() { protocol.close(); return { killed: [], forced: false }; } };
  };
}

it("after a crash the interruption is in the ledger on disk and the row knows the saved session and the run a Resume continues", async () => {
  const app = crashedApp();
  const core = start(app.dir, false);
  const [cut, done] = app.ledger();
  expect(cut).toMatchObject({ id: TASK, status: "interrupted", interruptedBy: "crash", recovery: "required", run: 1, conversationId: SESSION,
    report: { state: "none", status: "interrupted", text: INTERRUPTED_REPORT.crash } });
  expect(cut!.endedAt).toEqual(expect.any(Number));
  // A run that had ended is not touched.
  expect(done).toMatchObject({ id: DONE, status: "done", endedAt: 2_000, report: { state: "acknowledged", text: "Done before." } });
  const bot = core.bots.get(PROJECT)!;
  expect(bot.subagentView(TASK).subagent).toMatchObject({ status: "stopped", execution: { run: 1, threadId: SESSION }, resumeRun: 1 });
  // Ended normally: nothing to resume.
  expect(bot.subagentView(DONE).subagent.resumeRun ?? null).toBeNull();
  // A second start finds the ledger already settled: the interruption keeps its first time.
  const endedAt = cut!.endedAt;
  await core.shutdown();
  start(app.dir);
  expect(app.ledger()[0]).toMatchObject({ status: "interrupted", interruptedBy: "crash", endedAt });
});

it("a Resume continues the interrupted run in its own saved ACP session, as its next run, once", async () => {
  const app = crashedApp();
  const core = start(app.dir);
  // The boot receipt committed (as question-ignore / server-legacy-replay do), without starting any bot's head.
  core.activated = true;
  const bot = core.bots.get(PROJECT)!;
  const frames: Record<string, any>[] = [];
  const errors: Error[] = [];
  const workers = new AgyWorkers({ command: "replay", cwd: app.folder, acpHome: join(app.dir, "agy-acp", PROJECT), sessionId: "owner", resume: true },
    (item) => bot.workers.onWorkerOutput(item), () => {}, replay(frames, errors), bot.workers.workerCore);
  cleanups.push(() => workers.close().catch(() => undefined));
  const host = agyWorkerHost(() => workers);
  vi.spyOn(bot, "workerHostFor").mockImplementation((id: string) => (id === TASK || id === DONE ? host : null));
  const handle = (cmd: Record<string, unknown>): Promise<unknown> => core.handle(Command.parse({ type: "agent.message", botId: PROJECT, ...cmd }), new AbortController().signal);

  // Refused: a run other than the one shown, and a worker with no interrupted run.
  await expect(handle({ subagentId: TASK, text: RESUME_WORDS, resumeRun: 2 })).rejects.toThrow(/another run/);
  await expect(handle({ subagentId: DONE, text: RESUME_WORDS, resumeRun: 1 })).rejects.toThrow(/no interrupted run/);
  expect(frames).toEqual([]);

  // A double press: one Resume starts, the other is refused (never queued for later).
  const results = await Promise.allSettled([handle({ subagentId: TASK, text: RESUME_WORDS, resumeRun: 1 }), handle({ subagentId: TASK, text: RESUME_WORDS, resumeRun: 1 })]);
  expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(results.find((result) => result.status === "fulfilled")).toMatchObject({ value: { how: "newRun", run: 2 } });
  expect(core.agents.byHostBot(PROJECT, TASK)?.relay.pendingMessages ?? []).toEqual([]);

  await vi.waitFor(() => expect(app.ledger()[0]).toMatchObject({ id: TASK, run: 2, status: "done" }), { timeout: 5_000 });
  expect(errors).toEqual([]);
  expect(frames.filter((frame) => frame.method === "session/new")).toEqual([]);
  expect(frames.filter((frame) => frame.method === "session/load")).toMatchObject([{ params: { sessionId: SESSION } }]);
  const prompts = frames.filter((frame) => frame.method === "session/prompt");
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatchObject({ params: { sessionId: SESSION } });
  expect(JSON.stringify(prompts[0]!.params.prompt)).toContain(RESUME_WORDS);
  expect(app.ledger()[0]).toMatchObject({ conversationId: SESSION, report: { text: expect.stringContaining("Checkpoint verified in the saved session.") } });
  expect(app.ledger()[0]!.recovery).toBeUndefined();
  // Resumed and running again, then done: nothing left to resume.
  expect(bot.subagentView(TASK).subagent.resumeRun ?? null).toBeNull();
});
