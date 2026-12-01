import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as pipelineAccess from "../../src/core/agent/pipeline-access";
import type { ModelDiscovery } from "../../src/contract/model-discovery";
import { editorMessageAllowed } from "../../src/editor-host-wire";
import { PipelineRunner } from "../../src/core/pipeline-runner/runner";
import { PipelineService, type PipelineOwner } from "../../src/core/pipeline-runner/service";
import type { PipelineTool } from "../../src/core/pipeline-runner/tools";
import { WorkerCore, WorkerLedger, type RunHandle, type WorkerAdapter } from "../../src/core/worker-core";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const modelCatalog: ModelDiscovery = { status: "ready", message: "", source: "test",
  models: [{ id: "exact-model", name: "Exact model", isDefault: false, efforts: ["high"] }] };
const step = (id: string, needs: string[] = []) => ({ id, model: "codex:exact-model", task: id, needs });

type Result = { pipeline_id: string; state: string; approval_requested: boolean; steps: { id: string; state: string }[]; report: string | null };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.useRealTimers(); });

function fixture(adapterOverrides: Partial<Pick<WorkerAdapter, "cleanup" | "close">> = {}) {
  const root = mkdtempSync(join(tmpdir(), "pipeline-"));
  const data = join(root, "data");
  const workspace = join(root, "work");
  mkdirSync(data);
  mkdirSync(workspace);
  let service: PipelineService;
  const cards: { text: string; choose: (allow: boolean) => void; close: ReturnType<typeof vi.fn> }[] = [];
  const started: { name: string; run: number; words: string; handle: RunHandle }[] = [];
  const ways = new Map<string, ReturnType<typeof deferred<void>>>();
  const stops: string[] = [];
  const reports = new Map<string, string>();
  const log = vi.fn();
  const owner: PipelineOwner = {
    folder: () => workspace,
    models: async () => modelCatalog,
    approve: (text, choose) => { const card = { text, choose, close: vi.fn() }; cards.push(card); return card; },
    canResume: () => true,
    report: (id, text) => { reports.set(id, text); },
    worker: (step, id, _cwd, projected, observed) => new WorkerCore({
      store: new WorkerLedger(join(data, id, "worker-ledger.json"), {}, true),
      adapters: [{
        kind: "codex-thread", engine: step.engine, steersRunning: false,
        start: (record, words, handle) => {
          started.push({ name: step.id, run: record.run, words, handle });
          handle.emit({ type: "session", conversationId: id });
          ways.get(step.id)?.resolve();
        },
        stop: () => { stops.push(step.id); return { cleaned: true }; },
        answer: () => {}, recover: () => ({ state: "clean" }), close: async () => {},
        ...adapterOverrides,
      }],
      sink: { item: item => { if (item.kind === "toolResult") observed({ failed: item.failed }); } }, port: { ack: "none", deliver: () => "taken" }, log: () => {},
      newId: () => id, ownerSessionId: () => id, closeReason: () => "restart", confirmClose: true, projected,
    }),
  };
  const start = () => {
    service = new PipelineService(data, id => id === "owner" || id === "other" ? owner : undefined, log);
    service.activate();
    return service;
  };
  const initial = start();
  cleanups.push(async () => { await service.close(); rmSync(root, { recursive: true, force: true }); });
  const tool = (name: PipelineTool, args: Record<string, unknown>, id = "owner", current = () => true) =>
    service.tool(id, name, args, current) as Promise<Result>;
  return {
    root, data, workspace, cards, started, stops, reports, log, owner, tool, service: initial,
    prepare: (...steps: (ReturnType<typeof step> & { access?: "read" | "write" })[]) => tool("app_pipeline_preflight", { spec: { version: 1, steps } }),
    waitStart(id: string) { const waiting = deferred<void>(); ways.set(id, waiting); return waiting.promise; },
    async restart(beforeRestore?: () => void) { await service.close(); beforeRestore?.(); return start(); },
    cancelOwner: () => service.cancelOwner("owner"),
  };
}

it("binds approval to one durable preflight and rejects cross-owner, malformed and duplicate launches", async () => {
  const fx = fixture();
  const { pipeline_id } = await fx.prepare(step("a"), step("b"));
  const args = { pipeline_id };
  await expect(fx.tool("app_pipeline_run", args, "other")).rejects.toThrow("Unknown");
  await expect(fx.tool("app_pipeline_run", { ...args, allow: true })).rejects.toThrow("pipeline_id");
  expect((await fx.tool("app_pipeline_run", args)).state).toBe("ready");
  await fx.tool("app_pipeline_run", args);
  expect(fx.cards).toHaveLength(1);
  expect(fx.cards[0]!.text).toContain("codex:exact-model");
  expect(fx.cards[0]!.text).toContain("Read only");
  expect(fx.started).toEqual([]);
  const both = Promise.all([fx.waitStart("a"), fx.waitStart("b")]);
  fx.cards[0]!.choose(true);
  fx.cards[0]!.choose(true);
  await both;
  expect(fx.started.map(row => row.name)).toEqual(["a", "b"]);
  expect((await fx.tool("app_pipeline_cancel", args)).state).toBe("cancelled");
  expect(fx.stops).toEqual(["a", "b"]);
  await fx.tool("app_pipeline_cancel", args);
  expect(fx.stops).toEqual(["a", "b"]);
});

it("retains a completed node and resumes the saved worker run after a restart", async () => {
  const fx = fixture();
  const { pipeline_id } = await fx.prepare(step("first"), step("second", ["first"]));
  const args = { pipeline_id };
  await fx.tool("app_pipeline_run", args);
  const first = fx.waitStart("first");
  fx.cards[0]!.choose(true);
  await first;
  const second = fx.waitStart("second");
  fx.started[0]!.handle.emit({ type: "textWhole", text: "Complete", phase: null });
  fx.started[0]!.handle.emit({ type: "end", end: { how: "normal", finalText: "Complete", error: null, detail: "success" } });
  await second;
  const resumed = fx.waitStart("second");
  await fx.restart();
  await resumed;
  expect(fx.started.map(row => [row.name, row.run])).toEqual([["first", 1], ["second", 1], ["second", 1]]);
  expect(fx.started.at(-1)!.words).toContain("saved conversation");
  expect((await fx.tool("app_pipeline_status", args)).steps.map(row => row.state)).toEqual(["done", "running"]);
  await fx.tool("app_pipeline_cancel", args);
});

it("refuses launch after the approved directory is replaced while discovery is running", async () => {
  const fx = fixture();
  const { pipeline_id } = await fx.prepare(step("a"));
  await fx.tool("app_pipeline_run", { pipeline_id });
  const terminal = deferred<string>();
  fx.owner.report = (_id, report) => terminal.resolve(report);
  const catalog = deferred<ModelDiscovery>();
  fx.owner.models = () => catalog.promise;
  fx.cards[0]!.choose(true);
  renameSync(fx.workspace, join(fx.root, "old"));
  mkdirSync(fx.workspace);
  catalog.resolve(modelCatalog);
  expect(await terminal.promise).toContain("approved model or scope is unavailable");
  expect((await fx.tool("app_pipeline_status", { pipeline_id })).state).toBe("failed");
  expect(fx.started).toEqual([]);
});

it("refuses an expired card and records denial after a card is restored", async () => {
  vi.useFakeTimers();
  const fx = fixture();
  const expiring = await fx.prepare(step("a"));
  await fx.tool("app_pipeline_run", { pipeline_id: expiring.pipeline_id });
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  fx.cards[0]!.choose(true);
  expect((await fx.tool("app_pipeline_status", { pipeline_id: expiring.pipeline_id })).state).toBe("expired");
  const pending = await fx.prepare(step("b"));
  await fx.tool("app_pipeline_run", { pipeline_id: pending.pipeline_id });
  await fx.restart();
  expect(fx.cards).toHaveLength(3);
  fx.cards[1]!.choose(true); // Old core's copy.
  fx.cards[2]!.choose(false);
  expect((await fx.tool("app_pipeline_status", { pipeline_id: pending.pipeline_id })).state).toBe("denied");
  expect(fx.started).toEqual([]);
});

it("rejects a stale preflight callback without publishing approval", async () => {
  const fx = fixture();
  const { promise, resolve } = deferred<ModelDiscovery>();
  fx.owner.models = () => promise;
  let current = true;
  const result = fx.tool("app_pipeline_preflight", { spec: { version: 1, steps: [step("a")] } }, "owner", () => current);
  current = false;
  resolve(modelCatalog);
  await expect(result).rejects.toThrow("coordinator changed");
  expect(fx.cards).toEqual([]);
  expect(() => readFileSync(join(fx.data, "pipelines.json"))).toThrow();
});

it("refuses preflight if the engine lacks workspace write capability", async () => {
  const fx = fixture();
  const capabilities = vi.spyOn(pipelineAccess, "pipelineCapabilities").mockReturnValue({ workspaceWrite: false });
  try {
    await expect(fx.prepare({ ...step("write"), access: "write" })).rejects.toThrow("cannot write");
  } finally { capabilities.mockRestore(); }
  expect(fx.cards).toEqual([]);
  expect(() => readFileSync(join(fx.data, "pipelines.json"))).toThrow();
});

it("discloses access modes and the Codex read-only MCP exception in preflight and on the approval card before any step starts", async () => {
  const fx = fixture();
  const preflight = await fx.prepare(
    { ...step("codex-write"), access: "write" },
    { ...step("claude-write"), model: "claude:exact-model", access: "write" },
    { ...step("agy-write"), model: "agy:exact-model", access: "write" },
    { ...step("claude-read"), model: "claude:exact-model" },
    step("codex-read"),
  );
  expect(preflight).toMatchObject({ state: "ready", plan: { steps: [
    { id: "codex-write", workspaceWrite: "sandboxed" },
    { id: "claude-write", workspaceWrite: "unsandboxed" },
    { id: "agy-write", workspaceWrite: "unsandboxed" },
    { id: "claude-read", access: "read" },
    { id: "codex-read", access: "read" },
  ] } });
  expect(preflight).not.toHaveProperty("plan.steps.3.workspaceWrite");
  await fx.tool("app_pipeline_run", { pipeline_id: preflight.pipeline_id });
  const card = fx.cards[0]!.text;
  expect(card).toContain("codex-write · codex:exact-model · Workspace write (sandboxed)");
  expect(card).toContain("claude-write · claude:exact-model · Workspace write (no sandbox, auto-approved)");
  expect(card).toContain("agy-write · agy:exact-model · Workspace write (no sandbox, auto-approved)");
  expect(card).toContain("claude-read · claude:exact-model · Read only");
  expect(card).toContain("codex-read · codex:exact-model · Read only (external MCPs may write)");
  expect(fx.started).toEqual([]);
});

const monitored = {
  ...step("implement", ["synthesize"]), access: "write",
  monitor: { maxMinutes: 1, stopOn: "task-terminal" },
};

const end = (handle: RunHandle, text: string, ok = true) => {
  handle.emit({ type: "textWhole", text, phase: null });
  handle.emit({ type: "end", end: { how: ok ? "normal" : "error", finalText: text, error: ok ? null : text, detail: ok ? "success" : "error" } });
};

it.each(["codex", "claude", "agy"])("passes the %s write step’s monitor summary to the report in a cross-engine workflow", async engine => {
  const fx = fixture();
  const reportReady = deferred<string>();
  fx.owner.report = (_id, text) => reportReady.resolve(text);
  const { pipeline_id } = await fx.tool("app_pipeline_preflight", { spec: { version: 1, report: "report", steps: [
    { ...step("research"), model: "agy:exact-model" }, step("inspect"),
    { ...step("synthesize", ["research", "inspect"]), model: "claude:exact-model" },
    { ...monitored, model: `${engine}:exact-model` },
    { ...step("report", ["implement"]), model: "agy:exact-model" },
  ] } });
  await fx.tool("app_pipeline_run", { pipeline_id });
  expect(fx.cards[0]!.text).toContain("monitor up to 1 minutes");
  const roots = Promise.all([fx.waitStart("research"), fx.waitStart("inspect")]);
  fx.cards[0]!.choose(true);
  await roots;
  const synthesis = fx.waitStart("synthesize");
  end(fx.started[0]!.handle, "Research");
  end(fx.started[1]!.handle, "Inspection");
  await synthesis;
  const implementation = fx.waitStart("implement");
  end(fx.started[2]!.handle, "Plan");
  await implementation;
  expect(fx.started.map(row => row.name)).toEqual(["research", "inspect", "synthesize", "implement"]);
  const report = fx.waitStart("report");
  const handle = fx.started[3]!.handle;
  handle.emit({ type: "toolUse", id: "check", tool: "bash", title: "check", detail: "", input: {} });
  handle.emit({ type: "toolResult", id: "check", output: "pass", failed: false });
  end(handle, "Code and checks complete");
  await report;
  expect(fx.started.at(-1)!.words).toContain("task ended; 1 tool results, 0 failed.");
  end(fx.started.at(-1)!.handle, "Final evidence");
  expect(await reportReady.promise).toContain("Final evidence");
  expect((await fx.tool("app_pipeline_status", { pipeline_id })).state).toBe("done");
});

it.each(["failed", "cancelled"] as const)("stops the monitor on a %s write step and publishes a terminal report", async outcome => {
  const fx = fixture();
  const ready = deferred<string>();
  fx.owner.report = (_id, text) => ready.resolve(text);
  const { pipeline_id } = await fx.tool("app_pipeline_preflight", { spec: { version: 1, report: "report", steps: [
    { ...monitored, needs: [] }, step("report", ["implement"]),
  ] } });
  const args = { pipeline_id };
  await fx.tool("app_pipeline_run", args);
  const writing = fx.waitStart("implement");
  fx.cards[0]!.choose(true);
  await writing;
  if (outcome === "failed") end(fx.started[0]!.handle, "Implementation error", false);
  else await fx.tool("app_pipeline_cancel", args);
  expect(await ready.promise).toContain("task ended");
  const result = await fx.tool("app_pipeline_status", args);
  expect(result.state).toBe(outcome);
  expect(result.report).toContain(`implement · ${outcome}`);
  expect(fx.started.map(row => row.name)).toEqual(["implement"]);
});

it("keeps the monitor's original deadline across restart and gates the report on successful writing after timeout", async () => {
  vi.useFakeTimers();
  const fx = fixture();
  const { pipeline_id } = await fx.tool("app_pipeline_preflight", { spec: { version: 1, report: "report", steps: [
    { ...monitored, needs: [] }, step("report", ["implement"]),
  ] } });
  await fx.tool("app_pipeline_run", { pipeline_id });
  const writing = fx.waitStart("implement");
  fx.cards[0]!.choose(true);
  await writing;
  await vi.advanceTimersByTimeAsync(35_000);
  const resumed = fx.waitStart("implement");
  await fx.restart();
  await resumed;
  await vi.advanceTimersByTimeAsync(25_000);
  const status = await fx.tool("app_pipeline_status", { pipeline_id });
  expect(status.steps[0]).toMatchObject({ state: "running", monitor: { reason: "timeout" } });
  expect(status.report).toBeNull();
  expect(fx.started.map(row => row.name)).toEqual(["implement", "implement"]);
  const report = fx.waitStart("report");
  end(fx.started.at(-1)!.handle, "Implementation completed");
  await report;
  expect(fx.started.at(-1)!.words).toContain("time limit reached");
});

it("rechecks workspace identity after preflight model discovery resolves", async () => {
  const fx = fixture();
  const catalog = deferred<ModelDiscovery>();
  fx.owner.models = vi.fn(() => catalog.promise);
  const result = fx.prepare(step("a"));
  expect(fx.owner.models).toHaveBeenCalledWith("codex");
  renameSync(fx.workspace, join(fx.root, "previous"));
  mkdirSync(fx.workspace);
  catalog.resolve(modelCatalog);
  await expect(result).rejects.toThrow("workspace identity changed");
  expect(() => readFileSync(join(fx.data, "pipelines.json"))).toThrow();
});

it("refuses to show an approval card for a replaced workspace", async () => {
  const fx = fixture();
  const { pipeline_id } = await fx.prepare(step("a"));
  renameSync(fx.workspace, join(fx.root, "previous"));
  mkdirSync(fx.workspace);
  await expect(fx.tool("app_pipeline_run", { pipeline_id })).rejects.toThrow("workspace identity changed");
  expect(fx.cards).toEqual([]);
});

it.each(["write capability", "approved model"] as const)("refuses dispatch when %s disappears after preflight", async revoked => {
  const fx = fixture();
  const capabilities = vi.spyOn(pipelineAccess, "pipelineCapabilities");
  try {
    const { pipeline_id } = await fx.prepare({ ...step("write"), access: "write" });
    const args = { pipeline_id };
    await fx.tool("app_pipeline_run", args);
    if (revoked === "write capability") capabilities.mockReturnValue({ workspaceWrite: false });
    else fx.owner.models = async () => ({ ...modelCatalog, models: [{ ...modelCatalog.models[0]!, id: "replacement" }] });
    const terminal = deferred<string>();
    fx.owner.report = (_id, text) => terminal.resolve(text);
    const unexpected = fx.waitStart("write").then(() => "Worker started");
    fx.cards[0]!.choose(true);
    expect(await Promise.race([terminal.promise, unexpected])).toContain("approved model or scope is unavailable");
    expect((await fx.tool("app_pipeline_status", args)).state).toBe("failed");
    expect(fx.started).toHaveLength(0);
  } finally { capabilities.mockRestore(); }
});

it("adopts a completed ledger record while the saved pipeline row still says running", async () => {
  const fx = fixture();
  const { pipeline_id } = await fx.prepare(step("a"));
  const args = { pipeline_id };
  await fx.tool("app_pipeline_run", args);
  const began = fx.waitStart("a");
  fx.cards[0]!.choose(true);
  await began;
  const file = join(fx.data, "pipelines.json");
  const staleSnapshot = readFileSync(file, "utf8");
  expect((await fx.tool("app_pipeline_status", args)).steps[0]?.state).toBe("running");
  const initial = deferred<string>();
  fx.owner.report = (_id, text) => initial.resolve(text);
  end(fx.started[0]!.handle, "Evidence already in the worker ledger");
  await initial.promise;

  const adopted = deferred<string>();
  fx.owner.report = (_id, text) => adopted.resolve(text);
  const unexpected = fx.waitStart("a").then(() => "Worker started again");
  await fx.restart(() => writeFileSync(file, staleSnapshot));
  expect(await Promise.race([adopted.promise, unexpected])).toContain("Evidence already in the worker ledger");
  expect((await fx.tool("app_pipeline_status", args)).steps[0]).toMatchObject({ state: "done" });
  expect(fx.started).toHaveLength(1);
});

it.each(["unconfirmed session", "crashed worker"] as const)("does not resume an interrupted %s", async reason => {
  const fx = fixture();
  const { pipeline_id } = await fx.prepare(step("a"));
  const args = { pipeline_id };
  await fx.tool("app_pipeline_run", args);
  const began = fx.waitStart("a");
  fx.cards[0]!.choose(true);
  await began;
  const workerId = fx.started[0]!.handle.workerId;
  const ledger = new WorkerLedger(join(fx.data, workerId, "worker-ledger.json"));
  fx.owner.canResume = () => reason !== "unconfirmed session";
  const models = vi.spyOn(fx.owner, "models");
  const terminal = deferred<string>();
  fx.owner.report = (_id, text) => terminal.resolve(text);
  const unexpected = fx.waitStart("a").then(() => "Worker started again");
  const restored = await fx.restart(() => {
    if (reason === "crashed worker") ledger.save(ledger.load().map(row => ({
      ...row, interruptedBy: "crash", recovery: "required", report: { ...row.report, text: "Interrupted run evidence" },
    })));
  });
  expect(await Promise.race([terminal.promise, unexpected])).toContain("Worker restart could not be confirmed");
  const file = join(fx.data, "pipelines.json");
  expect(JSON.parse(readFileSync(file, "utf8")).entries[0].run.steps[0]).toMatchObject({
    state: "failed", unconfirmed: "restart",
    ...(reason === "crashed worker" ? { result: "Interrupted run evidence" } : {}),
  });
  expect(await restored.workflowStatus("owner", pipeline_id, undefined, true)).toMatchObject({ pipeline: { canRetry: false } });
  await expect(restored.workflowAction("owner", pipeline_id, "retry")).rejects.toThrow("cannot be retried");
  const reopened = await fx.restart();
  expect(await reopened.workflowStatus("owner", pipeline_id, undefined, true)).toMatchObject({ pipeline: { canRetry: false } });
  await expect(reopened.workflowAction("owner", pipeline_id, "retry")).rejects.toThrow("cannot be retried");
  expect(fx.cards).toHaveLength(1);
  expect(models).not.toHaveBeenCalled();
  expect((await fx.tool("app_pipeline_status", args)).state).toBe("failed");
  expect(fx.started).toHaveLength(1);
});

it("streams the launcher's validated review and real run states, and accepts only the owner's approval", async () => {
  const { service, started, waitStart, cards, log } = fixture();
  const request = randomUUID();
  const idle = await service.workflowStatus("owner");
  expect(idle.kind).toBe("idle");
  const turn = deferred<void>();
  let turnId = "";
  service.startWorkflow("owner", request, "Review the project", undefined, id => { turnId = id; return turn.promise; });
  const planning = await service.workflowStatus("owner", request);
  expect(planning.kind).toBe("planning");
  await expect(service.workflowAction("owner", request, "approve")).rejects.toThrow("No such workflow review");
  const reviewEvent = service.workflowStatus("owner", request, planning.version);
  const { pipeline_id } = await service.tool("owner", "app_pipeline_preflight", {
    spec: { version: 1, steps: [step("left"), step("right")], },
  }, () => true, turnId) as Result;
  const review = await reviewEvent;
  expect(review).toMatchObject({ kind: "review", plan: { id: request, steps: [{ engine: "codex" }, { engine: "codex" }] } });
  turn.resolve();
  await turn.promise;
  expect(log).not.toHaveBeenCalled();
  const unavailable = await service.workflowStatus("other", request);
  expect(unavailable.kind).toBe("unavailable");
  await expect(service.workflowAction("other", request, "approve")).rejects.toThrow("No such workflow review");
  await expect(service.tool("owner", "app_pipeline_run", { pipeline_id }, () => true)).rejects.toThrow("Workflow review");
  expect(cards).toHaveLength(0);
  expect(started).toHaveLength(0);

  const workers = Promise.all([waitStart("left"), waitStart("right")]);
  expect(await service.workflowAction("owner", request, "approve")).toMatchObject({ kind: "run", run: { state: "running" } });
  await service.workflowAction("owner", request, "approve");
  await workers;
  expect(started.map(worker => worker.name)).toEqual(["left", "right"]);
  const running = await service.workflowStatus("owner", request);
  expect(running.kind).toBe("run");
  for (const status of [idle, planning, review, unavailable, running]) {
    expect(editorMessageAllowed("down", { botling: "workflowReply", id: request, status }), status.kind).toBe(true);
  }
  const statusEvent = service.workflowStatus("owner", request, running.version);
  const cancel = service.workflowAction("owner", request, "cancel");
  expect(await statusEvent).toMatchObject({ kind: "run", run: { state: "cancelling" } });
  expect(await cancel).toMatchObject({ kind: "run", run: { state: "cancelled", report: expect.any(String) } });
});

it.each([
  ["done", "notValidated"], ["stopped", "planningStopped"], ["failed", "headFailed"],
] as const)("reports and logs a %s planning turn without a validated plan", async (status, reason) => {
  const { service, log } = fixture();
  const request = randomUUID();
  const turn = deferred<string>();
  service.startWorkflow("owner", request, "Review", undefined, () => turn.promise);
  const planning = await service.workflowStatus("owner", request);
  const result = service.workflowStatus("owner", request, planning.version);
  turn.resolve(status);
  const unavailable = await result;
  expect(unavailable).toMatchObject({ kind: "unavailable", reason });
  expect(editorMessageAllowed("down", { botling: "workflowReply", id: request, status: unavailable })).toBe(true);
  expect(await service.workflowStatus("other", request)).toEqual({ kind: "unavailable", version: "" });
  expect(log).toHaveBeenCalledExactlyOnceWith(`workflow.plan ${request}: ${reason}`);
});

it("does not log a planning turn that finishes after its draft timed out", async () => {
  vi.useFakeTimers();
  const { service, log } = fixture();
  const request = randomUUID();
  const turn = deferred<string>();
  service.startWorkflow("owner", request, "Review", undefined, () => turn.promise);
  expect((await service.workflowStatus("owner", request)).kind).toBe("planning");
  await vi.advanceTimersToNextTimerAsync();
  expect(await service.workflowStatus("owner", request)).toEqual({ kind: "unavailable", version: "" });
  expect(log).toHaveBeenCalledExactlyOnceWith(`workflow.plan ${request}: planningTimedOut`);

  turn.resolve("failed");
  await turn.promise;
  expect(log).toHaveBeenCalledTimes(1);
});

it("rejects a launcher approval after the reviewed workspace changes", async () => {
  const { service, workspace, started } = fixture();
  const request = randomUUID();
  let turnId = "";
  service.startWorkflow("owner", request, "Review the project", undefined, id => { turnId = id; return deferred<void>().promise; });
  await service.tool("owner", "app_pipeline_preflight", { spec: { version: 1, steps: [step("review")] } }, () => true, turnId);
  renameSync(workspace, workspace + "-old");
  mkdirSync(workspace);
  expect(await service.workflowAction("owner", request, "approve")).toMatchObject({ kind: "unavailable" });
  expect(started).toHaveLength(0);
});

it("treats inline proposals and stale cards as references, and wakes progress on native approval and cancel", async () => {
  const fx = fixture();
  const { pipeline_id: id } = await fx.prepare(step("left"), step("right"));
  const { service } = fx;
  const proposed = await service.workflowStatus("owner", id, undefined, true);
  expect(proposed).toMatchObject({ kind: "pipeline", pipeline: { state: "ready", approvalRequested: false } });
  expect(await service.workflowStatus("other", id, undefined, true)).toMatchObject({ kind: "unavailable" });
  await expect(service.workflowAction("other", id, "request")).rejects.toThrow("No such inline workflow");
  await expect(service.workflowAction("owner", id, "approve")).rejects.toThrow("No such workflow review");
  const approvalEvent = service.workflowStatus("owner", id, proposed.version, true);
  await service.workflowAction("owner", id, "request");
  const pending = await approvalEvent;
  expect(pending).toMatchObject({ kind: "pipeline", pipeline: { state: "ready", approvalRequested: true } });
  expect(fx.cards).toHaveLength(1);
  expect(fx.started).toHaveLength(0);
  const started = Promise.all([fx.waitStart("left"), fx.waitStart("right")]);
  const runEvent = service.workflowStatus("owner", id, pending.version, true);
  fx.cards[0]!.choose(true);
  expect(await runEvent).toMatchObject({ kind: "pipeline", pipeline: { state: "running" } });
  await started;
  expect(await service.workflowAction("owner", id, "cancel-inline")).toMatchObject({ kind: "pipeline", pipeline: {
    state: "cancelled", run: { report: expect.stringContaining("cancelled") },
  } });
  const reopened = await fx.restart();
  expect(await reopened.workflowStatus("owner", id, undefined, true)).toMatchObject({ pipeline: { state: "cancelled" } });
  await reopened.workflowAction("owner", id, "request");
  expect(fx.started).toHaveLength(2);
  expect(fx.cards).toHaveLength(1);
});

it("persists one separately approved retry and reuses successful dependency results after reopening", async () => {
  const fx = fixture();
  const { pipeline_id: id } = await fx.prepare(step("read-input"), { ...step("write-output", ["read-input"]), access: "write" },
    step("collect", ["write-output"]));
  await fx.service.workflowAction("owner", id, "request");
  const first = fx.waitStart("read-input");
  const second = fx.waitStart("write-output");
  fx.cards[0]!.choose(true);
  await first;
  end(fx.started[0]!.handle, "Preserved input");
  await second;
  const failed = deferred<string>();
  fx.owner.report = (_id, text) => failed.resolve(text);
  end(fx.started[1]!.handle, "Write failed", false);
  expect(await failed.promise).toContain("collect · skipped");

  await expect(fx.service.workflowAction("other", id, "retry")).rejects.toThrow("No such inline workflow");
  const [retry, duplicate] = await Promise.all([
    fx.service.workflowAction("owner", id, "retry"), fx.service.workflowAction("owner", id, "retry"),
  ]);
  expect(duplicate).toEqual(retry);
  expect(retry).toMatchObject({ pipeline: { state: "ready", approvalRequested: true, retrySteps: ["write-output", "collect"] } });
  if (retry.kind !== "pipeline") throw new Error("Missing retry view");
  const attempt = retry.pipeline.attempt;
  expect(fx.cards).toHaveLength(2);
  expect(fx.cards[1]!.text).toContain("write-output · codex:exact-model · Workspace write (sandboxed)");
  expect(fx.cards[1]!.text).toContain("collect · codex:exact-model · Read only (external MCPs may write)");
  expect(fx.cards[1]!.text).toContain("Reused completed steps: read-input");
  expect(fx.cards[1]!.text).not.toContain("read-input · codex:");
  await expect(fx.tool("app_pipeline_run", { pipeline_id: attempt })).rejects.toThrow("native approval");
  expect(fx.started.map(row => row.name)).toEqual(["read-input", "write-output"]);

  const restored = await fx.restart();
  expect(fx.cards).toHaveLength(3);
  expect(await restored.workflowStatus("owner", id, undefined, true)).toMatchObject({ pipeline: { state: "ready", attempt } });
  fx.cards[1]!.choose(true); // The closed service's callback has no authority.
  expect(fx.started).toHaveLength(2);
  const again = fx.waitStart("write-output");
  fx.cards[2]!.choose(true);
  fx.cards[2]!.choose(true);
  await again;
  await restored.workflowAction("owner", id, "retry");
  await expect(restored.workflowAction("owner", attempt, "retry")).rejects.toThrow("cannot be retried");
  expect(fx.started.at(-1)?.words).toContain("Preserved input");
  expect(fx.started.map(row => row.name)).toEqual(["read-input", "write-output", "write-output"]);
  const collect = fx.waitStart("collect");
  end(fx.started[2]!.handle, "Output written");
  await collect;
  const done = deferred<string>();
  fx.owner.report = (_id, text) => done.resolve(text);
  end(fx.started[3]!.handle, "Checks passed");
  expect(await done.promise).toContain("Checks passed");

  const reopened = await fx.restart();
  const finished = await reopened.workflowStatus("owner", id, undefined, true);
  expect(finished).toMatchObject({ pipeline: { state: "done", attempt, canRetry: false } });
  await reopened.workflowAction("owner", id, "request");
  await reopened.workflowAction("owner", id, "retry");
  await expect(reopened.workflowAction("owner", attempt, "retry")).rejects.toThrow("cannot be retried");
  expect(fx.cards).toHaveLength(3);
  expect(fx.started).toHaveLength(4);
});

it("keeps the failed result after a declined retry and requires a fresh click with the current attempt", async () => {
  const fx = fixture();
  const { pipeline_id: id } = await fx.prepare(step("read"));
  await fx.service.workflowAction("owner", id, "request");
  const started = fx.waitStart("read");
  fx.cards[0]!.choose(true);
  await started;
  const failed = deferred<string>();
  fx.owner.report = (_id, text) => failed.resolve(text);
  end(fx.started[0]!.handle, "Read failed", false);
  await failed.promise;

  const proposed = await fx.service.workflowAction("owner", id, "retry");
  if (proposed.kind !== "pipeline") throw new Error("Missing retry view");
  const deniedId = proposed.pipeline.attempt;
  fx.cards[1]!.choose(false);
  const restored = await fx.restart();
  const failedView = await restored.workflowStatus("owner", id, undefined, true);
  expect(failedView).toMatchObject({ pipeline: {
    attempt: deniedId, state: "failed", canRetry: true, run: { report: expect.stringContaining("Read failed") },
  } });
  await restored.workflowAction("owner", id, "retry");
  expect(fx.cards).toHaveLength(2);
  const newRetry = await restored.workflowAction("owner", deniedId, "retry");
  expect(newRetry).toMatchObject({ pipeline: { state: "ready", retrySteps: ["read"] } });
  expect(fx.cards).toHaveLength(3);
  expect(fx.started).toHaveLength(1);
  const afterReopen = await fx.restart();
  expect(await afterReopen.workflowStatus("owner", id, undefined, true)).toMatchObject({ pipeline: { state: "ready" } });
});

it("refuses retry when worker shutdown could not be confirmed", async () => {
  const fx = fixture();
  const { pipeline_id: id } = await fx.prepare({ ...step("write"), access: "write" });
  await fx.service.workflowAction("owner", id, "request");
  const start = fx.waitStart("write");
  const make = fx.owner.worker;
  fx.owner.worker = (...args) => {
    const worker = make(...args);
    vi.spyOn(worker, "cancelManaged").mockResolvedValue(false);
    return worker;
  };
  fx.cards[0]!.choose(true);
  await start;
  const terminal = await fx.service.workflowAction("owner", id, "cancel-inline");
  expect(terminal).toMatchObject({ pipeline: { state: "failed", canRetry: false } });
  await expect(fx.service.workflowAction("owner", id, "retry")).rejects.toThrow("cannot be retried");
  expect(fx.cards).toHaveLength(1);
  expect(fx.started).toHaveLength(1);
});

it("refuses all inline actions and status for a composer Workflow review's pipeline ID", async () => {
  const { service, cards } = fixture();
  const request = randomUUID();
  const turn = deferred<void>();
  let turnId = "";
  service.startWorkflow("owner", request, "Review", undefined, id => { turnId = id; return turn.promise; });
  const { pipeline_id: id } = await service.tool("owner", "app_pipeline_preflight", {
    spec: { version: 1, steps: [step("a")] },
  }, () => true, turnId) as Result;
  turn.resolve();
  expect(await service.workflowStatus("owner", request)).toMatchObject({ kind: "review" });
  expect(await service.workflowStatus("owner", id, undefined, true)).toMatchObject({ kind: "unavailable" });
  for (const action of ["request", "retry", "cancel-inline"] as const) {
    await expect(service.workflowAction("owner", id, action)).rejects.toMatchObject({ code: "not_found" });
  }
  expect(cards).toHaveLength(0);
});

it("refuses retry for a cancelled pipeline containing a failed step", async () => {
  const fx = fixture();
  const { pipeline_id: id } = await fx.prepare(step("a"), step("b"));
  await fx.service.workflowAction("owner", id, "request");
  const started = Promise.all([fx.waitStart("a"), fx.waitStart("b")]);
  fx.cards[0]!.choose(true);
  await started;
  end(fx.started.find(row => row.name === "a")!.handle, "Failed before cancellation", false);
  expect(await fx.service.workflowAction("owner", id, "cancel-inline")).toMatchObject({
    pipeline: { state: "cancelled", canRetry: false, run: { steps: [
      { id: "a", state: "failed" }, { id: "b", state: "cancelled" },
    ] } },
  });
  await expect(fx.service.workflowAction("owner", id, "retry")).rejects.toThrow("cannot be retried");
  expect(fx.cards).toHaveLength(1);
});

it.each([
  ["cleanup", { cleanup: async () => ({ cleaned: false }) }],
  ["close", { close: async () => { throw new Error("Adapter close failed"); } }],
] as const)("preserves worker evidence and refuses retry when %s fails", async (_stage, adapter) => {
  const fx = fixture(adapter);
  const { pipeline_id: id } = await fx.prepare(step("a"));
  await fx.service.workflowAction("owner", id, "request");
  const started = fx.waitStart("a");
  const terminal = deferred<string>();
  fx.owner.report = (_id, text) => terminal.resolve(text);
  fx.cards[0]!.choose(true);
  await started;
  end(fx.started[0]!.handle, "Original worker evidence");
  const report = await terminal.promise;
  expect(report).toContain("Original worker evidence");
  expect(report).toContain("Worker shutdown could not be confirmed.");
  const file = join(fx.data, "pipelines.json");
  expect(JSON.parse(readFileSync(file, "utf8")).entries[0].run.steps[0]).toMatchObject({
    result: expect.stringContaining("Original worker evidence"), unconfirmed: "shutdown",
  });
  const restored = await fx.restart();
  expect(await restored.workflowStatus("owner", id, undefined, true)).toMatchObject({
    pipeline: { state: "failed", canRetry: false },
  });
  await expect(restored.workflowAction("owner", id, "retry")).rejects.toThrow("cannot be retried");
  expect(fx.cards).toHaveLength(1);
});

it("includes unconfirmed shutdown evidence alongside a completed designated report", async () => {
  let closed = 0;
  const fx = fixture({ close: async () => {
    if (++closed === 1) throw new Error("Adapter close failed");
  } });
  const { pipeline_id: id } = await fx.tool("app_pipeline_preflight", {
    spec: { version: 1, steps: [step("a"), step("report", ["a"])], report: "report" },
  });
  await fx.service.workflowAction("owner", id, "request");
  const started = fx.waitStart("a");
  const reporting = fx.waitStart("report");
  const terminal = deferred<string>();
  fx.owner.report = (_id, text) => terminal.resolve(text);
  fx.cards[0]!.choose(true);
  await started;
  end(fx.started[0]!.handle, "Original worker evidence");
  await reporting;
  end(fx.started[1]!.handle, "Designated report");
  const report = await terminal.promise;
  expect(report).toContain("Designated report");
  expect(report).toContain("Original worker evidence\nWorker shutdown could not be confirmed.");
});

it("keeps an unacknowledged composer result across core restarts and never falls back to an older dock", async () => {
  const fx = fixture();
  const run = async (service: PipelineService, result: "done" | "failed") => {
    const request = randomUUID();
    const turn = deferred<void>();
    let turnId = "";
    service.startWorkflow("owner", request, "Review the project", undefined, id => { turnId = id; return turn.promise; });
    await service.tool("owner", "app_pipeline_preflight", { spec: { version: 1, steps: [step("read")] } }, () => true, turnId);
    await expect(service.workflowAction("owner", request, "dismiss")).rejects.toMatchObject({ code: "conflict" });
    const worker = fx.waitStart("read");
    await service.workflowAction("owner", request, "approve");
    await worker;
    await expect(service.workflowAction("owner", request, "dismiss")).rejects.toMatchObject({ code: "conflict" });
    const delivered = deferred<string>();
    fx.owner.report = (id, _report) => delivered.resolve(id);
    fx.started.at(-1)!.handle.emit({ type: "end", end: result === "done"
      ? { how: "normal", finalText: "Success", error: null, detail: "success" }
      : { how: "error", finalText: "", error: "Failed", detail: "error" } });
    await delivered.promise;
    turn.resolve();
    return request;
  };
  const legacy = await run(fx.service, "done");
  const upgraded = await fx.restart(() => {
    const ledger = join(fx.data, "pipelines.json");
    const saved = JSON.parse(readFileSync(ledger, "utf8")) as { entries: { workflow: { persistedDock?: true } }[] };
    delete saved.entries[0]!.workflow.persistedDock;
    writeFileSync(ledger, JSON.stringify(saved));
  });
  expect(await upgraded.workflowStatus("owner")).toMatchObject({ kind: "idle" });
  expect(await upgraded.workflowStatus("owner", legacy)).toMatchObject({ kind: "run" });
  const older = await run(upgraded, "done");
  const firstRestart = await fx.restart();
  expect(await firstRestart.workflowStatus("owner")).toMatchObject({ kind: "run", run: { state: "done", plan: { id: older } } });
  // Start the next workflow without acknowledging the earlier terminal result.
  const request = await run(firstRestart, "failed");
  const secondRestart = await fx.restart();
  expect(await secondRestart.workflowStatus("owner")).toMatchObject({ kind: "run", run: { state: "failed", plan: { id: request } } });
  expect(await secondRestart.workflowStatus("other")).toMatchObject({ kind: "idle" });
  await expect(secondRestart.workflowAction("other", request, "dismiss")).rejects.toMatchObject({ code: "not_found" });
  expect(await secondRestart.workflowAction("owner", request, "dismiss")).toMatchObject({ kind: "idle" });
  expect(await secondRestart.workflowAction("owner", request, "dismiss")).toMatchObject({ kind: "idle" });
  const thirdRestart = await fx.restart();
  expect(await thirdRestart.workflowStatus("owner")).toMatchObject({ kind: "idle" });
  expect(await thirdRestart.workflowStatus("owner", request)).toMatchObject({ kind: "idle" });
  // A stale review pointer left by quitting during approval can still recognize the run.
  expect(await thirdRestart.workflowStatus("owner", request, undefined, undefined, true)).toMatchObject({ kind: "run" });
  expect(await thirdRestart.workflowStatus("owner", older)).toMatchObject({ kind: "run" });
  await fx.cancelOwner();
  const afterRemoval = await fx.restart();
  expect(await afterRemoval.workflowStatus("owner", request)).toMatchObject({ kind: "unavailable" });
  expect(await afterRemoval.workflowStatus("owner", older)).toMatchObject({ kind: "unavailable" });
});

it("restores an expired composer review as read-only and never revisits an interrupted planning turn", async () => {
  vi.useFakeTimers();
  const fx = fixture();
  const request = randomUUID();
  const interrupted = randomUUID();
  const start = vi.fn(async () => new Promise<void>(() => {}));
  let turnId = "";
  fx.service.startWorkflow("owner", request, "Review the project", undefined, id => { turnId = id; return start(); });
  await fx.service.tool("owner", "app_pipeline_preflight", { spec: { version: 1, steps: [step("read")] } }, () => true, turnId);
  fx.service.startWorkflow("owner", interrupted, "Pending goal", undefined, start);
  const restarted = await fx.restart();
  expect(await restarted.workflowStatus("owner", request, undefined, undefined, true)).toMatchObject({ kind: "review", plan: { id: request } });
  expect(await restarted.workflowStatus("owner", interrupted)).toMatchObject({ kind: "unavailable" });
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(await restarted.workflowStatus("owner", request, undefined, undefined, true)).toMatchObject({ kind: "review", expired: true });
  expect(await restarted.workflowStatus("other", request, undefined, undefined, true)).toMatchObject({ kind: "unavailable" });
  expect(await restarted.workflowAction("owner", request, "approve")).toMatchObject({ kind: "unavailable" });
  expect(fx.started).toEqual([]);
  expect(fx.cards).toEqual([]);
  expect(start).toHaveBeenCalledTimes(2);
});


it("cleans up only the removed owner's panel state even when runner cancellation rejects", async () => {
  const fx = fixture();
  const begin = (owner: string) => {
    const request = randomUUID();
    let turn = "";
    fx.service.startWorkflow(owner, request, "Review", undefined, id => { turn = id; return new Promise(() => {}); });
    return { request, turn };
  };
  const ownReady = begin("owner");
  const otherReady = begin("other");
  for (const [owner, { turn }] of [["owner", ownReady], ["other", otherReady]] as const) {
    await fx.service.tool(owner, "app_pipeline_preflight", { spec: { version: 1, steps: [step("read")] } }, () => true, turn);
  }
  const ownPending = begin("owner");
  const otherPending = begin("other");
  const cancel = vi.spyOn(PipelineRunner.prototype, "cancel").mockRejectedValueOnce(new Error("Cancellation failed"));
  try {
    await fx.cancelOwner();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fx.log).toHaveBeenCalledWith("Could not cancel every pipeline for the removed bot.");
    expect(await fx.service.workflowStatus("owner", ownPending.request)).toMatchObject({ kind: "unavailable" });
    expect(await fx.service.workflowStatus("other", otherPending.request)).toMatchObject({ kind: "planning" });
    const restarted = await fx.restart();
    expect(await restarted.workflowStatus("owner", ownReady.request)).toMatchObject({ kind: "unavailable" });
    expect(await restarted.workflowStatus("other", otherReady.request)).toMatchObject({ kind: "review" });
  } finally { cancel.mockRestore(); }
});

it("restores a cancelled composer dock after restart", async () => {
  const fx = fixture();
  const request = randomUUID();
  let turn = "";
  fx.service.startWorkflow("owner", request, "Review", undefined, id => {
    turn = id;
    return new Promise(() => {});
  });
  await fx.service.tool("owner", "app_pipeline_preflight", { spec: { version: 1, steps: [step("read")] } }, () => true, turn);
  const worker = fx.waitStart("read");
  await fx.service.workflowAction("owner", request, "approve");
  await worker;
  const stopped = deferred<void>();
  fx.owner.report = () => stopped.resolve();
  const cancel = fx.service.workflowAction("owner", request, "cancel");
  expect(await fx.service.workflowStatus("owner", request)).toMatchObject({ kind: "run", run: { state: "cancelling" } });
  expect(await cancel).toMatchObject({ kind: "run", run: { state: "cancelled" } });
  await stopped.promise;
  const restarted = await fx.restart();
  expect(await restarted.workflowStatus("owner")).toMatchObject({
    kind: "run", run: { state: "cancelled", plan: { id: request } },
  });
});

it("ignores a late runner update after the owner was removed", async () => {
  const fx = fixture();
  const request = randomUUID();
  let turn = "";
  fx.service.startWorkflow("owner", request, "Review", undefined, id => {
    turn = id;
    return new Promise(() => {});
  });
  const { pipeline_id } = await fx.service.tool("owner", "app_pipeline_preflight", {
    spec: { version: 1, steps: [step("read")] },
  }, () => true, turn) as Result;
  let lateRunner: PipelineRunner | undefined;
  const cancel = vi.spyOn(PipelineRunner.prototype, "cancel").mockImplementationOnce(function (this: PipelineRunner) {
    lateRunner = this;
    return Promise.reject(new Error("Runner was delayed"));
  });
  try {
    await fx.cancelOwner();
  } finally {
    cancel.mockRestore();
  }
  expect(lateRunner).toBeDefined();
  // Deliver a runner transition after ledger removal, as if that runner continued after the failure.
  await lateRunner!.cancel();
  expect(lateRunner!.snapshot().state).toBe("cancelled");
  expect(readFileSync(join(fx.data, "pipelines.json"), "utf8")).not.toContain(pipeline_id);
  const restarted = await fx.restart();
  expect(await restarted.workflowStatus("owner", request)).toMatchObject({ kind: "unavailable" });
});
