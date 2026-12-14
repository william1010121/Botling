// A bot's worker defaults (its ⚙ worker model and effort, else its head's, under the app's worker route): what app_handoff
// runs with when the bot omits model and effort, the receipt that says whether the worker runs on them, the pick a
// row keeps when it does not, and the icon and tooltip the worker list draws for that pick.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HeadItem } from "../../src/core/agent/codex";
import { SubagentRowView } from "../../src/contract";
import { botWorkerPreset, workerDefaultFor, workerPick } from "../../src/contract/worker-default-model";
import { PickMark, pickTitle } from "../../src/renderer/worker-pick";
import {
  WorkerCore, type CoordinatorPort, type RunHandle, type WorkerAdapter, type WorkerCoreOptions, type WorkerLedgerRecord, type WorkerStore,
} from "../../src/core/worker-core";

describe("the bot's worker preset", () => {
  const settings = { model: "opus", subagentModel: null, subagentEffort: null, efforts: { claude: "high", codex: "max", agy: "medium" },
    codexModel: "gpt-6", codexWorkers: { model: null, effort: null }, agyModel: "gemini-4", agyWorkerModel: "gemini-4-flash", agyWorkerEffort: "low" };

  it("falls back to the head's model and effort, and gives an engine without max its xhigh", () => {
    expect(botWorkerPreset("claude", settings)).toEqual({ model: "opus", effort: "high" });
    expect(botWorkerPreset("codex", settings)).toEqual({ model: "gpt-6", effort: "xhigh" });
    expect(botWorkerPreset("agy", settings)).toEqual({ model: "gemini-4-flash", effort: "low" });
  });

  it("takes the ⚙ worker choice over the head's, and drops an effort the engine does not take", () => {
    expect(botWorkerPreset("claude", { ...settings, subagentModel: "sonnet", subagentEffort: "medium" })).toEqual({ model: "sonnet", effort: "medium" });
    expect(botWorkerPreset("codex", { ...settings, codexWorkers: { model: "gpt-6-mini", effort: "bogus" } })).toEqual({ model: "gpt-6-mini", effort: "xhigh" });
  });

  it("puts the app's worker route over the preset only for the engine it sends to", () => {
    const preset = { model: "opus", effort: "high" };
    expect(workerDefaultFor("claude", { engine: "claude", model: "sonnet" }, "claude", preset)).toEqual({ model: "sonnet", effort: "high" });
    expect(workerDefaultFor("claude", { engine: "claude", model: null, effort: "low" }, "claude", preset)).toEqual({ model: "opus", effort: "low" });
    expect(workerDefaultFor("claude", { engine: "codex", model: "gpt-6" }, "claude", preset)).toEqual(preset);
    expect(workerDefaultFor("claude", undefined, "claude", preset)).toEqual(preset);
  });

  it("finds no pick when the used values equal the default (case and spaces aside)", () => {
    expect(workerPick({ model: " Opus", effort: "high" }, { model: "opus", effort: "HIGH" })).toBeNull();
    expect(workerPick({ model: "sonnet", effort: "high" }, { model: "opus", effort: "high" }))
      .toEqual({ model: "sonnet", effort: "high", default: { model: "opus", effort: "high" } });
  });
});

class MemoryStore implements WorkerStore {
  records: WorkerLedgerRecord[] = [];
  load() { return structuredClone(this.records); }
  save(records: readonly WorkerLedgerRecord[]) { this.records = structuredClone([...records]); }
}

/** A Claude adapter whose prepare keeps the handoff's model and effort the way the real adapters do (engineData). */
class ChoiceAdapter implements WorkerAdapter {
  readonly kind = "claude-process" as const;
  readonly engine = "claude" as const;
  readonly steersRunning = true;
  prepare(request: Parameters<NonNullable<WorkerAdapter["prepare"]>>[0]) {
    const effort = typeof request.args.effort === "string" ? request.args.effort : null;
    return { engineData: { model: request.model, effort } };
  }
  start(_record: Readonly<WorkerLedgerRecord>, _words: string, _run: RunHandle) {}
  stop() { return { cleaned: true }; }
  answer() {}
  recover() { return { state: "clean" as const }; }
  async close() {}
}

const port: CoordinatorPort = { ack: "none", deliver: () => "taken" };
function setup(over: Partial<WorkerCoreOptions> = {}) {
  const store = new MemoryStore();
  let n = 0;
  const core = new WorkerCore({
    store, port, sink: { item: (_item: HeadItem) => undefined }, adapters: [new ChoiceAdapter()], ownerSessionId: () => "coord", log: () => undefined,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, now: () => 1000, processStartTime: () => "start",
    workerPreset: () => ({ model: "opus", effort: "high" }), ...over,
  });
  return { core, store };
}

describe("the handoff receipt and the row's pick", () => {
  it("omitting model and effort runs on the default: the receipt says so and the record keeps no pick", async () => {
    const { core, store } = setup();
    const route = core.route({ instructions: "do it" });
    const result = await core.handoff(route.kind, route.args);
    expect(result).toEqual({ accepted: true, task_id: expect.any(String), run: 1, model: "opus", effort: "high", usesDefault: true });
    expect(store.records[0]!.engineData.pick).toBeUndefined();
  });

  it("a model of its own: the receipt names the default it left, and the record keeps the pick for its row", async () => {
    const { core, store } = setup();
    const route = core.route({ instructions: "do it", model: "sonnet" });
    const result = await core.handoff(route.kind, route.args);
    expect(result).toMatchObject({ model: "sonnet", effort: "high", usesDefault: false, default: { model: "opus", effort: "high" } });
    const pick = store.records[0]!.engineData.pick;
    expect(pick).toEqual({ model: "sonnet", effort: "high", default: { model: "opus", effort: "high" } });
    // The row view accepts the stored pick as it is.
    expect(SubagentRowView.shape.pick.safeParse(pick).success).toBe(true);
  });

  it("the app's worker route is the default when it sends to that engine", async () => {
    const { core } = setup({ workerRoute: () => ({ engine: "claude", model: "haiku", effort: "low" }) });
    const route = core.route({ instructions: "do it" });
    expect(await core.handoff(route.kind, route.args)).toMatchObject({ model: "haiku", effort: "low", usesDefault: true });
    expect(core.workerDefault("claude")).toEqual({ model: "haiku", effort: "low" });
  });

  it("a plugin's worker is not the bot's choice: no receipt fields, no pick", async () => {
    const { core, store } = setup();
    const result = await core.handoff("claude-process", { instructions: "do it", model: "sonnet" }, { plugin: "p", hash: "a".repeat(64) });
    expect(result).toEqual({ accepted: true, task_id: expect.any(String), run: 1 });
    expect(store.records[0]!.engineData.pick).toBeUndefined();
  });

  it("a host without defaults returns the receipt it always did", async () => {
    const { core } = setup({ workerPreset: undefined });
    const route = core.route({ instructions: "do it", model: "sonnet" });
    expect(await core.handoff(route.kind, route.args)).toEqual({ accepted: true, task_id: expect.any(String), run: 1 });
    expect(core.choiceReceipt("claude", { model: "sonnet" })).toEqual({});
  });
});

describe("the worker row's pick icon", () => {
  const pick = { model: "sonnet", effort: "high", default: { model: "opus", effort: "high" } };
  it("names only what differs, the bot's choice then the default", () => {
    expect(pickTitle(pick, "zh-Hant")).toBe("bot 指定：sonnet（預設 opus）");
    expect(pickTitle(pick, "en")).toBe("Bot chose: sonnet (default opus)");
    expect(pickTitle({ model: "opus", effort: "max", default: { model: "opus", effort: null } }, "zh-Hant")).toBe("bot 指定：強度 max（預設 強度 引擎預設）");
  });
  it("draws the sliders icon with the tooltip, and nothing without a pick", () => {
    const out = renderToStaticMarkup(createElement(PickMark, { pick, lang: "zh-Hant", className: "rail-wk-pick" }));
    expect(out).toContain('class="rail-wk-pick"');
    expect(out).toContain('title="bot 指定：sonnet（預設 opus）"');
    expect(out).toContain("<svg");
    expect(renderToStaticMarkup(createElement(PickMark, { pick: undefined, className: "rail-wk-pick" }))).toBe("");
  });
});
