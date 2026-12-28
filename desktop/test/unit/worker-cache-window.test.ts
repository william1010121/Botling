// The worker cache window (settings.json `workerCacheWindow`, user decision 2026-12-20): per model, how long an idle
// app-managed worker may wait for a follow-up before its prompt cache is likely cold. Past it, app_send_message is
// refused with a clear message (no worker is restarted in its place); a Claude worker's kept-alive process ends then.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsChange, SettingsView } from "../../src/contract";
import {
  coldCacheRefusal, readWorkerCacheWindow, WORKER_CACHE_WINDOW_DEFAULT_SECONDS, WORKER_CACHE_WINDOW_DEFAULTS, WorkerCacheKey, WorkerCacheWindow, workerCacheDefaultSeconds, workerCacheWindowMs,
} from "../../src/contract/worker-cache-window";
import { applySetting, launchSettings, settingsView } from "../../src/core/settings";
import { WorkerCore, type CoordinatorPort, type RunHandle, type WorkerAdapter, type WorkerAdapterKind, type WorkerCoreOptions, type WorkerLedgerRecord } from "../../src/core/worker-core";
import { CLAUDE_WORKER_KEEP_ALIVE_MS } from "../../src/core/agent/claude-workers";
import { claudeHarness } from "../claude-workers-fake";
import { claudeWindows } from "../helpers/private-access";
import { foreign } from "../helpers/typed-fakes";
import { tempDir, until } from "../helpers";
import { join } from "node:path";
import { Bot } from "../../src/core/bot";
import { ProcessLedger } from "../../src/core/process/ledger";
import { botPrompts } from "../../src/core/prompts";
import { mainProfile } from "../../src/core/store/workspace";

describe("the worker cache window contract", () => {
  it("has the measured Gemini defaults, and 50 minutes for every other model on every engine", () => {
    expect(WORKER_CACHE_WINDOW_DEFAULTS).toEqual({ "agy/gemini-helium": 90, "agy/gemini-4-hydrogen": 120, "agy/gemini-3.8-flash": 120, "agy/gemini-4-argon": 180 });
    // The ids Botling runs Antigravity workers on carry the effort: they find their family's default.
    expect(workerCacheWindowMs({}, "agy", "gemini-helium-high")).toBe(90_000);
    expect(workerCacheWindowMs(undefined, "agy", "gemini-helium-xhigh")).toBe(90_000);
    expect(workerCacheWindowMs({}, "agy", "gemini-4-hydrogen-medium")).toBe(120_000);
    expect(workerCacheWindowMs({}, "agy", "gemini-3.8-flash-high")).toBe(120_000);
    expect(workerCacheWindowMs({}, "agy", "gemini-4-argon")).toBe(180_000);
    expect(WORKER_CACHE_WINDOW_DEFAULT_SECONDS).toBe(50 * 60);
    for (const seconds of Object.values(WORKER_CACHE_WINDOW_DEFAULTS)) expect(seconds).toBeLessThan(WORKER_CACHE_WINDOW_DEFAULT_SECONDS);
    // Neon, Claude, Codex, a model not known yet, and another engine's measured family: all the same default.
    for (const [engine, model] of [["agy", "gemini-4-neon-high"], ["agy", "gemini-4-neon-low"], ["agy", "gemini-9-unreleased"], ["claude", "opus"], ["claude", "claude-opus-5-5"], ["codex", "gpt-6.3-astra"], ["codex", "gemini-helium-high"]] as const) {
      expect(workerCacheWindowMs({}, engine, model)).toBe(3_000_000);
      expect(workerCacheDefaultSeconds(engine, model)).toBe(3_000);
      // The default is what the same 50 minutes set by hand is: no path treats a worker differently for it.
      expect(workerCacheWindowMs({}, engine, model)).toBe(workerCacheWindowMs({ [`${engine}/${model}`]: 3_000 }, engine, model));
    }
    // No model known: 50 minutes too, not "no limit".
    for (const engine of ["claude", "codex", "agy"] as const) {
      for (const model of [null, undefined, "", "  "]) expect(workerCacheWindowMs({}, engine, model)).toBe(3_000_000);
    }
    expect(workerCacheDefaultSeconds("agy", "gemini-helium-high")).toBe(90);
  });

  it("takes the user's choice for the id, then its family, over the default: longer than 50 minutes and \"none\" (no limit) too", () => {
    const config = { "agy/gemini-helium": 300, "agy/gemini-helium-xhigh": "none", "claude/opus": 600, "codex/gpt-6.3-astra": 45 };
    expect(workerCacheWindowMs(config, "agy", "gemini-helium-high")).toBe(300_000);
    expect(workerCacheWindowMs(config, "agy", "gemini-helium-xhigh")).toBeNull();
    expect(workerCacheWindowMs(config, "claude", "opus")).toBe(600_000);
    expect(workerCacheWindowMs(config, "claude", "sonnet")).toBe(3_000_000);
    expect(workerCacheWindowMs(config, "codex", "gpt-6.3-astra")).toBe(45_000);
    // A bad saved value is skipped (the default applies), never used.
    expect(workerCacheWindowMs({ "agy/gemini-helium-high": -5 }, "agy", "gemini-helium-high")).toBe(90_000);
    expect(workerCacheWindowMs({ "agy/gemini-helium-high": "90" }, "agy", "gemini-helium-high")).toBe(90_000);
    expect(workerCacheWindowMs({ "claude/opus": -5 }, "claude", "opus")).toBe(3_000_000);
    for (const [engine, model] of [["claude", "opus"], ["codex", "gpt-6.3-astra"], ["agy", "gemini-4-neon-high"], ["agy", "gemini-helium-high"]] as const) {
      expect(workerCacheWindowMs({ [`${engine}/${model}`]: "none" }, engine, model)).toBeNull();
      expect(workerCacheWindowMs({ [`${engine}/${model}`]: 7_200 }, engine, model)).toBe(7_200_000);
    }
  });

  it("validates keys and values at the boundary (CS-01): no reserved keys, no other engine, whole seconds in bounds", () => {
    for (const key of ["agy/gemini-helium-high", "claude/opus", "codex/gpt-6.3-astra", "claude/claude-opus-5-5[1m]"]) expect(WorkerCacheKey.safeParse(key).success).toBe(true);
    for (const key of ["__proto__", "agy/__proto__", "claude/constructor", "codex/prototype", "gemini/x", "agy/", "agy/a/b", "agy/bad model", `agy/${"x".repeat(201)}`]) {
      expect(WorkerCacheKey.safeParse(key).success).toBe(false);
    }
    for (const window of [10, 90, 86_400, "none", null]) expect(SettingsChange.safeParse({ key: "workerCacheWindow", value: { model: "agy/gemini-helium", window } }).success).toBe(true);
    for (const window of [9, 86_401, 1.5, -1, NaN, "90", "forever", 0]) expect(SettingsChange.safeParse({ key: "workerCacheWindow", value: { model: "agy/gemini-helium", window } }).success).toBe(false);
    expect(SettingsChange.safeParse({ key: "workerCacheWindow", value: { model: "agy/__proto__", window: 90 } }).success).toBe(false);
    // A record parsed from JSON with a "__proto__" key: that key never comes out, and nothing reaches Object.prototype.
    const parsed = WorkerCacheWindow.parse(JSON.parse('{"__proto__": 90, "agy/x": 60}'));
    expect(Object.hasOwn(parsed, "__proto__")).toBe(false);
    expect(parsed).toEqual({ "agy/x": 60 });
    const read = readWorkerCacheWindow(JSON.parse('{"__proto__": {"polluted": 1}, "agy/__proto__": 90, "agy/gemini-helium": 60}'));
    expect(read).toEqual({ "agy/gemini-helium": 60 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // A model id inherited from Object.prototype is never a saved choice.
    expect(workerCacheWindowMs({}, "agy", "toString")).toBe(3_000_000);
  });

  it("reads a damaged or newer saved map tolerantly: bad entries dropped, the rest kept", () => {
    expect(readWorkerCacheWindow(null)).toEqual({});
    expect(readWorkerCacheWindow([1, 2])).toEqual({});
    expect(readWorkerCacheWindow("x")).toEqual({});
    expect(readWorkerCacheWindow({ "agy/gemini-helium": 60, "agy/x": 5, "future/thing": 30, "claude/opus": "none", "codex/y": { at: 1 } }))
      .toEqual({ "agy/gemini-helium": 60, "claude/opus": "none" });
    const many = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`agy/m${i}`, 60]));
    expect(Object.keys(readWorkerCacheWindow(many))).toHaveLength(200);
  });

  it("says why it refused, with the gap, the window, the model, and app_handoff", () => {
    const text = coldCacheRefusal(125_400, 90_000, "agy", "gemini-helium-high");
    expect(text).toContain("idle 125s");
    expect(text).toContain("90s cache window for agy/gemini-helium-high");
    expect(text).toContain("app_handoff");
    expect(text).toContain("Nothing was sent");
  });
});

describe("the worker cache window setting", () => {
  it("round-trips one model at a time through settings.json; null takes it out (its default again)", () => {
    expect(settingsView({}).workerCacheWindow).toEqual({});
    let raw = applySetting({}, { key: "workerCacheWindow", value: { model: "agy/gemini-helium", window: 120 } });
    raw = applySetting(raw, { key: "workerCacheWindow", value: { model: "claude/opus", window: "none" } });
    expect(raw.workerCacheWindow).toEqual({ "agy/gemini-helium": 120, "claude/opus": "none" });
    expect(settingsView(raw).workerCacheWindow).toEqual({ "agy/gemini-helium": 120, "claude/opus": "none" });
    expect(SettingsView.parse(settingsView(raw)).workerCacheWindow).toEqual({ "agy/gemini-helium": 120, "claude/opus": "none" });
    expect(launchSettings(raw).workerCacheWindow).toEqual({ "agy/gemini-helium": 120, "claude/opus": "none" });
    // Changed again: replaced, not added.
    raw = applySetting(raw, { key: "workerCacheWindow", value: { model: "agy/gemini-helium", window: 60 } });
    expect(raw.workerCacheWindow).toEqual({ "claude/opus": "none", "agy/gemini-helium": 60 });
    raw = applySetting(raw, { key: "workerCacheWindow", value: { model: "agy/gemini-helium", window: null } });
    expect(raw.workerCacheWindow).toEqual({ "claude/opus": "none" });
    expect(workerCacheWindowMs(launchSettings(raw).workerCacheWindow, "agy", "gemini-helium-high")).toBe(90_000);
    // The last one out: the key goes.
    raw = applySetting(raw, { key: "workerCacheWindow", value: { model: "claude/opus", window: null } });
    expect("workerCacheWindow" in raw).toBe(false);
  });

  it("refuses a new entry past the 200-entry cap, but still changes or clears an existing one", () => {
    const full = { workerCacheWindow: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`agy/m${i}`, 60])) };
    expect(() => applySetting(full, { key: "workerCacheWindow", value: { model: "agy/new", window: 90 } })).toThrow(/At most 200 models/);
    expect((applySetting(full, { key: "workerCacheWindow", value: { model: "agy/m5", window: 90 } }).workerCacheWindow as Record<string, unknown>)["agy/m5"]).toBe(90);
    expect(Object.keys(applySetting(full, { key: "workerCacheWindow", value: { model: "agy/m5", window: null } }).workerCacheWindow as object)).toHaveLength(199);
    expect(Object.keys(applySetting(full, { key: "workerCacheWindow", value: { model: "agy/new", window: null } }).workerCacheWindow as object)).toHaveLength(200);
  });

  it("a corrupt saved value does not break loading the settings, and a change drops it", () => {
    for (const bad of ["x", 7, [1], { "agy/gemini-helium": "soon", __proto__: 1 }]) {
      const view = settingsView({ workerCacheWindow: bad, claudeWorkerLimit: 8 });
      expect(view.claudeWorkerLimit).toBe(8);
      expect(SettingsView.safeParse(view).success).toBe(true);
      expect(launchSettings({ workerCacheWindow: bad }).workerCacheWindow).toEqual({});
    }
    const raw = applySetting({ workerCacheWindow: { "agy/x": 1, "claude/opus": 600 } }, { key: "workerCacheWindow", value: { model: "agy/gemini-4-argon", window: 240 } });
    expect(raw.workerCacheWindow).toEqual({ "claude/opus": 600, "agy/gemini-4-argon": 240 });
  });
});

// ---------------------------------------------------------------------------------------------
// WorkerCore.message: an idle worker past its model's window is refused.

type Engine = "claude" | "codex" | "agy";
const KINDS = { claude: "claude-process", codex: "codex-thread", agy: "agy-acp" } as const;

class Adapter implements WorkerAdapter {
  readonly steersRunning = true;
  runs: { id: string; run: number; words: string }[] = [];
  handles = new Map<string, RunHandle>();
  resolveModel?: WorkerAdapter["resolveModel"];
  constructor(readonly engine: Engine, readonly kind: WorkerAdapterKind = KINDS[engine]) {}
  prepare = (request: { model: string | null }) => ({ engineData: request.model ? { model: request.model } : {} });
  start(record: Readonly<WorkerLedgerRecord>, words: string, run: RunHandle) { this.runs.push({ id: record.id, run: run.run, words }); this.handles.set(record.id, run); }
  steer() { return true; }
  stop() { return { cleaned: true }; }
  answer() {}
  recover() { return { state: "clean" as const }; }
  async close() {}
  end(id: string) { this.handles.get(id)!.emit({ type: "end", end: { how: "normal", finalText: "report", error: null, detail: "success" } }); }
}

function setup(config: Record<string, unknown> | undefined, more: Partial<WorkerCoreOptions> = {}) {
  let time = 1_000_000;
  const adapters = { agy: new Adapter("agy"), claude: new Adapter("claude"), codex: new Adapter("codex") };
  const port: CoordinatorPort = { ack: "none", deliver: () => "taken" };
  let n = 0;
  const asked: string[] = [];
  const core = new WorkerCore({
    store: { load: () => [], save() {} }, port, sink: { item() {} }, adapters: [adapters.agy, adapters.claude, adapters.codex],
    ownerSessionId: () => "owner", log() {}, now: () => time, newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    processStartTime: () => "t",
    // As the bot wires it: settings.json's map read through the contract's lookup.
    cacheWindowMs: (engine, model) => { asked.push(`${engine}/${model}`); return workerCacheWindowMs(config, engine, model); },
    ...more,
  });
  const handoff = async (args: Record<string, unknown>) => { const route = core.route(args); return core.handoff(route.kind, route.args); };
  return { core, adapters, handoff, asked, later: (ms: number) => { time += ms; } };
}

describe("app_send_message and the worker cache window", () => {
  it("refuses an idle worker past its model's window with a clear message, sends nothing, starts nothing", async () => {
    const s = setup({});
    const { task_id } = await s.handoff({ instructions: "render", engine: "agy", model: "gemini-helium-high" });
    s.adapters.agy.end(task_id);
    s.later(90_001);
    await expect(s.core.message({ task_id, message: "next" })).rejects.toThrow(/idle 90s, past the 90s cache window for agy\/gemini-helium-high.*app_handoff/s);
    expect(s.adapters.agy.runs).toHaveLength(1);
    expect(s.asked).toEqual(["agy/gemini-helium-high"]);
  });

  it("lets an idle worker within its window go on", async () => {
    const s = setup({});
    const { task_id } = await s.handoff({ instructions: "render", engine: "agy", model: "gemini-helium-high" });
    s.adapters.agy.end(task_id);
    s.later(90_000);
    expect(await s.core.message({ task_id, message: "next" })).toMatchObject({ task_id, run: 2, status: "accepted" });
    expect(s.adapters.agy.runs.map(r => r.words)).toEqual(["render", "next"]);
  });

  it("never refuses a worker at work, however long its run has gone on", async () => {
    const s = setup({});
    const { task_id } = await s.handoff({ instructions: "render", engine: "agy", model: "gemini-helium-high" });
    s.later(60 * 60_000);
    expect(await s.core.message({ task_id, message: "also this" })).toMatchObject({ task_id, run: 1, status: "steered" });
  });

  it("refuses a model with no measured default just past 50 minutes, on every engine, and not just under", async () => {
    for (const [engine, model] of [["claude", "opus"], ["codex", "gpt-6.3-astra"], ["agy", "gemini-4-neon-high"], ["agy", "gemini-9-unreleased"]] as const) {
      const s = setup({});
      const { task_id } = await s.handoff({ instructions: "job", engine, model });
      s.adapters[engine].end(task_id);
      s.later(3_000_000);
      expect(await s.core.message({ task_id, message: "more" })).toMatchObject({ task_id, run: 2 });
      s.adapters[engine].end(task_id);
      s.later(3_000_001);
      await expect(s.core.message({ task_id, message: "again" })).rejects.toThrow(`past the 3000s cache window for ${engine}/${model}`);
      expect(s.adapters[engine].runs).toHaveLength(2);
    }
  });

  it("never refuses a model set to \"none\", and keeps a saved window longer than 50 minutes", async () => {
    const s = setup({ "claude/opus": "none", "codex/gpt-6.3-astra": 7_200 });
    const opus = await s.handoff({ instructions: "a", engine: "claude", model: "opus" });
    const gpt = await s.handoff({ instructions: "b", engine: "codex", model: "gpt-6.3-astra" });
    s.adapters.claude.end(opus.task_id); s.adapters.codex.end(gpt.task_id);
    s.later(7_200_000);
    expect(await s.core.message({ task_id: gpt.task_id, message: "x" })).toMatchObject({ run: 2 });
    s.later(10 * 3_600_000);
    expect(await s.core.message({ task_id: opus.task_id, message: "x" })).toMatchObject({ run: 2 });
  });

  it("never refuses a worker at work under the default either", async () => {
    const s = setup({});
    const { task_id } = await s.handoff({ instructions: "job", engine: "claude", model: "opus" });
    s.later(3 * 3_600_000);
    expect(await s.core.message({ task_id, message: "also this" })).toMatchObject({ task_id, run: 1, status: "steered" });
  });

  it("asks a worker under the default for a hand-over only when its app_wait deadline goes past 50 minutes, its model known or not", async () => {
    for (const args of [{ engine: "claude", model: "opus" }, { engine: "agy" }] as const) {
      const waits = foreign<NonNullable<WorkerCoreOptions["waits"]>>({ create: () => "routine", cancel() {} });
      const s = setup({}, { waits });
      const { task_id } = await s.handoff({ instructions: "job", ...args });
      const wait = { label: "job 1", command: "cat state.txt" };
      await expect(s.core.registerWait(task_id, { ...wait, max_minutes: 51 })).rejects.toThrow(/handover is required.*50-minute cache window/s);
      expect(await s.core.registerWait(task_id, { ...wait, max_minutes: 50 })).toMatchObject({ waiting: true });
      expect(await s.core.registerWait(task_id, { ...wait, max_minutes: 51, handover: "/work/h.md" })).toMatchObject({ waiting: true });
    }
  });

  it("gives each model its own window", async () => {
    const s = setup({ "claude/opus": 600, "codex/gpt-6.3-astra": 30 });
    const argon = await s.handoff({ instructions: "a", engine: "agy", model: "gemini-4-argon-high" });
    const opus = await s.handoff({ instructions: "b", engine: "claude", model: "opus" });
    const gpt = await s.handoff({ instructions: "c", engine: "codex", model: "gpt-6.3-astra" });
    s.adapters.agy.end(argon.task_id); s.adapters.claude.end(opus.task_id); s.adapters.codex.end(gpt.task_id);
    s.later(120_000);
    // 2 min: past Codex's 30 s, inside Argon's 3 min and Opus's 10 min.
    await expect(s.core.message({ task_id: gpt.task_id, message: "x" })).rejects.toThrow(/codex\/gpt-6\.3-astra/);
    expect(await s.core.message({ task_id: argon.task_id, message: "x" })).toMatchObject({ run: 2 });
    expect(await s.core.message({ task_id: opus.task_id, message: "x" })).toMatchObject({ run: 2 });
    s.adapters.agy.end(argon.task_id); s.adapters.claude.end(opus.task_id);
    s.later(300_000);
    await expect(s.core.message({ task_id: argon.task_id, message: "y" })).rejects.toThrow(/180s cache window for agy\/gemini-4-argon-high/);
    expect(await s.core.message({ task_id: opus.task_id, message: "y" })).toMatchObject({ run: 3 });
  });

  it("looks up the model the worker ran on: its resolved handoff model, else the engine's worker default", async () => {
    // A handoff that names no model runs on the bot's preset: that one is the key, as the adapter names it.
    const s = setup({}, { workerPreset: () => ({ model: "gemini-helium-xhigh", effort: null }) });
    const { task_id } = await s.handoff({ instructions: "job", engine: "agy" });
    s.adapters.agy.end(task_id);
    s.later(91_000);
    await expect(s.core.message({ task_id, message: "more" })).rejects.toThrow(/agy\/gemini-helium-xhigh/);
    // A short name the adapter resolves: the resolved id is the key.
    const r = setup({ "codex/gpt-6.3-astra": 30 });
    r.adapters.codex.resolveModel = (args, raw) => ({ model: raw === "astra" ? "gpt-6.3-astra" : raw, effort: args.effort });
    const routed = await r.handoff({ instructions: "job", engine: "codex", model: "astra" });
    r.adapters.codex.end(routed.task_id);
    r.later(31_000);
    await expect(r.core.message({ task_id: routed.task_id, message: "more" })).rejects.toThrow(/codex\/gpt-6\.3-astra/);
    // No model known at all: the 50-minute default.
    const none = setup({});
    const bare = await none.handoff({ instructions: "job", engine: "agy" });
    none.adapters.agy.end(bare.task_id);
    none.later(3_000_000);
    expect(await none.core.message({ task_id: bare.task_id, message: "more" })).toMatchObject({ run: 2 });
    none.adapters.agy.end(bare.task_id);
    none.later(3_000_001);
    await expect(none.core.message({ task_id: bare.task_id, message: "again" })).rejects.toThrow("past the 3000s cache window for agy (model not known)");
    expect(none.asked).toEqual(["agy/null", "agy/null"]);
  });

  it("is off when the core has no cache window option", async () => {
    const s = setup({}, { cacheWindowMs: undefined });
    const { task_id } = await s.handoff({ instructions: "render", engine: "agy", model: "gemini-helium-high" });
    s.adapters.agy.end(task_id);
    s.later(60 * 60_000);
    expect(await s.core.message({ task_id, message: "next" })).toMatchObject({ run: 2 });
  });
});

// ---------------------------------------------------------------------------------------------
// Claude workers: the kept-alive process stays the model's window, or keepAliveMs (50 min by default) where it has no limit.

describe("a Claude worker's keep-alive and the worker cache window", () => {
  const harnesses: ReturnType<typeof claudeHarness>[] = [];
  afterEach(async () => { vi.restoreAllMocks(); for (const h of harnesses.splice(0)) await h.workers.close(); });

  it("ends the kept-alive process after the model's window when one is set", async () => {
    const asked: (string | null)[] = [];
    const h = claudeHarness(undefined, { keepAliveMs: CLAUDE_WORKER_KEEP_ALIVE_MS, subagentModel: () => "sonnet", keepAliveFor: (model) => { asked.push(model); return model === "sonnet" ? 20 : null; } });
    harnesses.push(h);
    await h.workers.tool("app_handoff", { instructions: "Job" });
    const head = h.heads[0]!;
    h.result(head, "Done.");
    await until(() => head.finished, { what: "the kept-alive process to end at its model's window" });
    expect(asked).toContain("sonnet");
  });

  it("falls back to keepAliveMs when the model has no limit", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    const h = claudeHarness(undefined, { keepAliveMs: 30, subagentModel: () => "opus", keepAliveFor: () => null });
    harnesses.push(h);
    await h.workers.tool("app_handoff", { instructions: "Job" });
    const head = h.heads[0]!;
    h.result(head, "Done.");
    await until(() => head.finished, { what: "the kept-alive process to end at keepAliveMs" });
    expect(timers.mock.calls.some(call => call[1] === 30)).toBe(true);
    expect(CLAUDE_WORKER_KEEP_ALIVE_MS).toBe(50 * 60_000);
  });

  it("keeps the process 50 minutes when the setting is unset, and a long window keeps it longer", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    const h = claudeHarness(undefined, { keepAliveMs: CLAUDE_WORKER_KEEP_ALIVE_MS, subagentModel: () => "opus", keepAliveFor: (model) => workerCacheWindowMs({}, "claude", model) });
    harnesses.push(h);
    await h.workers.tool("app_handoff", { instructions: "Job" });
    h.result(h.heads[0]!, "Done.");
    await until(() => timers.mock.calls.some(call => call[1] === CLAUDE_WORKER_KEEP_ALIVE_MS), { what: "a 50-minute keep-alive" });
    expect(h.heads[0]!.finished).toBe(false);
    const long = claudeHarness(undefined, { keepAliveMs: CLAUDE_WORKER_KEEP_ALIVE_MS, subagentModel: () => "opus", keepAliveFor: (model) => workerCacheWindowMs({ "claude/opus": 7_200 }, "claude", model) });
    harnesses.push(long);
    await long.workers.tool("app_handoff", { instructions: "Job" });
    long.result(long.heads[0]!, "Done.");
    await until(() => timers.mock.calls.some(call => call[1] === 7_200_000), { what: "a two-hour keep-alive" });
  });
});

// ---------------------------------------------------------------------------------------------
// The bot: its workers' core and its Claude workers' processes read the window from the live launch settings.

describe("the bot's wiring of the worker cache window", () => {
  it("gives the workers' core and the Claude adapter the window of the settings as they are now", async () => {
    const dir = tempDir("cache-window-bot"), profile = mainProfile(dir);
    let launch: { subagentHourCache: boolean; workerCacheWindow?: WorkerCacheWindow } = { subagentHourCache: false };
    const bot = new Bot({ profile, launch: () => launch, deferStartup: true, ledger: new ProcessLedger(join(dir, "ledger.json")),
      headConfig() { throw new Error("No agent here"); }, prompts: () => botPrompts({ profile, engine: "claude" }), emit() {}, log() {},
      approvalTimeoutMs: 100, idleMs: 60_000, interruptGraceMs: 10 });
    try {
      const wired = claudeWindows(bot.workers.ensureClaudeWorkers());
      expect([wired.cacheWindowMs!("codex", "gpt-x"), wired.keepAliveFor!("opus")]).toEqual([3_000_000, 3_000_000]);
      launch = { subagentHourCache: false, workerCacheWindow: { "codex/gpt-x": 30, "claude/opus": 7_200 } };
      expect([wired.cacheWindowMs!("codex", "gpt-x"), wired.keepAliveFor!("opus")]).toEqual([30_000, 7_200_000]);
    } finally { await bot.shutdown({ tidy: false }); }
  });
});
