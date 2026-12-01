import { ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AgyAcpHead } from "../../src/core/agent/agy-acp-head";
import { CodexHead } from "../../src/core/agent/codex";
import { ClaudeHead, headArguments } from "../../src/core/agent/head";
import { ClaudeWorkerAdapter } from "../../src/core/agent/claude-workers";
import * as killTree from "../../src/core/process/kill-tree";
import { PosixGroupAdapter } from "../../src/core/process/tree";
import { saveProjectRow } from "../../src/core/projects";
import { Core } from "../../src/core/server";
import { writeSettings } from "../../src/core/settings";
import { Layout } from "../../src/core/store/workspace";
import { WorkerCore, WorkerLedger, type WorkerLedgerRecord } from "../../src/core/worker-core";
import type { ResolvedStep } from "../../src/core/pipeline-runner/spec";
import { tempDir } from "../helpers";
import { deferred } from "../kernel-driver";

const data = new Set<Core>();
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of data) await core.shutdown();
  data.clear();
});

const model = "sonnet";
const spec = { version: 1, steps: [{ id: "inspect", model: `claude:${model}`, task: "Inspect the workspace" }] };
const step: ResolvedStep = {
  id: "inspect", engine: "claude", model, effort: null, task: "Inspect the workspace", needs: [], access: "read",
};

function fixture(bypassPermissions = true) {
  const dataDir = tempDir("pipeline-app");
  const folder = tempDir("pipeline-workspace");
  const id = randomUUID().toUpperCase();
  saveProjectRow(dataDir, { id, name: "Pipeline project", folder, avatar: "triangle" });
  writeSettings(Layout.settings(dataDir), { agyBypassPermissions: bypassPermissions });
  const agyConfig: NonNullable<ConstructorParameters<typeof Core>[0]["agyConfig"]> = (_profile, config) => ({
    ...config, command: "test-only", transport: "acp", acpHome: join(dataDir, "acp"),
  });
  const core = new Core({
    dataDir, deferStartup: true, routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0,
    headConfig: (profile, session) => ({
      command: "test-only", cwd: profile.folder, sessionId: session.sessionId, resume: session.resume,
      allowedTools: ["Bash"], autoMode: true, bypassPermissions, pluginDirs: ["/example/plugin"],
      engineLayer: true, externalMcp: { external: { command: "test-only" } },
    }),
    engineModels: async () => ({
      status: "ready", models: [{ id: model, name: "Sonnet", isDefault: true, efforts: null }], source: "test", message: "",
    }),
    agyConfig, codexConfig: (profile, session, threads) => ({
      command: "test-only", cwd: profile.folder, sessionId: session.sessionId, resume: session.resume,
      instructions: "", workerInstructions: null, threads,
      autoMode: true, bypassPermissions: true, writableRoots: ["/outside"], skillRoots: ["/plugin/skills"],
      browser: async () => null,
    }), emit() {},
  });
  data.add(core);
  core.pipelines.activate();
  const bot = core.bots.get(id)!;
  const preflight = async () => {
    const result = await core.pipelines.tool(id, "app_pipeline_preflight", { spec }, () => true) as { pipeline_id: string };
    return { pipeline_id: result.pipeline_id };
  };
  const showCard = async (args: Awaited<ReturnType<typeof preflight>>) => {
    await core.pipelines.tool(id, "app_pipeline_run", args, () => true);
    const card = bot.lines().findLast(line => line.choices?.[0]?.label === "Run pipeline");
    expect(card?.choices?.map(choice => choice.label)).toEqual(["Run pipeline", "Decline"]);
    return card!.id;
  };
  return { core, bot, dataDir, folder, id, preflight, showCard };
}

it("declines through the real appNotice choice and leaves the worker unstarted", async () => {
  const { core, bot, id, preflight, showCard } = fixture();
  const worker = vi.spyOn(bot.workers, "pipelineWorker").mockImplementation(() => { throw new Error("Unexpected pipeline worker"); });
  const args = await preflight();
  expect(bot.choose(await showCard(args), 1)).toEqual({ accepted: true });
  expect(await core.pipelines.tool(id, "app_pipeline_status", args, () => true)).toMatchObject({ state: "denied" });
  expect(worker).not.toHaveBeenCalled();
});

it("starts cancellation while the owner is still registered and stops the running worker on removal", async () => {
  const { core, bot, id, preflight, showCard } = fixture();
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const stop = vi.fn(() => ({ cleaned: true }));
  vi.spyOn(bot.workers, "pipelineWorker").mockImplementation((_step, workerId, _cwd, _directory, projected) =>
    new WorkerCore({
      store: { load: () => [], save: () => {} }, port: { ack: "none", deliver: () => "taken" }, sink: { item: () => {} },
      newId: () => workerId, ownerSessionId: () => workerId, projected, log: () => {},
      adapters: [{ engine: "claude", kind: "claude-process", steersRunning: false, start: () => started(),
        stop, answer: () => {}, recover: () => ({ state: "clean" }), close: async () => {} }],
    }));
  const args = await preflight();
  expect(bot.choose(await showCard(args), 0)).toEqual({ accepted: true });
  await running;
  expect(await core.pipelines.tool(id, "app_pipeline_status", args, () => true)).toMatchObject({ state: "running" });

  const cancelOwner = core.pipelines.cancelOwner.bind(core.pipelines);
  vi.spyOn(core.pipelines, "cancelOwner").mockImplementation(owner => {
    expect(core.bots.get(owner)).toBe(bot);
    return cancelOwner(owner);
  });
  expect(await core.removeBot(id, { quiet: true })).toEqual({ removed: true });
  expect(stop).toHaveBeenCalledTimes(1);
  expect(await core.pipelines.tool(id, "app_pipeline_status", args, () => true)).toMatchObject({ state: "cancelled" });
});

it("admits only active coordinator calls from ordinary turns", async () => {
  const { core, bot, id } = fixture();
  const route = vi.spyOn(core.pipelines, "tool").mockResolvedValue("admitted");
  const turn = bot.newTurn("user", "Run a pipeline", null);
  bot.turn = turn;
  const call = () => bot.workers.botTool("app_pipeline_status", {});
  expect(await call()).toBe("admitted");
  expect(route).toHaveBeenCalledWith(id, "app_pipeline_status", {}, expect.any(Function), turn.id);

  const refused = async () => { await expect(call()).rejects.toThrow("active coordinator"); };
  try {
    await expect(bot.workers.botTool("app_pipeline_status", {}, "worker")).rejects.toThrow("active coordinator");
    turn.plugin = "plugin";
    await refused();
    delete turn.plugin;
    turn.guest = true;
    await refused();
    delete turn.guest;
    turn.origin = "tidy";
    await refused();
    turn.origin = "user";
    bot.shuttingDown = true;
    await refused();
    expect(route).toHaveBeenCalledTimes(1);
  } finally {
    bot.turn = null;
    bot.shuttingDown = false;
  }
});

it.each([{ plugin: "test-plugin" }, { ephemeral: true }])("refuses pipeline ownership for %j", async flags => {
  const { bot, preflight } = fixture();
  Object.assign(bot.profile, flags);
  try { await expect(preflight()).rejects.toThrow("pipeline owner is unavailable"); }
  finally { delete bot.profile.plugin; delete bot.profile.ephemeral; }
});

function ledgerRecord(id: string, patch: Partial<WorkerLedgerRecord> = {}): WorkerLedgerRecord {
  return {
    v: 3, id, ownerSessionId: id, engine: "claude", adapter: "claude-process", name: "inspect", instructions: step.task,
    type: null, run: 1, status: "done", conversationId: id, processes: [], createdAt: 1, runStartedAt: 1, endedAt: 2,
    report: { state: "acknowledged", text: "Complete", status: "done", attempts: 0 }, engineData: {}, ...patch,
  };
}

it("loads only a single ledger record bound to the pipeline worker, owner and adapter", async () => {
  const { bot, folder, dataDir } = fixture();
  const id = randomUUID();
  const directory = join(dataDir, id);
  const ledger = new WorkerLedger(join(directory, "worker-ledger.json"));
  const open = () => bot.workers.pipelineWorker(step, id, folder, directory, () => {}, () => {});
  ledger.save([ledgerRecord(id)]);
  const valid = open();
  expect(valid.get(id)?.status).toBe("done");
  await valid.close();
  for (const rows of [
    [ledgerRecord("other")], [ledgerRecord(id, { ownerSessionId: "other" })],
    [ledgerRecord(id, { engine: "codex" })], [ledgerRecord(id, { adapter: "codex-thread" })],
    [ledgerRecord(id), ledgerRecord(id)],
  ]) {
    ledger.save(rows);
    expect(open).toThrow("ledger identity mismatch");
  }
});

it("denies a native worker permission request on the same run", async () => {
  const { bot, dataDir, folder } = fixture();
  const id = randomUUID();
  const input = { command: "true" };
  vi.spyOn(ClaudeWorkerAdapter.prototype, "start").mockImplementation((_record, _words, run) =>
    run.emit({ type: "permission", nativeId: "test-permission", tool: "Bash", summary: "test command", input }));
  const answer = vi.spyOn(ClaudeWorkerAdapter.prototype, "answer").mockImplementation(() => {});
  const worker = bot.workers.pipelineWorker(step, id, folder, join(dataDir, id), () => {}, () => {});
  try {
    await worker.handoff("claude-process", { model, task: step.task });
    expect(answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id, run: 1 }), "test-permission", false,
      input, "Outside the approved pipeline tool scope.");
  } finally { await worker.close(); }
});

it("launches Claude pipeline workers with an empty builtin inventory and strict workspace MCP", async () => {
  const { bot, dataDir, folder } = fixture();
  const id = randomUUID();
  let args: string[] = [];
  const start = vi.spyOn(ClaudeHead.prototype, "start").mockImplementation(function (this: ClaudeHead) {
    args = headArguments(this.config);
    expect(this.config.appMcp?.tools.map(tool => tool.name)).toEqual(["app_read"]);
  });
  vi.spyOn(ClaudeHead.prototype, "send").mockImplementation(() => {});
  const worker = bot.workers.pipelineWorker(step, id, folder, join(dataDir, id), () => {}, () => {});
  try {
    await worker.handoff("claude-process", { model, task: step.task });
    expect(start).toHaveBeenCalledTimes(1);
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain('{"disableAllHooks":true}');
    expect(args).not.toContain("--plugin-dir");
    expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
    const mcpConfig = JSON.parse(args[args.indexOf("--mcp-config") + 1]!);
    expect(Object.keys(mcpConfig.mcpServers)).toEqual(["botling"]);
  } finally { await worker.close(); }
});

it("launches a Claude write step in bypass mode with ordinary worker tools and the approved workspace", async () => {
  const { bot, dataDir } = fixture(false);
  const workspace = tempDir("pipeline-worktree");
  const id = randomUUID();
  const start = vi.spyOn(ClaudeHead.prototype, "start").mockImplementation(function (this: ClaudeHead) {
    const args = headArguments(this.config);
    expect(this.config).toMatchObject({ cwd: workspace, model });
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
    expect(args).not.toContain("--tools");
    expect(args).not.toContain('{"disableAllHooks":true}');
    expect(args[args.indexOf("--allowedTools") + 1]?.split(",")).toContain("Bash");
    expect(args[args.indexOf("--disallowedTools") + 1]?.split(",")).toContain("Agent");
  });
  vi.spyOn(ClaudeHead.prototype, "send").mockImplementation(() => {});
  const worker = bot.workers.pipelineWorker({ ...step, access: "write" }, id, workspace, join(dataDir, id), () => {}, () => {});
  try {
    await worker.handoff("claude-process", { model, task: step.task });
    expect(start).toHaveBeenCalledTimes(1);
  } finally { await worker.close(); }
});

it.each([
  { access: "read", full: false },
  { access: "write", full: true },
] as const)("launches Antigravity $access steps with the matching worker permission policy", async ({ access, full }) => {
  const { bot, dataDir } = fixture(!full);
  const workspace = tempDir("pipeline-worktree");
  const id = randomUUID();
  const agyStep = { ...step, engine: "agy", model: "gemini-4-neon-high", access } as const;
  const start = vi.spyOn(AgyAcpHead.prototype, "start").mockImplementation(function (this: AgyAcpHead) {
    expect(this.config).toMatchObject({
      worker: true, cwd: workspace, model: agyStep.model, bypassPermissions: full, pipelineReadOnly: !full,
    });
  });
  vi.spyOn(AgyAcpHead.prototype, "send").mockImplementation(() => {});
  const worker = bot.workers.pipelineWorker(agyStep, id, workspace, join(dataDir, id), () => {}, () => {});
  try {
    await worker.handoff("agy-acp", { model: agyStep.model, task: agyStep.task });
    expect(start).toHaveBeenCalledTimes(1);
  } finally { await worker.close(); }
});

it.each([
  { failure: "exit", code: 17, signal: null, phase: "turn", reason: "Codex exited (code 17, signal none) before a result." },
  { failure: "signal", code: null, signal: "SIGTERM", phase: "turn", reason: "Codex exited (code none, signal SIGTERM) before a result." },
  { failure: "config", code: null, signal: "SIGTERM", phase: "startup", reason: "Codex could not read its configuration (config/read)." },
  { failure: "launch", code: null, signal: null, phase: "startup", reason: "Codex could not launch its app-server." },
  { failure: "turn", code: 0, signal: null, phase: "turn", reason: "Codex Workflow turn failed." },
] as const)("reports a Codex pipeline failure safely ($reason)", async ({ failure, code, signal, phase, reason }) => {
  const { bot, core, dataDir, folder } = fixture();
  const id = randomUUID();
  const pid = 2 ** 22 + 12345;
  let running = true;
  vi.spyOn(killTree, "processStartTime").mockImplementation(requested => requested === pid && running ? "fixture-start" : null);
  vi.spyOn(killTree, "groupAlive").mockReturnValue(false);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdio: ChildProcessWithoutNullStreams["stdio"] = [stdin, stdout, stderr, null, null];
  const child: ChildProcessWithoutNullStreams = Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio });
  vi.spyOn(PosixGroupAdapter.prototype, "spawn").mockReturnValue({
    pid, child, terminate: async () => ({ killed: [], forced: false }),
  });
  const requests = new Map<string, number>();
  stdin.on("data", chunk => {
    const { method, id } = JSON.parse(String(chunk));
    requests.set(method, id);
  });
  const reply = (method: string, payload: object) => {
    const request = requests.get(method);
    expect(request).toBeTypeOf("number");
    stdout.write(JSON.stringify({ id: request, ...payload }) + "\n");
  };
  const log = vi.spyOn(core, "log");
  const settled = deferred<WorkerLedgerRecord>();
  const codexStep = { ...step, engine: "codex", model: "gpt-6.2", access: failure === "exit" ? "write" : "read" } as const;
  const start = CodexHead.prototype.start;
  vi.spyOn(CodexHead.prototype, "start").mockImplementation(function (this: CodexHead) {
    expect(this.config).toMatchObject({
      pipelineAccess: codexStep.access, autoMode: false, bypassPermissions: false,
      writableRoots: [], skillRoots: [], browser: undefined,
    });
    if (failure === "exit") {
      // Simulate a head forwarding stderr so this tests the wrapper's independent filter.
      const onExit = this["handlers"].onExit;
      this["handlers"].onExit = exit => onExit({ ...exit, stderr: "private-forwarded-value" });
    }
    start.call(this);
  });
  const worker = bot.workers.pipelineWorker(codexStep, id, folder, join(dataDir, id), record => {
    if (record.status === "failed" && !record.cleanup) settled.resolve(record);
  }, () => {});
  try {
    await worker.handoff("codex-thread", { model: codexStep.model, task: codexStep.task });
    stderr.write("private-stderr-value");
    running = false;
    if (failure === "launch") {
      child.emit("error", new Error("spawn /private/x ENOENT"));
    } else {
      reply("initialize", { result: {} });
      if (failure === "config") {
        reply("config/read", { error: { code: -32603, message: "private-config-value" } });
      } else {
        reply("config/read", { result: { config: {} } });
        reply("thread/start", { result: { thread: { id: "pipeline-thread" } } });
        expect(requests.has("turn/start")).toBe(true);
        if (failure === "turn") reply("turn/start", { error: { code: -32603, message: "private-turn-value" } });
      }
      child.emit("close", code, signal);
    }
    const report = (await settled.promise).report;
    expect(report.text).toBe(reason);
    if (failure !== "turn") {
      expect(log).toHaveBeenCalledWith(expect.stringContaining(
        `Codex pipeline worker exited: pid=${pid} phase=${phase} code=${code ?? "none"} signal=${signal ?? "none"}`,
      ));
    }
    expect(JSON.stringify([log.mock.calls, report])).not.toMatch(/private-(config|stderr|turn|forwarded)-value|spawn \/private\/x ENOENT/);
  } finally { await worker.close(); }
});

it("requires Claude session confirmation on resume and accepts other adapter records", () => {
  const { bot, id } = fixture();
  expect(bot.workers.pipelineCanResume(ledgerRecord(id))).toBe(false);
  expect(bot.workers.pipelineCanResume(ledgerRecord(id, { engineData: { sessionStarted: false } }))).toBe(false);
  expect(bot.workers.pipelineCanResume(ledgerRecord(id, { engineData: { sessionStarted: true } }))).toBe(true);
  expect(bot.workers.pipelineCanResume(ledgerRecord(id, { engine: "codex", adapter: "codex-thread" }))).toBe(true);
});
