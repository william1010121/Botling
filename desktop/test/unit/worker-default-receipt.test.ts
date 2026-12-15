// A bot's worker defaults (its ⚙ worker model and effort, else its head's, under the app's worker route): what app_handoff
// runs with when the bot omits model and effort, the receipt that says whether the worker runs on them, the pick a
// row keeps when it does not, and the icon and tooltip the worker list draws for that pick.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CodexSession, type CodexOutput, type HeadItem } from "../../src/core/agent/codex";
import { ClaudeWorkerAdapter } from "../../src/core/agent/claude-workers";
import { claudeWorkerEffort } from "../../src/core/agent/claude-worker-launch";
import { Bot } from "../../src/core/bot";
import { ProcessLedger } from "../../src/core/process/ledger";
import { launchSettings, readSettings } from "../../src/core/settings";
import { mainProfile } from "../../src/core/store/workspace";
import { SubagentRowView } from "../../src/contract";
import { botWorkerPreset, leftDefaultNote, workerDefaultFor, workerPick } from "../../src/contract/worker-default-model";
import { appTools, HANDOFF_DEFAULTS, HANDOFF_RECEIPT } from "../../src/core/app-tools/registry";
import { PickMark, pickTitle } from "../../src/renderer/worker-pick";
import {
  WorkerCore, type CoordinatorPort, type RunHandle, type WorkerAdapter, type WorkerAdapterKind, type WorkerCoreOptions, type WorkerLedgerRecord, type WorkerStore,
} from "../../src/core/worker-core";
import { tempDir } from "../helpers";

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
  constructor(readonly kind: WorkerAdapterKind = "claude-process") {}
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

/** A Claude adapter that knows a short name for a model, as the Codex and agy adapters do ("luna" for its full id). */
class ResolvingAdapter extends ChoiceAdapter {
  resolveModel(args: { effort?: unknown }, raw: string) { return { model: raw.trim() === "luna" ? "claude-luna-1" : raw.trim(), effort: args.effort }; }
  override prepare(request: Parameters<NonNullable<WorkerAdapter["prepare"]>>[0]) {
    const { engineData } = super.prepare(request);
    return { engineData: { ...engineData, model: request.model ? this.resolveModel({}, request.model).model : null } };
  }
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

describe("the receipt names what the worker launches with", () => {
  it("a model of its own under a route with an effort: the adapter's own effort, not the route's (F1)", async () => {
    // The route's effort goes with the route's model only (route()); a worker on another model launches at the bot's preset effort.
    const workerRoute = () => ({ engine: "claude" as const, model: "haiku", effort: "low" });
    const { core } = setup({ workerRoute });
    const route = core.route({ instructions: "do it", model: "sonnet" });
    expect(await core.handoff(route.kind, route.args))
      .toMatchObject({ model: "sonnet", effort: "high", usesDefault: false, default: { model: "haiku", effort: "low" } });

    // The real Claude adapter: the receipt's effort is the --effort its launch takes.
    const options = { cwd: () => "/tmp", home: "/tmp/nohome", pluginDirs: () => [], subagentModel: () => null, subagentEffort: () => null, base: () => ({ model: "opus", effort: "high" }) };
    const adapter = new ClaudeWorkerAdapter(options as never, (() => { throw new Error("no spawn"); }) as never);
    const real = new WorkerCore({ store: new MemoryStore(), port, sink: { item: (_item: HeadItem) => undefined }, adapters: [adapter], ownerSessionId: () => "c",
      log: () => undefined, now: () => 1, processStartTime: () => "s", workerRoute, workerPreset: () => ({ model: "opus", effort: "high" }) });
    const routed = real.route({ instructions: "x", model: "sonnet" });
    const prepared = adapter.prepare({ instructions: "x", name: "x", type: null, model: "sonnet", engine: "claude", args: routed.args });
    const receipt = real.choiceReceipt("claude", prepared.engineData ?? {});
    const launched = claudeWorkerEffort(options as never, { engineData: prepared.engineData } as never, { effort: "high" } as never);
    expect(receipt.effort).toBe(launched);
    expect(launched).toBe("high");
  });

  it("the component editor is not the bot's choice: no receipt fields, no pick, nothing kept for receiptOf", async () => {
    const { core, store } = setup({ adapters: [new ChoiceAdapter(), new ChoiceAdapter("component-editor")] });
    const result = await core.handoff("component-editor", { instructions: "edit it", model: "sonnet" });
    expect(result).toEqual({ accepted: true, task_id: expect.any(String), run: 1 });
    expect(store.records[0]!.engineData.pick).toBeUndefined();
    expect(core.receiptOf(result.task_id)).toEqual({});
  });

  it("receiptOf gives back the receipt the handoff returned", async () => {
    const { core } = setup();
    const route = core.route({ instructions: "do it", model: "sonnet" });
    const result = await core.handoff(route.kind, route.args);
    expect(result.usesDefault).toBe(false);
    expect(core.receiptOf(result.task_id)).toEqual({ model: result.model, effort: result.effort, usesDefault: result.usesDefault, default: result.default, defaultNote: result.defaultNote });
  });

  it("a short name as the default and the full id in the handoff are the same model", async () => {
    const { core, store } = setup({ adapters: [new ResolvingAdapter()], workerPreset: () => ({ model: "luna", effort: "high" }) });
    expect(core.workerDefault("claude")).toEqual({ model: "claude-luna-1", effort: "high" });
    const full = core.route({ instructions: "do it", model: "claude-luna-1" });
    expect(await core.handoff(full.kind, full.args)).toMatchObject({ model: "claude-luna-1", effort: "high", usesDefault: true });
    const none = core.route({ instructions: "do it" });
    expect(await core.handoff(none.kind, none.args)).toMatchObject({ model: "claude-luna-1", usesDefault: true });
    expect(store.records.map(record => record.engineData.pick)).toEqual([undefined, undefined]);
  });
});

describe("a Codex coordinator's own workers (F3)", () => {
  it("its reply carries the receipt the core kept: usesDefault agrees with the ledger's pick", () => {
    let core!: WorkerCore;
    const s = new CodexSession({ cwd: "/tmp/bot", instructions: "c", workerInstructions: "w", resumeThread: null, model: "gpt-6-luna", workerModel: null, effort: "high",
      restoredWorkers: [], ownerSession: "owner", workerModels: () => [{ slug: "gpt-6-luna", displayName: "Luna", listed: true }, { slug: "gpt-6", displayName: null, listed: true }],
      workerCore: options => core = new WorkerCore({ ...options, workerPreset: () => ({ model: "luna", effort: "high" }) }) });
    s.start();
    s.receive(JSON.stringify({ id: 1, result: {} }));
    s.receive(JSON.stringify({ id: 2, result: { thread: { id: "coord" } } }));
    let id = 500;
    const handoff = (args: Record<string, unknown>) => {
      const call = ++id;
      const out: CodexOutput[] = s.receive(JSON.stringify({ method: "item/tool/call", id: call, params: { threadId: "coord", turnId: "t1", callId: `call-${call}`, tool: "app_handoff", arguments: { instructions: "Job", name: "Job", ...args } } }));
      const write = out.find(o => o.kind === "write" && (o.value as { id?: unknown }).id === call && (o.value as { result?: unknown }).result) as { value: { result: { contentItems: { text: string }[] } } } | undefined;
      const reply = JSON.parse(write!.value.result.contentItems[0]!.text) as Record<string, unknown>;
      return { reply, pick: core.get(reply.task_id as string)?.engineData.pick };
    };
    const plain = handoff({});
    expect(plain.reply).toMatchObject({ status: "accepted", model: "gpt-6-luna", effort: "high", usesDefault: true });
    expect(plain.pick).toBeUndefined();
    const named = handoff({ model: "Luna" });
    expect(named.reply).toMatchObject({ model: "gpt-6-luna", usesDefault: true });
    expect(named.pick).toBeUndefined();
    const low = handoff({ effort: "low" });
    expect(low.reply).toMatchObject({ model: "gpt-6-luna", effort: "low", usesDefault: false, default: { model: "gpt-6-luna", effort: "high" } });
    expect(low.pick).toEqual({ model: "gpt-6-luna", effort: "low", default: { model: "gpt-6-luna", effort: "high" } });
  });
});

describe("a bot's own wiring", () => {
  function openBot() {
    const dir = tempDir("worker-default"), profile = mainProfile(dir);
    mkdirSync(profile.storeDir, { recursive: true });
    const settings = join(dir, "settings.json");
    const bot = new Bot({ launch: () => launchSettings(readSettings(settings)), profile, deferStartup: true, ledger: new ProcessLedger(join(dir, "ledger.json")),
      prompts: () => ({ system: "", codexWorkerSystem: "", headsRule: "", wake: "", tidy: "", handoff: "", resume: "" }),
      headConfig() { throw Error("unexpected spawn"); },
      engineModels: async () => ({ status: "ready", source: "test runtime", message: "Catalog", models: [{ id: "opus", name: "Opus", isDefault: false, efforts: null }] }),
      emit() {}, log() {}, approvalTimeoutMs: 100, idleMs: 60000, interruptGraceMs: 10 });
    bot.configure({ subagentModel: "sonnet", subagentEffort: "medium" });
    return bot;
  }

  it("its worker core gives receipts on its ⚙ worker choice, and app_list_models says that default", async () => {
    const bot = openBot();
    const core = bot.workers.workerCore({ store: new MemoryStore(), port, sink: { item: (_item: HeadItem) => undefined }, adapters: [new ChoiceAdapter()],
      ownerSessionId: () => "coord", log: () => undefined }, {});
    try {
      const plain = core.route({ instructions: "do it" });
      expect(await core.handoff(plain.kind, plain.args)).toMatchObject({ model: "sonnet", effort: "medium", usesDefault: true });
      const picked = core.route({ instructions: "do it", model: "opus" });
      expect(await core.handoff(picked.kind, picked.args))
        .toMatchObject({ model: "opus", effort: "medium", usesDefault: false, default: { model: "sonnet", effort: "medium" } });
      expect(await bot.botTool("app_list_models", { engine: "claude" })).toMatchObject({ engine: "claude", workerDefault: { model: "sonnet", effort: "medium" } });
    } finally {
      await core.close();
      await bot.shutdown({ tidy: false });
    }
  });

  it("a row shows its ledger's pick, and a malformed one is left off (the row view stays valid)", async () => {
    const bot = openBot();
    try {
      const good = { model: "opus", effort: "medium", default: { model: "sonnet", effort: "medium" } };
      for (const id of ["w-good", "w-bad"]) bot.subagents.started({ id, description: id, type: null, prompt: "x", background: true });
      const view = (pick: unknown) => ({ engineData: { pick } }) as unknown as WorkerLedgerRecord;
      bot.workers.workerViews.set("w-good", view(good));
      bot.workers.workerViews.set("w-bad", view({ model: 5, effort: "medium", default: { model: "sonnet" } }));
      const rows = bot.subagentRowBook.subagentRows();
      expect(rows.find(row => row.id === "w-good")?.pick).toEqual(good);
      const bad = rows.find(row => row.id === "w-bad");
      expect(bad).toBeDefined();
      expect(bad!.pick).toBeUndefined();
      for (const row of rows) expect(SubagentRowView.safeParse(row).success).toBe(true);
    } finally {
      await bot.shutdown({ tidy: false });
    }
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

/** An adapter on any engine whose prepare keeps the handoff's model and effort (engineData), as ChoiceAdapter does for Claude. */
class EngineAdapter implements WorkerAdapter {
  constructor(readonly engine: "claude" | "codex" | "agy", readonly kind: WorkerAdapterKind) {}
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

const KINDS = { claude: "claude-process", codex: "codex-thread", agy: "agy-acp" } as const;
const PRESETS = { claude: { model: "opus", effort: "high" }, codex: { model: "gpt-6.2-sol", effort: "high" }, agy: { model: "gemini-pro-orchestrator-neon", effort: "medium" } };
type Engine = keyof typeof KINDS;
/** A head on `coordinator` with workers on every engine, each engine's preset, and the app's worker route for that head. */
function headOn(coordinator: Engine, workerRoute?: () => { engine: Engine; model: string | null; effort?: string | null } | undefined) {
  const others = (Object.keys(KINDS) as Engine[]).filter(engine => engine !== coordinator);
  return setup({
    adapters: [coordinator, ...others].map(engine => new EngineAdapter(engine, KINDS[engine])),
    workerPreset: engine => PRESETS[engine], ...(workerRoute ? { workerRoute } : {}),
  });
}

describe("the user's default worker wins unless the user asked (2026-12-15)", () => {
  it("every app_handoff form states the same defaults rule and receipt, and none keeps the 'task clearly needs' escape", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      const tools = appTools(engine);
      const handoff = tools.find(tool => tool.name === "app_handoff")!.description;
      expect(handoff.split(HANDOFF_DEFAULTS)).toHaveLength(2);
      expect(handoff.split(HANDOFF_RECEIPT)).toHaveLength(2);
      expect(handoff).toContain("Omit engine, model and effort to use the user's worker defaults for this bot; set any of them only when the user asked for it in this chat or in instructions the user saved.");
      for (const gone of ["clearly needs", "engine selects", "engine overrides", "configured worker provider"]) expect(handoff).not.toContain(gone);
      const models = tools.find(tool => tool.name === "app_list_models")!.description;
      expect(models).not.toContain("clearly needs");
      expect(models).toContain("name a model only when the user asked for one in this chat or in instructions the user saved");
    }
  });

  it("an agy head under a route to Codex that names agy: the receipt says it left the default worker and names both defaults", async () => {
    // The Math bot, 2026-12-15: route agy → codex gpt-6.3-astra medium; the head passed engine "agy" and was told usesDefault: true.
    const { core, store } = headOn("agy", () => ({ engine: "codex", model: "gpt-6.3-astra", effort: "medium" }));
    const route = core.route({ instructions: "do it", engine: "agy" });
    expect(route.args.engine).toBe("agy");
    const result = await core.handoff(route.kind, route.args);
    expect(result).toMatchObject({
      engine: "agy", model: "gemini-pro-orchestrator-neon", effort: "medium", usesDefault: false,
      default: { engine: "codex", model: "gpt-6.3-astra", effort: "medium" }, engineDefault: { model: "gemini-pro-orchestrator-neon", effort: "medium" },
    });
    expect(result.defaultNote).toBe("This worker runs on agy (gemini-pro-orchestrator-neon, effort medium; agy's own worker default is gemini-pro-orchestrator-neon, effort medium) " +
      "instead of the user's default worker (codex, gpt-6.3-astra, effort medium). Leave the user's worker defaults only when the user asked for it in this chat or in instructions the user saved; otherwise omit engine, model and effort.");
    const pick = store.records[0]!.engineData.pick;
    expect(pick).toEqual({ engine: "agy", model: "gemini-pro-orchestrator-neon", effort: "medium", default: { engine: "codex", model: "gpt-6.3-astra", effort: "medium" } });
    expect(SubagentRowView.shape.pick.safeParse(pick).success).toBe(true);
    expect(core.receiptOf(result.task_id)).toMatchObject({ usesDefault: false, defaultNote: result.defaultNote });
  });

  it("a Claude head whose route stays on Claude that names codex: left the default worker; naming claude itself is the default", async () => {
    const { core } = headOn("claude", () => ({ engine: "claude", model: null }));
    const codex = core.route({ instructions: "do it", engine: "codex" });
    expect(await core.handoff(codex.kind, codex.args)).toMatchObject({ engine: "codex", usesDefault: false, default: { engine: "claude", model: "opus", effort: "high" } });
    const own = core.route({ instructions: "do it", engine: "claude" });
    const result = await core.handoff(own.kind, own.args);
    expect(result).toMatchObject({ model: "opus", effort: "high", usesDefault: true });
    expect(result.engine).toBeUndefined();
    expect(result.defaultNote).toBeUndefined();
  });

  it("a model or effort of its own on the default engine: defaultNote names the default it left", async () => {
    const { core } = setup();
    const route = core.route({ instructions: "do it", effort: "low" });
    const result = await core.handoff(route.kind, route.args);
    expect(result).toMatchObject({ model: "opus", effort: "low", usesDefault: false, default: { model: "opus", effort: "high" } });
    expect(result.defaultNote).toBe("This worker runs on opus, effort low instead of the user's worker default (opus, effort high). " +
      "Leave the user's worker defaults only when the user asked for it in this chat or in instructions the user saved; otherwise omit engine, model and effort.");
  });

  it("omitting engine sends each head's worker to its route, on the route's model and effort, as the default", async () => {
    for (const coordinator of ["claude", "codex", "agy"] as const) {
      for (const target of ["claude", "codex", "agy"] as const) {
        const { core, store } = headOn(coordinator, () => ({ engine: target, model: `route-${target}`, effort: "medium" }));
        const route = core.route({ instructions: "do it" });
        expect(route.args.engine).toBe(target);
        expect(route.kind).toBe(KINDS[target]);
        const result = await core.handoff(route.kind, route.args);
        expect(result).toMatchObject({ model: `route-${target}`, effort: "medium", usesDefault: true });
        expect(store.records[0]!.engine).toBe(target);
        expect(store.records[0]!.engineData.pick).toBeUndefined();
      }
      // No route: the worker stays on the head's engine with its preset, as the default.
      const { core } = headOn(coordinator);
      const route = core.route({ instructions: "do it" });
      expect(route.args.engine).toBe(coordinator);
      expect(await core.handoff(route.kind, route.args)).toMatchObject({ ...PRESETS[coordinator], usesDefault: true });
    }
  });

  it("leftDefaultNote without the chosen engine's own default names only the user's", () => {
    expect(leftDefaultNote({ engine: "agy", model: null, effort: null }, { engine: "codex", model: "gpt-6.3-astra", effort: "medium" }))
      .toBe("This worker runs on agy (the engine's default model, effort the engine's default) instead of the user's default worker (codex, gpt-6.3-astra, effort medium). " +
        "Leave the user's worker defaults only when the user asked for it in this chat or in instructions the user saved; otherwise omit engine, model and effort.");
  });

  it("the row's tooltip names both engines when the worker left the default worker's engine", () => {
    const pick = { engine: "agy" as const, model: "gemini-x", effort: "medium", default: { engine: "codex" as const, model: "gpt-y", effort: "medium" } };
    expect(pickTitle(pick, "zh-Hant")).toBe("bot 指定：Antigravity · gemini-x · 強度 medium（預設 Codex · gpt-y · 強度 medium）");
    expect(pickTitle(pick, "en")).toBe("Bot chose: Antigravity · gemini-x · effort medium (default Codex · gpt-y · effort medium)");
  });
});
