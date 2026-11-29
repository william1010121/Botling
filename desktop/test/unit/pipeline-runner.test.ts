import { describe, expect, it, vi } from "vitest";
import type { ModelDiscovery, ModelEngine } from "../../src/contract/model-discovery";
import { PipelineRunner, pipelineRun, type PipelineRun } from "../../src/core/pipeline-runner/runner";
import { preflightPipeline } from "../../src/core/pipeline-runner/spec";
import { WorkerCore, type RunHandle } from "../../src/core/worker-core";

const models = new Map<ModelEngine, string[]>([
  ["agy", ["gemini-4-neon-high"]], ["codex", ["gpt-6-sol", "gpt-6.2-sol"]], ["claude", ["sonnet"]],
]);
const discover = async (engine: ModelEngine): Promise<ModelDiscovery> => ({
  status: "ready", source: "test", message: "",
  models: models.get(engine)!.map(id => ({ id, name: "Shared name", isDefault: false, efforts: engine === "agy" ? null : ["high"] })),
});
const step = (id: string, model: string, needs: string[] = []) => ({ id, model, needs, task: id });

function signal<T>() {
  let resolve!: (value: T) => void;
  const ready = new Promise<T>(done => { resolve = done; });
  return { ready, resolve };
}

describe("pipeline preflight", () => {
  it("refuses cycles, unknown dependencies, duplicates and malformed steps before discovery", async () => {
    const query = vi.fn(discover);
    for (const steps of [
      [step("a", "neon", ["a"])],
      [step("a", "neon", ["missing"])],
      [step("a", "neon"), step("a", "sol")],
      [step("a", "neon"), step("b", "sol", ["a", "a"])],
      [step("..", "neon")],
    ]) await expect(preflightPipeline({ version: 1, steps }, query)).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });

  it("resolves exact IDs and aliases and refuses ambiguous, absent and unsupported choices", async () => {
    const plan = await preflightPipeline({ version: 1, steps: [
      step("constructor", "Neon"), step("__proto__", "codex:codex 6.2 sol", ["constructor"]),
      step("c", "claude:sonnet"),
    ] }, discover);
    expect(plan.steps.map(s => [s.engine, s.model])).toEqual([
      ["agy", "gemini-4-neon-high"], ["codex", "gpt-6.2-sol"], ["claude", "sonnet"],
    ]);
    await expect(preflightPipeline({ version: 1, steps: [step("a", "shared-name")] }, discover)).rejects.toThrow("ambiguous");
    await expect(preflightPipeline({ version: 1, steps: [step("a", "missing")] }, discover)).rejects.toThrow("unavailable");
    await expect(preflightPipeline({ version: 1, steps: [{ ...step("a", "neon"), effort: "high" }] }, discover)).rejects.toThrow("effort");
  });
});

describe("pipeline DAG", () => {
  it("dispatches both roots independently and waits for both before copying their reports into the join", async () => {
    const plan = await preflightPipeline({ version: 1, steps: [
      step("join", "claude sonnet", ["research", "code"]), step("research", "neon"), step("code", "sol"),
    ] }, discover);
    const waiting = new Map(plan.steps.map(s => [s.id, signal<{ words: string; handle: RunHandle }>()]));
    const launched: string[] = [];
    const done = signal<PipelineRun>();
    const runner = new PipelineRunner(pipelineRun(plan), {
      verify: async () => {},
      changed: run => { if (run.state === "done") done.resolve(run); },
      worker: (s, id, projected) => new WorkerCore({
        store: { load: () => [], save: () => {} },
        sink: { item: () => {} }, port: { ack: "none", deliver: () => "taken" },
        ownerSessionId: () => id, newId: () => id, log: () => {}, projected,
        adapters: [{
          kind: "claude-process", engine: s.engine, steersRunning: false,
          start: (_record, words, handle) => { launched.push(s.id); waiting.get(s.id)!.resolve({ words, handle }); },
          stop: () => ({ cleaned: true }), answer: () => {}, recover: () => ({ state: "clean" }), close: async () => {},
        }],
      }),
    });
    const finish = (handle: RunHandle, text: string) => {
      handle.emit({ type: "textWhole", text, phase: null });
      handle.emit({ type: "end", end: { how: "normal", finalText: text, error: null, detail: "success" } });
    };
    runner.start();
    const [research, code] = await Promise.all([waiting.get("research")!.ready, waiting.get("code")!.ready]);
    expect(launched).toEqual(["research", "code"]);
    finish(research.handle, "research evidence");
    expect(launched).toHaveLength(2);
    finish(code.handle, "code evidence");
    const join = await waiting.get("join")!.ready;
    expect(join.words).toContain('{"step":"research","result":"research evidence"}');
    expect(join.words).toContain('{"step":"code","result":"code evidence"}');
    finish(join.handle, "combined");
    expect((await done.ready).steps.map(s => s.state)).toEqual(["done", "done", "done"]);
  });
});
