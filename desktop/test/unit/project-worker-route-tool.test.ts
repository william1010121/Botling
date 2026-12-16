import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BotSettingsView, Command, ContractError } from "../../src/contract";
import type { WorkerRoute } from "../../src/contract/views-settings";
import { defaultWorkerModel, effectiveWorkerRoute, workerDefaultFor } from "../../src/contract/worker-default-model";
import { AgyMcpBridge } from "../../src/core/agent/agy-mcp";
import { CodexSession, WORKER_TOOLS, type CodexConfig, type CodexOutput } from "../../src/core/agent/codex";
import type { HeadConfig } from "../../src/core/agent/head";
import { appTools, workerAppTools } from "../../src/core/app-tools/registry";
import { Bot } from "../../src/core/bot";
import type { AgentHead, BotOptions } from "../../src/core/bot/types";
import { isBotTool, WORKER_DEFAULT_TOOL } from "../../src/core/bot-tools";
import { ProcessLedger } from "../../src/core/process/ledger";
import { mainProfile, type BotProfile } from "../../src/core/store/workspace";
import {
  WorkerCore, type CoordinatorPort, type RunHandle, type WorkerAdapter, type WorkerAdapterKind, type WorkerLedgerRecord, type WorkerStore,
} from "../../src/core/worker-core";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

const hasSavedWorkerRoute = (file: string) => existsSync(file) && "workerRoute" in JSON.parse(readFileSync(file, "utf8"));

interface WorkerDefaultReceipt {
  changed: boolean;
  before: WorkerRoute | null;
  after: WorkerRoute | null;
  effectiveDefault: { engine: string; model: string | null; effort: string | null };
  usesGlobalDefault: boolean;
}

type WriteOut = Extract<CodexOutput, { kind: "write" }>;

function findWrite(outputs: CodexOutput[], method?: string): Record<string, unknown> {
  const found = outputs.find((item): item is WriteOut =>
    item.kind === "write" && (!method || (item.value as Record<string, unknown>).method === method));
  if (!found) throw new Error(`Expected write output${method ? ` (${method})` : ""}`);
  return found.value as Record<string, unknown>;
}

function makeBot(over: {
  profile?: Partial<BotProfile>;
  launch?: () => { workerRoutes?: Partial<Record<"claude" | "codex" | "agy", WorkerRoute>> };
} = {}) {
  const dir = tempDir("project-worker-route");
  const folder = join(dir, "project");
  const storeDir = join(dir, "store");
  mkdirSync(folder, { recursive: true });
  mkdirSync(storeDir, { recursive: true });
  const base = mainProfile(dir);
  const profile: BotProfile = {
    ...base,
    id: "11111111-1111-4111-8111-111111111111",
    name: "Demo Project",
    role: "manager",
    folder,
    storeDir,
    ...over.profile,
  };
  const bot = new Bot(fake<BotOptions>({
    profile,
    ledger: new ProcessLedger(join(dir, "pids.json")),
    emit: () => undefined,
    headConfig: () => fake<HeadConfig>({ command: "claude", cwd: folder, sessionId: "s", resume: false, systemPrompt: "" }),
    launch: () => ({ subagentHourCache: false, ...(over.launch?.() ?? {}) }),
  }));
  return { dir, folder, storeDir, profile, bot, settingsFile: join(storeDir, "bot.json") };
}

class MemoryStore implements WorkerStore {
  records: WorkerLedgerRecord[] = [];
  load() { return structuredClone(this.records); }
  save(records: readonly WorkerLedgerRecord[]) { this.records = structuredClone([...records]); }
}

class StubAdapter implements WorkerAdapter {
  readonly steersRunning = true;
  constructor(readonly engine: "claude" | "codex" | "agy", readonly kind: WorkerAdapterKind) {}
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

describe("project-level workerRoute contract & resolution priority", () => {
  it("resolves project workerRoute > global workerRoutes > engine preset > head default and rejects prototype keys (CS-01)", () => {
    const projectRoute: WorkerRoute = { engine: "codex", model: "gpt-5.3-codex", effort: "high" };
    const globalRoutes = { claude: { engine: "agy" as const, model: "gemini-4-flash", effort: "low" as const } };

    expect(effectiveWorkerRoute("claude", projectRoute, globalRoutes)).toEqual(projectRoute);
    expect(effectiveWorkerRoute("claude", null, globalRoutes)).toEqual(globalRoutes.claude);
    expect(effectiveWorkerRoute("claude", undefined, globalRoutes)).toEqual(globalRoutes.claude);
    expect(effectiveWorkerRoute("codex", null, globalRoutes)).toBeUndefined();
    // CS-01: prototype keys never read from Object.prototype
    expect(effectiveWorkerRoute("constructor" as never, null, {})).toBeUndefined();
    expect(effectiveWorkerRoute("__proto__" as never, null, {})).toBeUndefined();

    const preset = { model: "sonnet", effort: "medium" };
    const fromProject = effectiveWorkerRoute("claude", { engine: "claude", model: "haiku", effort: "low" }, globalRoutes);
    expect(workerDefaultFor("claude", fromProject, "claude", preset)).toEqual({ model: "haiku", effort: "low" });
    expect(defaultWorkerModel("claude", projectRoute, { model: "opus", codexModel: "gpt-5" })).toMatchObject({
      engine: "codex",
      model: "gpt-5.3-codex",
    });
  });

  it("validates workerRoute on bot.configure and BotSettingsView, and rejects before writing other fields", () => {
    const botId = "11111111-1111-4111-8111-111111111111";
    expect(Command.safeParse({
      type: "bot.configure",
      botId,
      workerRoute: { engine: "codex", model: "gpt-5.3-codex", effort: "high" },
    }).success).toBe(true);
    expect(Command.safeParse({ type: "bot.configure", botId, workerRoute: null }).success).toBe(true);
    expect(Command.safeParse({
      type: "bot.configure",
      botId,
      workerRoute: { engine: "codex", model: "gpt-5.3-codex", effort: "max" },
    }).success).toBe(false);
    expect(BotSettingsView.safeParse({
      botId,
      engines: ["claude"],
      model: null,
      effort: null,
      subagentModel: null,
      codexModel: null,
      workerRoute: { engine: "agy", model: "gemini-4-pro", effort: "medium" },
    }).success).toBe(true);
    expect(BotSettingsView.safeParse({
      botId,
      engines: ["claude"],
      model: null,
      effort: null,
      subagentModel: null,
      codexModel: null,
      workerRoute: null,
    }).success).toBe(true);

    // Pre-write validation in BotSettings.configure: invalid workerRoute throws ContractError("bad_request") before writing model
    const { bot, settingsFile } = makeBot();
    let thrown: unknown;
    try {
      bot.configure({ model: "opus", workerRoute: fake<WorkerRoute>({ engine: "codex", model: "gpt-6", effort: "max" }) });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ContractError);
    expect((thrown as ContractError).code).toBe("bad_request");
    expect(bot.choices().model).toBeNull();
    expect(JSON.parse(readFileSync(settingsFile, "utf8"))).not.toHaveProperty("model");
    expect(hasSavedWorkerRoute(settingsFile)).toBe(false);
  });

  it("fails closed when bot.json contains a corrupt or invalid workerRoute", () => {
    const { bot, settingsFile } = makeBot();
    const raw = JSON.parse(readFileSync(settingsFile, "utf8"));
    writeFileSync(settingsFile, JSON.stringify({ ...raw, workerRoute: { engine: "codex", model: "gpt-6", effort: "max" } }));
    expect(bot.choices().workerRoute).toBeNull();
    expect(bot.settingsView().workerRoute).toBeUndefined();

    writeFileSync(settingsFile, JSON.stringify({ ...raw, workerRoute: { engine: "bogus", model: null } }));
    expect(bot.choices().workerRoute).toBeNull();
    expect(bot.settingsView().workerRoute).toBeUndefined();
  });
});

describe("app_worker_default tool registration & three-engine routing", () => {
  it("registers app_worker_default for all three coordinators and never for workers", () => {
    expect(WORKER_DEFAULT_TOOL).toBe("app_worker_default");
    expect(isBotTool("app_worker_default")).toBe(true);

    const schemas: string[] = [];
    for (const engine of ["claude", "codex", "agy"] as const) {
      const coordTool = appTools(engine).find(tool => tool.name === "app_worker_default");
      expect(coordTool).toBeDefined();
      expect(coordTool!.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      const props = coordTool!.inputSchema.properties as Record<string, unknown>;
      expect(props).not.toHaveProperty("botId");
      schemas.push(JSON.stringify(coordTool!.inputSchema));
      expect(workerAppTools(engine).some(tool => tool.name === "app_worker_default")).toBe(false);
    }
    expect(new Set(schemas).size).toBe(1);
    expect(WORKER_TOOLS.some(tool => tool.name === "app_worker_default")).toBe(false);
  });

  it("CodexSession routes app_worker_default only for active coordinator turns and refuses workers/inactive/interrupted turns", () => {
    const config: CodexConfig = {
      cwd: "/tmp/demo",
      instructions: "Test",
      workerInstructions: "Worker",
      resumeThread: null,
      model: null,
      workerModel: null,
      effort: null,
      restoredWorkers: [],
    };
    const session = new CodexSession(config);
    session.start();
    const threadStart = findWrite(session.receive(JSON.stringify({ id: 1, result: {} })), "thread/start");
    session.receive(JSON.stringify({ id: threadStart.id, result: { thread: { id: "coord-thread" } } }));
    const turnStart = findWrite(session.send("set default worker"), "turn/start");
    session.receive(JSON.stringify({ id: turnStart.id, result: { turn: { id: "turn-1" } } }));

    const call = (threadId: string, turnId: string, args: Record<string, unknown> = { engine: "codex" }) =>
      JSON.stringify({ id: 99, method: "item/tool/call", params: { threadId, turnId, callId: "c1", tool: "app_worker_default", arguments: args } });

    // Active coordinator turn -> routed to browser/botTool
    expect(session.receive(call("coord-thread", "turn-1"))).toEqual([
      expect.objectContaining({ kind: "browser", tool: "app_worker_default", args: { engine: "codex" } }),
    ]);

    // Wrong turnId -> refused
    const wrongTurn = findWrite(session.receive(call("coord-thread", "turn-other")));
    expect((wrongTurn.result as { success: boolean }).success).toBe(false);

    // Worker threadId -> refused
    const foreignThread = findWrite(session.receive(call("worker-thread", "turn-1")));
    expect((foreignThread.result as { success: boolean }).success).toBe(false);

    // Interrupted coordinator turn -> refused (interruptAsked guard)
    session.interrupt();
    const interrupted = findWrite(session.receive(call("coord-thread", "turn-1")));
    expect((interrupted.result as { success: boolean }).success).toBe(false);

    // Standalone worker session -> refused
    const workerSession = new CodexSession({ ...config, workerNotify: () => ({ ok: true }) });
    workerSession.start();
    const wThread = findWrite(workerSession.receive(JSON.stringify({ id: 1, result: {} })), "thread/start");
    workerSession.receive(JSON.stringify({ id: wThread.id, result: { thread: { id: "w-thread" } } }));
    const wTurn = findWrite(workerSession.send("work"), "turn/start");
    workerSession.receive(JSON.stringify({ id: wTurn.id, result: { turn: { id: "w-turn" } } }));
    const wRes = findWrite(workerSession.receive(call("w-thread", "w-turn")));
    expect((wRes.result as { success: boolean }).success).toBe(false);
  });

  it("AgyMcpBridge exposes app_worker_default to coordinators and refuses workers", async () => {
    const cwd = tempDir("agy-worker-default");
    const home = join(cwd, "home");
    mkdirSync(home, { recursive: true });
    const coord = new AgyMcpBridge(cwd, home, async () => ({}), undefined, undefined, undefined, undefined, [], undefined, async (tool, args) => ({ tool, args }));
    const worker = new AgyMcpBridge(cwd, home, undefined, undefined, undefined, undefined, undefined, [], () => ({ ok: true }), async (tool, args) => ({ tool, args }), undefined, {}, [], true);
    expect(coord.tools.some(t => t.name === "app_worker_default")).toBe(true);
    expect(worker.tools.some(t => t.name === "app_worker_default")).toBe(false);
    await expect(coord.invoke("app_worker_default", { engine: "codex" })).resolves.toEqual({ tool: "app_worker_default", args: { engine: "codex" } });
    await expect(worker.invoke("app_worker_default", { engine: "codex" })).rejects.toThrow(/Unsupported tool/);
  });

  it("BotHead.botTool refuses app_worker_default from a stale head or during a tidy turn", async () => {
    const { bot, settingsFile } = makeBot();
    const activeHead = fake<AgentHead>({ running: true });
    const staleHead = fake<AgentHead>({ running: true });
    bot.head = activeHead;
    const invokeHeadTool = (head: AgentHead, args: Record<string, unknown>) =>
      (Reflect.get(bot.headRun, "botTool") as (head: AgentHead, name: typeof WORKER_DEFAULT_TOOL, args: Record<string, unknown>, caller?: "coordinator" | "worker") => Promise<unknown>)
        .call(bot.headRun, head, WORKER_DEFAULT_TOOL, args, "coordinator");

    // Stale head refused
    await expect(invokeHeadTool(staleHead, { engine: "codex" })).rejects.toThrow(/active coordinator head/i);
    expect(hasSavedWorkerRoute(settingsFile)).toBe(false);

    // Tidy turn refused
    bot.turn = fake<NonNullable<Bot["turn"]>>({ id: "t-tidy", origin: "tidy", open: true });
    await expect(invokeHeadTool(activeHead, { engine: "codex" })).rejects.toThrow(/tidy/i);
    expect(hasSavedWorkerRoute(settingsFile)).toBe(false);

    // Active head outside tidy succeeds
    bot.turn = fake<NonNullable<Bot["turn"]>>({ id: "t-user", origin: "user", open: true });
    const ok = await invokeHeadTool(activeHead, { engine: "codex" }) as WorkerDefaultReceipt;
    expect(ok.after).toEqual({ engine: "codex", model: null, effort: null });
  });
});

describe("app_worker_default behavior, persistence, handoff receipt, and guards", () => {
  it("sets, persists, emits divider + receipt, is idempotent (CS-11), and clears back to global default", async () => {
    const globalRoutes = { claude: { engine: "agy" as const, model: "gemini-4-flash", effort: "low" as const } };
    const { bot, settingsFile } = makeBot({ launch: () => ({ workerRoutes: globalRoutes }) });

    // Set project override
    const first = await bot.botTool("app_worker_default", { engine: "codex", model: "gpt-5.3-codex", effort: "high" }, "coordinator") as WorkerDefaultReceipt;
    expect(first).toEqual({
      changed: true,
      before: null,
      after: { engine: "codex", model: "gpt-5.3-codex", effort: "high" },
      effectiveDefault: { engine: "codex", model: "gpt-5.3-codex", effort: "high" },
      usesGlobalDefault: false,
    });
    expect(JSON.parse(readFileSync(settingsFile, "utf8")).workerRoute).toEqual({ engine: "codex", model: "gpt-5.3-codex", effort: "high" });
    expect(bot.settingsView().workerRoute).toEqual({ engine: "codex", model: "gpt-5.3-codex", effort: "high" });
    const dividers1 = bot.records.filter(r => r.role === "divider");
    expect(dividers1).toHaveLength(1);
    expect(dividers1[0]!.text).toContain("Codex");
    expect(dividers1[0]!.text).toContain("gpt-5.3-codex");
    expect(dividers1[0]!.text).toContain("high");

    // Idempotent replay: no duplicate divider
    const replay = await bot.botTool("app_worker_default", { engine: "codex", model: "gpt-5.3-codex", effort: "high" }, "coordinator") as WorkerDefaultReceipt;
    expect(replay).toMatchObject({ changed: false, before: first.after, after: first.after, usesGlobalDefault: false });
    expect(bot.records.filter(r => r.role === "divider")).toHaveLength(1);

    // Clear back to global default
    const cleared = await bot.botTool("app_worker_default", { clear: true }, "coordinator") as WorkerDefaultReceipt;
    expect(cleared).toEqual({
      changed: true,
      before: { engine: "codex", model: "gpt-5.3-codex", effort: "high" },
      after: null,
      effectiveDefault: { engine: "agy", model: "gemini-4-flash", effort: "low" },
      usesGlobalDefault: true,
    });
    expect(JSON.parse(readFileSync(settingsFile, "utf8"))).not.toHaveProperty("workerRoute");
    expect(bot.settingsView().workerRoute).toBeUndefined();
    expect(bot.records.filter(r => r.role === "divider")).toHaveLength(2);

    // Idempotent clear replay: no duplicate divider
    const clearReplay = await bot.botTool("app_worker_default", { clear: true }, "coordinator") as WorkerDefaultReceipt;
    expect(clearReplay).toMatchObject({ changed: false, before: null, after: null, usesGlobalDefault: true });
    expect(bot.records.filter(r => r.role === "divider")).toHaveLength(2);
  });

  it("overrides global workerRoutes in WorkerCore.route() and returns usesDefault: true on app_handoff", async () => {
    const globalRoutes = { claude: { engine: "agy" as const, model: "gemini-4-flash", effort: "low" as const } };
    const { bot } = makeBot({ launch: () => ({ workerRoutes: globalRoutes }) });

    await bot.botTool("app_worker_default", { engine: "codex", model: "gpt-5.3-codex", effort: "high" }, "coordinator");

    const store = new MemoryStore();
    const port: CoordinatorPort = { ack: "none", deliver: () => "taken" };
    const core = new WorkerCore({
      store,
      port,
      sink: { item: () => undefined },
      adapters: [
        new StubAdapter("claude", "claude-process"),
        new StubAdapter("codex", "codex-thread"),
        new StubAdapter("agy", "agy-acp"),
      ],
      ownerSessionId: () => "coord",
      log: () => undefined,
      newId: () => "00000000-0000-4000-8000-000000000001",
      now: () => 1000,
      processStartTime: () => "start",
      workerRoute: () => effectiveWorkerRoute("claude", bot.choices().workerRoute, globalRoutes),
      workerPreset: () => ({ model: "opus", effort: "medium" }),
    });

    const routed = core.route({ instructions: "do work" });
    expect(routed.kind).toBe("codex-thread");
    expect(routed.args).toMatchObject({ engine: "codex", model: "gpt-5.3-codex", effort: "high" });
    const receipt = core.choiceReceipt("codex", { model: "gpt-5.3-codex", effort: "high" });
    expect(receipt).toEqual({ model: "gpt-5.3-codex", effort: "high", usesDefault: true });
  });

  it("enforces fail-closed isolation guards (worker, plugin turn, shuttingDown, profile.problem, store readOnly, tab, ephemeral, write failure)", async () => {
    // 1. Worker caller refused
    const w = makeBot();
    await expect(w.bot.botTool("app_worker_default", { engine: "codex" }, "worker")).rejects.toThrow(/coordinator/i);
    expect(hasSavedWorkerRoute(w.settingsFile)).toBe(false);

    // 2. Plugin turn refused
    const p = makeBot();
    p.bot.turn = fake<NonNullable<Bot["turn"]>>({ id: "t1", plugin: "some.plugin", open: true });
    await expect(p.bot.botTool("app_worker_default", { engine: "codex" }, "coordinator")).rejects.toThrow(/plugin/i);
    expect(hasSavedWorkerRoute(p.settingsFile)).toBe(false);

    // 3. Shutting down refused
    const s = makeBot();
    s.bot.shuttingDown = true;
    await expect(s.bot.botTool("app_worker_default", { engine: "codex" }, "coordinator")).rejects.toThrow(/stopping/i);
    expect(hasSavedWorkerRoute(s.settingsFile)).toBe(false);

    // 4a. Profile problem (missing folder) refused
    const roProfile = makeBot({ profile: { problem: "Folder missing" } });
    await expect(roProfile.bot.botTool("app_worker_default", { engine: "codex" }, "coordinator")).rejects.toThrow(/folder missing/i);
    expect(hasSavedWorkerRoute(roProfile.settingsFile)).toBe(false);

    // 4b. Store readOnly (corrupt chat.json -> bot.readOnly === true) refused
    const roStore = makeBot();
    Object.defineProperty(roStore.bot, "readOnly", { value: true });
    await expect(roStore.bot.botTool("app_worker_default", { engine: "codex" }, "coordinator")).rejects.toThrow(/read-only/i);
    expect(hasSavedWorkerRoute(roStore.settingsFile)).toBe(false);

    // 5. Tab-bound bot refused
    const tab = makeBot({ profile: { tab: fake<NonNullable<BotProfile["tab"]>>({ owner: "b", tabId: "t1" }) } });
    await expect(tab.bot.botTool("app_worker_default", { engine: "codex" }, "coordinator")).rejects.toThrow(/tab/i);
    expect(hasSavedWorkerRoute(tab.settingsFile)).toBe(false);

    // 6. Ephemeral /discuss room refused
    const eph = makeBot({ profile: { ephemeral: true } });
    await expect(eph.bot.botTool("app_worker_default", { engine: "codex" }, "coordinator")).rejects.toThrow(/ephemeral/i);
    expect(hasSavedWorkerRoute(eph.settingsFile)).toBe(false);

    // 7. Write failure emits 0 dividers
    const failWrite = makeBot();
    failWrite.bot.store.saveSetting = () => { throw new Error("disk full"); };
    await expect(failWrite.bot.botTool("app_worker_default", { engine: "codex" }, "coordinator")).rejects.toThrow(/disk full/i);
    expect(failWrite.bot.records.filter(r => r.role === "divider")).toHaveLength(0);

    // 8. Sub-bot only writes its own bot.json, never parent's
    const parent = makeBot();
    const sub = makeBot({ profile: { parent: parent.profile.id, id: "22222222-2222-4222-8222-222222222222" } });
    await sub.bot.botTool("app_worker_default", { engine: "agy" }, "coordinator");
    expect(sub.bot.settingsView().workerRoute).toEqual({ engine: "agy", model: null, effort: null });
    expect(parent.bot.settingsView().workerRoute).toBeUndefined();
  });

  it("rejects every invalid input fail-closed without writing bot.json (including CS-10 boundary)", async () => {
    const { bot, settingsFile } = makeBot();
    const badInputs: Record<string, unknown>[] = [
      {},
      { clear: false },
      { clear: true, engine: "codex" },
      { clear: true, model: "gpt-6" },
      { engine: "codex", botId: "other-bot" },
      { engine: "codex", unknown: 1 },
      { engine: "openai" },
      { engine: "" },
      { engine: "codex", effort: "max" },
      { engine: "agy", effort: "max" },
      { engine: "claude", effort: "ultra" },
      { engine: "codex", model: "" },
      { engine: "codex", model: "a".repeat(201) },
      { engine: "codex", model: "gpt-6\nrm -rf" },
      { engine: "codex", model: "gpt-6\x00" },
      { engine: "codex", model: "gpt 6" },
    ];
    for (const input of badInputs) {
      await expect(bot.botTool("app_worker_default", input, "coordinator")).rejects.toThrow();
    }
    await expect(bot.botTool("app_worker_default", null as never, "coordinator")).rejects.toThrow();
    expect(hasSavedWorkerRoute(settingsFile)).toBe(false);
    expect(bot.records.filter(r => r.role === "divider")).toHaveLength(0);

    // Valid claude max effort and max-length (200 chars) model id (CS-10)
    const maxModel = "claude-" + "x".repeat(193);
    expect(maxModel.length).toBe(200);
    const ok = await bot.botTool("app_worker_default", { engine: "claude", model: maxModel, effort: "max" }, "coordinator") as WorkerDefaultReceipt;
    expect(ok.after).toEqual({ engine: "claude", model: maxModel, effort: "max" });
  });
});
