import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ModelDiscovery } from "../../src/contract/model-discovery";
import { PipelineService, type PipelineOwner } from "../../src/core/pipeline-runner/service";
import type { PipelineTool } from "../../src/core/pipeline-runner/tools";
import { WorkerCore, WorkerLedger, type RunHandle } from "../../src/core/worker-core";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const modelCatalog: ModelDiscovery = { status: "ready", message: "", source: "test",
  models: [{ id: "exact-model", name: "Exact model", isDefault: false, efforts: ["high"] }] };
const step = (id: string, needs: string[] = []) => ({ id, model: "codex:exact-model", task: id, needs });

type Result = { pipeline_id: string; state: string; approval_requested: boolean; steps: { id: string; state: string }[] };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.useRealTimers(); });

function fixture() {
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
  const owner: PipelineOwner = {
    folder: () => workspace,
    models: async () => modelCatalog,
    approve: (text, choose) => { const card = { text, choose, close: vi.fn() }; cards.push(card); return card; },
    canResume: () => true,
    worker: (step, id, _cwd, projected) => new WorkerCore({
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
      }],
      sink: { item: () => {} }, port: { ack: "none", deliver: () => "taken" }, log: () => {},
      newId: () => id, ownerSessionId: () => id, closeReason: () => "restart", projected,
    }),
  };
  const start = () => {
    service = new PipelineService(data, id => id === "owner" || id === "other" ? owner : undefined);
    service.activate();
    return service;
  };
  start();
  cleanups.push(async () => { await service.close(); rmSync(root, { recursive: true, force: true }); });
  const tool = (name: PipelineTool, args: Record<string, unknown>, id = "owner", current = () => true) =>
    service.tool(id, name, args, current) as Promise<Result>;
  return {
    root, data, workspace, cards, started, stops, owner, tool,
    prepare: (...steps: ReturnType<typeof step>[]) => tool("app_pipeline_preflight", { spec: { version: 1, steps } }),
    waitStart(id: string) { const waiting = deferred<void>(); ways.set(id, waiting); return waiting.promise; },
    async restart() { await service.close(); return start(); },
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
  fx.started[0]!.handle.emit({ type: "end", end: { how: "normal", finalText: "Complete", error: null, detail: null } });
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
  const catalog = deferred<ModelDiscovery>();
  fx.owner.models = () => catalog.promise;
  fx.cards[0]!.choose(true);
  renameSync(fx.workspace, join(fx.root, "old"));
  mkdirSync(fx.workspace);
  catalog.resolve(modelCatalog);
  await catalog.promise;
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

it("rejects a stale preflight callback and unsupported workspace writes without publishing approval", async () => {
  const fx = fixture();
  const { promise, resolve } = deferred<ModelDiscovery>();
  fx.owner.models = () => promise;
  let current = true;
  const result = fx.tool("app_pipeline_preflight", { spec: { version: 1, steps: [step("a")] } }, "owner", () => current);
  current = false;
  resolve(modelCatalog);
  await expect(result).rejects.toThrow("coordinator changed");
  await expect(fx.tool("app_pipeline_preflight", { spec: { version: 1, steps: [{ ...step("a"), model: "agy:exact-model", access: "write" }] } }))
    .rejects.toThrow("cannot write");
  expect(fx.cards).toEqual([]);
  expect(() => readFileSync(join(fx.data, "pipelines.json"))).toThrow();
});
