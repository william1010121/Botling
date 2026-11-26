import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as realDelay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { T3ClaudeHead } from "../../src/core/agent/t3-bridge/claude-head";
import { claudeWorkerTerminal } from "../../src/core/agent/t3-bridge/claude-sdk-mcp";
import * as t3Loader from "../../src/core/agent/t3-bridge/loader";
import { T3BridgeRuntime } from "../../src/core/agent/t3-bridge/runtime";
import type { ClaudeSdkPermissionContext, ClaudeSdkUserMessage } from "../../vendor/t3/t3-providers";
import { UnifiedMcpAggregator, type ExternalMcpProxyPoolOptions } from "../../src/core/agent/mcp-aggregator";
import { CLI_LINE_TOO_LONG } from "../../src/core/agent/runner";
import { canonicalExternalMcpHash, resolveActiveExternalMcp } from "../../src/core/agent/external-mcp";
import { pluginMcpServers } from "../../src/core/agent/engine-layer";
import { headArguments, POLICY_INIT_TIMEOUT_MS, type HeadConfig, type HeadExit } from "../../src/core/agent/head";
import { Bot } from "../../src/core/bot";
import { botPrompts } from "../../src/core/prompts";
import { ProcessLedger } from "../../src/core/process/ledger";
import * as processTree from "../../src/core/process/tree";
import { mainProfile } from "../../src/core/store/workspace";
import type { Event } from "../../src/contract";
import type { StreamItem } from "../../src/core/agent/stream";
import { CoreHarness, MAIN } from "../core-harness";
import { alive, tempDir, until } from "../helpers";

const fixture = join(__dirname, "../fixtures/t3-claude-wire.mjs");

async function start(mode: string, permissionMode: "acceptEdits" | "auto" | "bypassPermissions" = "acceptEdits",
  options: { config?: Partial<HeadConfig>; poolOptions?: ExternalMcpProxyPoolOptions; v2?: boolean; image?: boolean } = {}) {
  const aggregator = new UnifiedMcpAggregator({ poolOptions: options.poolOptions });
  await aggregator.start();
  const cwd = tempDir("t3-claude-wire");
  const runtime = options.v2 ? new T3BridgeRuntime({ stateDir: join(cwd, "t3") }) : undefined;
  mkdirSync(join(cwd, "spec"));
  mkdirSync(join(cwd, "site-tools"));
  const id = randomUUID(), messageId = randomUUID();
  const items: StreamItem[] = [];
  const calls: string[] = [];
  let pid = -1;
  let exit: HeadExit | undefined;
  const config: HeadConfig = {
    command: process.execPath, prefixArgs: [fixture],
    env: { T3_CLAUDE_TEST_MODE: mode, T3_CLAUDE_TEST_PERMISSION_MODE: permissionMode }, cwd, sessionId: id, resume: false, engineLayer: true,
    autoMode: permissionMode === "auto", bypassPermissions: permissionMode === "bypassPermissions",
    allowedTools: [], model: "haiku", agentGuard: "Botling workers only", specGuard: { writers: [] },
    siteToolsGuard: { folder: join(cwd, "site-tools") },
    appMcp: { server: "botling", tools: [
      { name: "app_notify_owner", description: "Report to the owner.", inputSchema: { type: "object" } },
      { name: "app_handoff", description: "Coordinator only.", inputSchema: { type: "object" } },
    ] },
    ...options.config,
  };
  const head = new T3ClaudeHead(config, {
    onItem(item) {
      items.push(item);
      if (item.kind !== "permission" || ["hold", "swap-wire", "mcp-result", "v2-steer-race", "sdk-approval-projection", "native-approval-projection"].includes(mode)) return;
      head.answer(item.requestId, mode === "late-native", item.input, "Test denial.");
    },
    onExit(value) { exit = value; },
    onProcessStarted(value) { pid = value; },
    async onAppTool(name) { calls.push(name); return "worker tool ok"; },
  }, {
    ensureMcpAggregator: async () => aggregator,
    ...(runtime ? { ensureT3Runtime: () => runtime } : {}),
  }, true);
  const image = join(cwd, "test.png");
  if (options.image) writeFileSync(image, "fixture image bytes", { flag: "wx" });
  head.start();
  head.send("native wire", messageId, options.image ? [image] : [], { now: true });
  return {
    head, config, id, messageId, items, calls, cwd, get pid() { return pid; }, get exit() { return exit; },
    async close() { try { await head.terminate(); } finally { await Promise.all([aggregator.close(), runtime?.dispose()]); } },
  };
}

it.each([false, true])("opens, offers and controls formal Claude without a host SDK query (resume: %s)", async resume => {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  const provider = await t3Loader.loadT3Providers();
  const hostOpen = vi.fn(() => { throw new Error("The host must not open a formal SDK query."); });
  const Effect = provider.Effect as Record<string, (...args: any[]) => any>;
  const nativeEvents: string[] = [];
  const loader = vi.spyOn(t3Loader, "loadT3Providers").mockResolvedValue({
    ...provider, openClaudeSdkQuery: hostOpen,
    ProviderEventLoggers: {
      ...provider.ProviderEventLoggers,
      NoOpProviderEventLoggers: { native: {
        write: (record: { event?: { payload?: { type?: string } } }) => Effect.sync(() => {
          const kind = record.event?.payload?.type;
          if (kind) nativeEvents.push(kind);
        }),
      } },
    },
  });
  try {
    const run = await start("native-runner", "acceptEdits", {
      v2: true, image: true, config: { harmless: true, resume, effort: "low", env: { T3_CLAUDE_TEST_MODE: "native-runner" } },
    });
    try {
      await until(() => run.exit || run.items.some(item => item.kind === "result"), { what: "formal Claude result" });
      expect(hostOpen).not.toHaveBeenCalled();
      expect(run.exit).toBeUndefined();
      expect(run.items.filter(item => item.kind === "result")).toEqual([
        expect.objectContaining({ text: "native runner result" }),
      ]);
      const { pid } = run;
      expect(await run.head.applySettings({ model: "sonnet" })).toBe(true);
      expect(await run.head.applySettings({ model: null })).toBe(false);
      run.head.allow(["Read"]);
      await until(() => nativeEvents.includes("query.apply_flag_settings"), { what: "acknowledged native flag request" });
      expect(readFileSync(join(run.cwd, "native-controls"), "utf8").trim().split("\n").map(line => JSON.parse(line)))
        .toEqual([expect.objectContaining({ subtype: "set_model", model: "sonnet" }),
          expect.objectContaining({ subtype: "apply_flag_settings" })]);
      expect(readFileSync(join(run.cwd, "native-launch"), "utf8")).toBe(JSON.stringify({
        ...(resume ? { resumed: run.id } : {}), sessionId: run.id, model: "haiku", effort: "low",
      }) + "\n");
      expect(readFileSync(join(run.cwd, "native-initialize"), "utf8")).toBe("initialize\n");
      expect(JSON.parse(readFileSync(join(run.cwd, "native-prompts"), "utf8"))).toMatchObject({
        uuid: run.messageId, priority: "now", message: { content: [
          { type: "text", text: "native wire" },
          { type: "image", source: { type: "base64", media_type: "image/png",
            data: Buffer.from("fixture image bytes").toString("base64") } },
        ] },
      });
      await run.head.terminate();
      expect(alive(pid)).toBe(false);
      expect(nativeEvents.filter(event => event.startsWith("query.") || event === "prompt.offer")).toEqual([
        "query.open", "prompt.offer", "query.set_model", "query.apply_flag_settings", "query.close",
      ]);
      expect(nativeEvents.filter(event => event === "result")).toHaveLength(1);
    } finally { await run.close(); }
  } finally {
    loader.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("projects only legitimate command lifecycle events from the formal Claude runner", async () => {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  const run = await start("native-runner-lifecycle", "acceptEdits", { v2: true, config: {
    harmless: true, env: { T3_CLAUDE_TEST_MODE: "native-runner-lifecycle" },
  } });
  try {
    await until(() => run.items.some(item => item.kind === "result"), { what: "result after foreign and duplicate lifecycle frames" });
    expect(run.items.filter(item => item.kind === "command")).toEqual([
      { kind: "command", id: run.messageId, state: "started" },
      { kind: "command", id: run.messageId, state: "completed" },
    ]);
  } finally { await run.close(); vi.unstubAllEnvs(); }
});

it("keeps a consumed lifecycle UUID out of the formal queue on replay", async () => {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  const run = await start("native-runner-lifecycle-replay", "acceptEdits", { v2: true });
  const commands = () => run.items.filter(item => item.kind === "command");
  const queued = { kind: "command", id: run.messageId, state: "queued" };
  try {
    await until(() => commands().some(item => item.state === "queued"), { what: "queued projected before UUID replay" });
    expect(await run.head.applySettings({ model: "sonnet" })).toBe(true);
    await until(() => run.items.some(item => item.kind === "delta" && item.text === "replay received"),
      { what: "projection reached the frame following the replays" });
    expect(commands()).toEqual([queued]);

    expect(await run.head.applySettings({ model: "haiku" })).toBe(true);
    await until(() => run.items.some(item => item.kind === "result" && item.text === "fresh lifecycle result"),
      { what: "fresh UUID started and completed" });
    expect(commands()).toEqual([
      queued,
      { kind: "command", id: run.messageId, state: "started" },
      { kind: "command", id: run.messageId, state: "completed" },
    ]);
  } finally { await run.close(); vi.unstubAllEnvs(); }
});

it("does not project lifecycle after a foreign session revoked native authority", async () => {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  const mode = "native-runner-revoked";
  const run = await start(mode, "acceptEdits", { v2: true, config: { harmless: true, env: { T3_CLAUDE_TEST_MODE: mode } } });
  try {
    const result = await until(() => run.items.find(item => item.kind === "result"), { what: "valid session result after revoked lifecycle" });
    expect(result).toMatchObject({ [claudeWorkerTerminal]: false });
    expect(run.items.filter(item => item.kind === "command")).toEqual([]);
  } finally { await run.close(); vi.unstubAllEnvs(); }
});

it("drops lifecycle from a retiring query before the next native generation starts", async () => {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  const mode = "native-runner-retired";
  const run = await start(mode, "acceptEdits", { v2: true, config: { env: { T3_CLAUDE_TEST_MODE: mode } } });
  try {
    await until(() => run.items.some(item => item.kind === "command" && item.state === "queued"), { what: "original command queued" });
    const oldPid = run.pid;
    run.head.interrupt();
    run.config.env!.T3_CLAUDE_TEST_MODE = "native-runner-replay-replacement";
    const next = randomUUID();
    run.head.send("new generation", next);
    await until(() => run.items.some(item => item.kind === "result" && item.text === "native runner result"),
      { what: "replacement generation finished" });
    expect(alive(oldPid)).toBe(false);
    expect(run.pid).not.toBe(oldPid);
    expect(run.items.filter(item => item.kind === "command")).toEqual([
      { kind: "command", id: run.messageId, state: "queued" },
      { kind: "command", id: run.messageId, state: "cancelled" },
      { kind: "command", id: next, state: "started" },
      { kind: "command", id: next, state: "completed" },
    ]);
    expect(run.items.filter(item => item.kind === "result")).toEqual([
      expect.objectContaining({ text: "native runner result" }),
    ]);
  } finally { await run.close(); vi.unstubAllEnvs(); }
});

it("rejects mixed registration modes before spawning or offering", async () => {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  const original = T3BridgeRuntime.prototype.openClaudeSession;
  const runtimeSpy = vi.spyOn(T3BridgeRuntime.prototype, "openClaudeSession").mockImplementation(function (this: T3BridgeRuntime, input) {
    if (!input.native) return original.call(this, input);
    const native = input.native;
    return original.call(this, { ...input, native: { ...native, options: () => ({ ...native.options(), mcpServers: {} }) } });
  });
  const mode = "native-runner-sdk";
  const run = await start(mode, "acceptEdits", { v2: true, config: { env: { T3_CLAUDE_TEST_MODE: mode } } });
  try {
    await run.head.exited;
    expect(run.exit).toMatchObject({ setupFailed: true });
    expect(run.pid).toBe(-1);
    expect(existsSync(join(run.cwd, "native-launch"))).toBe(false);
  } finally { await run.close(); runtimeSpy.mockRestore(); vi.unstubAllEnvs(); }
});

it.each(["hold-init", "reject-init", "reject-registration", "wrong-init", "foreign-before-offer", "pending", "wrong-source"] as const)(
  "keeps the first prompt out of a blocked native runner (%s)", async blocked => {
    vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
    const mode = `native-runner-${blocked}`;
    const run = await start(mode, "acceptEdits", { v2: true, config: {
      harmless: blocked === "reject-registration", env: { T3_CLAUDE_TEST_MODE: mode },
    } });
    try {
      await until(() => existsSync(join(run.cwd, "native-initialize")), { what: "native initialize request received" });
      const { pid } = run;
      if (blocked === "hold-init") {
        run.head.interrupt();
        await until(() => run.head.pid === -1, { what: "stopped generation released" });
        expect(alive(pid)).toBe(false);
        expect(existsSync(join(run.cwd, "native-prompts"))).toBe(false);
        run.config.env!.T3_CLAUDE_TEST_MODE = "native-runner-sdk";
        const next = randomUUID();
        run.head.send("next after first-prompt Stop", next);
        await until(() => run.items.some(item => item.kind === "result"), { what: "new generation result" });
        expect(run.pid).not.toBe(pid);
        expect(run.items).toContainEqual({ kind: "command", id: run.messageId, state: "cancelled" });
        expect(JSON.parse(readFileSync(join(run.cwd, "native-prompts"), "utf8"))).toMatchObject({ uuid: next });
        expect(readFileSync(join(run.cwd, "native-launch"), "utf8").trim().split("\n")).toHaveLength(2);
      } else {
        await run.head.exited;
        expect(run.exit).toMatchObject({ setupFailed: true });
        expect(existsSync(join(run.cwd, "native-prompts"))).toBe(false);
        expect(alive(pid)).toBe(false);
        expect(readFileSync(join(run.cwd, "native-launch"), "utf8").trim().split("\n")).toHaveLength(1);
      }
    } finally { await run.close(); vi.unstubAllEnvs(); }
  },
);

it("times out initial SDK setup without offering the first prompt", async () => {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const mode = "native-runner-hold-init";
  const run = await start(mode, "acceptEdits", { v2: true });
  try {
    const initialize = join(run.cwd, "native-initialize");
    const deadline = Date.now() + 3_000;
    while (!existsSync(initialize) && Date.now() < deadline) await realDelay(10);
    expect(existsSync(initialize)).toBe(true);
    const { pid } = run;
    await vi.advanceTimersByTimeAsync(POLICY_INIT_TIMEOUT_MS);
    vi.useRealTimers();
    await run.head.exited;
    expect(run.exit).toMatchObject({ setupFailed: true });
    expect(alive(pid)).toBe(false);
    expect(existsSync(join(run.cwd, "native-prompts"))).toBe(false);
  } finally { vi.useRealTimers(); await run.close(); vi.unstubAllEnvs(); }
});

it.each(["missing-version", "unsupported", "unsupported-no-mcp", "wrong-envelope", "other-control", "replay"])(
  "refuses an unverified native CLI version before the first offer (%s)", async kind => {
    vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
    const provider = await t3Loader.loadT3Providers();
    const hostOpen = vi.fn(provider.openClaudeSdkQuery);
    const loader = vi.spyOn(t3Loader, "loadT3Providers").mockResolvedValue({ ...provider, openClaudeSdkQuery: hostOpen });
    const mode = `native-runner-compat-${kind}`;
    const run = await start(mode, "acceptEdits", { v2: true, config: {
      harmless: kind.endsWith("-no-mcp"), env: { T3_CLAUDE_TEST_MODE: mode },
    } });
    try {
      const prompts = join(run.cwd, "native-prompts");
      await until(() => run.exit || existsSync(prompts), { what: "version refusal or an unexpected prompt" });
      expect(existsSync(prompts)).toBe(false);
      expect(run.exit).toMatchObject({ setupFailed: true, stderr: expect.stringContaining("2.1.330") });
      expect(run.pid).toBeGreaterThan(0);
      expect(alive(run.pid)).toBe(false);
      expect(run.head.gone()).toBe(true);
      expect(hostOpen).not.toHaveBeenCalled();
      expect(readFileSync(join(run.cwd, "native-launch"), "utf8").trim().split("\n")).toHaveLength(1);
    } finally { await run.close(); loader.mockRestore(); vi.unstubAllEnvs(); }
  },
);

it.each([false, true])("rejects an initialize ACK for the wrong request (retired query: %s)", async retired => {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  if (!retired) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const run = await start(retired ? "native-runner-retired" : "native-runner-compat-wrong-id", "acceptEdits", { v2: true });
  try {
    let retiredPid: number | undefined;
    if (retired) {
      await until(() => run.items.some(item => item.kind === "command" && item.state === "queued"), { what: "original query ACK and prompt" });
      retiredPid = run.pid;
      run.head.interrupt();
      await until(() => run.head.pid === -1, { what: "retired query gone before replacement" });
      expect(alive(retiredPid)).toBe(false);
      run.config.env!.T3_CLAUDE_TEST_MODE = "native-runner-compat-old-id";
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      run.head.send("replacement prompt must stay off wire", randomUUID());
    }
    const witness = join(run.cwd, "unmatched-init-ack");
    const deadline = Date.now() + 3_000;
    while (!existsSync(witness) && Date.now() < deadline) await realDelay(10);
    expect(existsSync(witness)).toBe(true);
    if (retired) expect(readFileSync(witness, "utf8")).toBe(readFileSync(join(run.cwd, "retired-init-id"), "utf8"));
    expect(run.pid).toBeGreaterThan(0);
    expect(run.pid).not.toBe(retiredPid);
    expect(run.exit).toBeUndefined();
    await vi.advanceTimersByTimeAsync(POLICY_INIT_TIMEOUT_MS);
    vi.useRealTimers();
    await run.head.exited;
    expect(run.exit).toMatchObject({ setupFailed: true });
    expect(alive(run.pid)).toBe(false);
    expect(run.head.gone()).toBe(true);
    const prompts = join(run.cwd, "native-prompts");
    if (retired) {
      expect(readFileSync(prompts, "utf8").trim().split("\n").map(line => JSON.parse(line).uuid)).toEqual([run.messageId]);
    } else expect(existsSync(prompts)).toBe(false);
    expect(readFileSync(join(run.cwd, "native-launch"), "utf8").trim().split("\n")).toHaveLength(retired ? 2 : 1);
  } finally { vi.useRealTimers(); await run.close(); vi.unstubAllEnvs(); }
});

it("rejects a fork argument on a native query before spawning", async () => {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  const run = await start("native-runner", "acceptEdits", { v2: true, config: {
    harmless: true, prefixArgs: [fixture, "--fork-session"], env: { T3_CLAUDE_TEST_MODE: "native-runner" },
  } });
  try {
    const launched = join(run.cwd, "native-launch");
    await until(() => run.exit || existsSync(launched), { what: "native fork refusal or an unexpected launch" });
    expect(run.exit).toMatchObject({ setupFailed: true });
    expect(run.pid).toBe(-1);
    expect(existsSync(launched)).toBe(false);
  } finally { await run.close(); vi.unstubAllEnvs(); }
});

it("keeps explicit fork on the hosted SDK query without a native initialize version", async () => {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  const provider = await t3Loader.loadT3Providers();
  const hostOpen = vi.fn(provider.openClaudeSdkQuery);
  const loader = vi.spyOn(t3Loader, "loadT3Providers").mockResolvedValue({ ...provider, openClaudeSdkQuery: hostOpen });
  const run = await start("compat-hosted-fork", "acceptEdits", { v2: true, config: {
    harmless: true, resume: true, forkSession: true, env: { T3_CLAUDE_TEST_MODE: "compat-hosted-fork" },
  } });
  try {
    await until(() => run.exit || run.items.some(item => item.kind === "result"), { what: "hosted fork result" });
    expect(run.exit).toBeUndefined();
    expect(run.items).toContainEqual(expect.objectContaining({ kind: "result", text: "hosted fork result" }));
    expect(hostOpen).toHaveBeenCalledTimes(1);
  } finally { await run.close(); loader.mockRestore(); vi.unstubAllEnvs(); }
});

it.each([
  ["sdk-approval-projection", "mcp__botling__app_notify_owner", false],
  ["sdk-approval-projection", "mcp__botling__app_notify_owner", true],
  ["native-approval-projection", "Read", false],
  ["native-approval-projection", "Read", true],
] as const)("projects %s approvals in command order for %s (cancel before publish: %s)", async (mode, expectedTool, cancelNext) => {
  const provider = await t3Loader.loadT3Providers();
  let releaseResult!: () => void;
  const holdResult = new Promise<void>(resolve => { releaseResult = resolve; });
  let held = false;
  const withLabel = (args: Record<string, unknown>, label: string) =>
    expectedTool === "Read" ? args.file_path === `${label}.md` : args.label === label;
  let receivedNextApproval = false;
  const nextRequest = new AbortController();
  const Effect = provider.Effect as Record<string, (...args: any[]) => any>;
  const Stream = provider.Stream as Record<string, (...args: any[]) => any>;
  const loader = vi.spyOn(t3Loader, "loadT3Providers").mockResolvedValue({
    ...provider,
    makeClaudeAdapterV2(adapterOptions) {
      const runner = adapterOptions.queryRunner as { open: (request: Record<string, unknown>) => unknown };
      return provider.makeClaudeAdapterV2({
        ...adapterOptions,
        queryRunner: {
          ...runner,
          open(request: Record<string, unknown>) {
            const effect = runner.open(request);
            return Effect.map(effect, (query: Record<string, unknown>) => ({
              ...query,
              messages: Stream.tap(query.messages, (frame: Record<string, unknown>) => Effect.promise(async () => {
                if (frame.result !== "prior approval result") return;
                held = true;
                await holdResult;
              })),
            }));
          },
        },
      });
    },
  });
  // Only alter the callback's signal, on the host's real spawn options.
  const original = T3BridgeRuntime.prototype.openClaudeSession;
  const runtimeSpy = vi.spyOn(T3BridgeRuntime.prototype, "openClaudeSession").mockImplementation(function (this: T3BridgeRuntime, input) {
    if (!input.native) return original.call(this, input);
    const native = input.native;
    return original.call(this, { ...input, native: {
      ...native,
      options() {
        const options = native.options();
        const canUseTool = options.canUseTool;
        if (typeof canUseTool !== "function") throw new Error("The fixture requires native approvals.");
        return { ...options, canUseTool(tool: string, args: Record<string, unknown>, context: ClaudeSdkPermissionContext) {
          if (!withLabel(args, "next")) return canUseTool(tool, args, context);
          receivedNextApproval = true;
          return canUseTool(tool, args, { ...context, signal: AbortSignal.any([context.signal, nextRequest.signal]) });
        } };
      },
    } });
  });
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  const run = await start(mode, "acceptEdits", { v2: true });
  const card = (label: string) => run.items.find((item): item is Extract<StreamItem, { kind: "permission" }> =>
    item.kind === "permission" && item.tool === expectedTool && withLabel(item.input, label));
  try {
    const first = await until(() => card("first"), { what: "prior SDK approval" });
    const nextCommand = randomUUID();
    run.head.send("deferred approval", nextCommand, [], { now: true });
    await until(() => held && receivedNextApproval, { what: "next raw SDK approval while prior result is held" });
    expect(card("next")).toBeUndefined();
    expect(run.items.filter(item => item.kind === "permissionCancelled")).toEqual([
      { kind: "permissionCancelled", requestId: first.requestId },
    ]);
    run.head.answer(first.requestId, true, first.input);
    if (cancelNext) nextRequest.abort();
    releaseResult();
    if (!cancelNext) {
      const next = await until(() => card("next"), { what: "next SDK approval after prior result projection" });
      const priorResult = run.items.findIndex(item => item.kind === "result" && item.text === "prior approval result");
      const nextStart = run.items.findIndex(item => item.kind === "command" && item.state === "started" && item.id === nextCommand);
      expect(priorResult).toBeGreaterThanOrEqual(0);
      expect(nextStart).toBeGreaterThan(priorResult);
      expect(run.items.indexOf(next)).toBeGreaterThan(nextStart);
      run.head.answer(next.requestId, true, next.input);
    }
    await until(() => run.items.some(item => item.kind === "result" && item.text === "next approval result"), {
      what: "next native approval completed",
    });
    expect(run.items.filter(item => item.kind === "permission" && item.tool === expectedTool && withLabel(item.input, "next")))
      .toHaveLength(cancelNext ? 0 : 1);
    expect(run.items.filter(item => item.kind === "command" && item.state === "started" && item.id === nextCommand)).toHaveLength(1);
    expect(run.items.filter(item => item.kind === "permissionCancelled")).toEqual([
      { kind: "permissionCancelled", requestId: first.requestId },
    ]);
    const decisions = readFileSync(join(run.cwd, "approval-decision"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(decisions).toEqual([
      { id: "decision-first", behavior: "deny" },
      { id: "decision-next", behavior: cancelNext ? "deny" : "allow" },
    ]);
    expect(run.exit).toBeUndefined();
  } finally {
    releaseResult();
    try { await run.close(); } finally { runtimeSpy.mockRestore(); loader.mockRestore(); vi.unstubAllEnvs(); }
  }
});

it("rejects the previous raw SDK bearer after the next V2 turn starts", async () => {
  const run = await start("v2-root-authority", "acceptEdits", { v2: true });
  try {
    await until(() => run.exit || run.items.some(item => item.kind === "result" && item.text === "native wire"), { what: "first hosted V2 result" });
    expect(run.exit).toBeUndefined();
    const next = randomUUID();
    run.head.send("next V2 turn", next);
    await until(() => run.exit || run.items.some(item => item.kind === "result" && item.text === "next V2 turn"), { what: "next hosted V2 result" });
    expect(run.exit).toBeUndefined();
    expect(run.items).toContainEqual({ kind: "command", id: next, state: "started" });
    expect(readFileSync(join(run.cwd, "previous-bearer-status"), "utf8")).toBe("401\n");
    expect(run.calls).toEqual(["app_notify_owner", "app_notify_owner"]);
  } finally { await run.close(); }
});

it("refreshes HTTP authority for a steer that the CLI starts from its own queue", async () => {
  const run = await start("v2-deferred-steer", "acceptEdits", { v2: true });
  try {
    await until(() => run.items.some(item => item.kind === "command" && item.id === run.messageId && item.state === "started"),
      { what: "original V2 command start" });
    const steer = randomUUID();
    run.head.send("deferred steer", steer, [], { now: true });
    await until(() => run.exit || run.items.some(item => item.kind === "command" && item.id === steer && item.state === "started"),
      { what: "autonomous deferred command start" });
    expect(await run.head.applySettings({ model: "sonnet" })).toBe(true);
    await until(() => run.exit || run.items.some(item => item.kind === "result" && item.text === "deferred steer"),
      { what: "deferred V2 command uses the new view" });
    expect(run.exit).toBeUndefined();
    expect(run.items.flatMap(item => item.kind === "command" && item.id === steer ? [item.state] : []))
      .toEqual(["queued", "started", "completed"]);
    expect(run.items.filter(item => item.kind === "result").map(item => item.text)).toEqual(["original completed", "deferred steer"]);
    expect(readFileSync(join(run.cwd, "previous-bearer-status"), "utf8")).toBe("401\n");
    expect(readFileSync(join(run.cwd, "input-received"), "utf8")).toBe("user\nuser\n");
    expect(run.calls).toEqual(["app_notify_owner"]);
  } finally { await run.close(); }
});

// The HTTP cutover probe stays opt-in until the first immediate call can use verified turn authority.
it.skipIf(process.env.BOTLING_LIVE_CLAUDE_HTTP_CUTOVER_PROBE !== "1")("accepts the first immediate MCP call when a queued V2 steer starts on its own", async () => {
  const run = await start("v2-immediate-deferred-steer", "acceptEdits", { v2: true });
  try {
    await until(() => run.items.some(item => item.kind === "command" && item.id === run.messageId && item.state === "started"),
      { what: "original V2 command start" });
    const steer = randomUUID();
    run.head.send("deferred steer", steer, [], { now: true });
    await until(() => run.exit || run.items.some(item => item.kind === "result" && item.text === "deferred steer"),
      { what: "CLI's immediate MCP decision and stale bearer probe" });
    expect(run.exit).toBeUndefined();
    expect(run.items.flatMap(item => item.kind === "command" && item.id === steer ? [item.state] : []))
      .toEqual(["queued", "started", "completed"]);
    expect(readFileSync(join(run.cwd, "input-received"), "utf8")).toBe("user\nuser\n");
    expect(JSON.parse(readFileSync(join(run.cwd, "immediate-mcp"), "utf8"))).toEqual({
      startedCall: { status: 200, delivered: true }, oldStatus: 401,
    });
    expect(run.calls).toEqual(["app_notify_owner"]);
  } finally { await run.close(); }
});

it("does not grant an idle Monitor progress wake the rebound V2 bearer", async () => {
  const run = await start("v2-monitor-unverified", "acceptEdits", { v2: true });
  try {
    await until(() => run.exit || run.items.some(item => item.kind === "delta" && item.text === "uncorrelated monitor progress"),
      { what: "uncorrelated Monitor progress projected" });
    expect(await run.head.applySettings({ model: "sonnet" })).toBe(true);
    const probe = join(run.cwd, "unverified-wake-status");
    const status = await until(() => run.exit || (existsSync(probe) && readFileSync(probe, "utf8").trim()),
      { what: "uncorrelated Monitor wake MCP decision" });
    expect(status).toBe("-32003");
    expect(run.items).toContainEqual({ kind: "backgroundStarted", id: "monitor-fixture", description: "fixture monitor", monitor: true });
    expect(run.calls).toEqual(["app_notify_owner"]);
    expect(run.head.running).toBe(true);
  } finally { await run.close(); }
});

// Delay the real adapter at a chosen point while the real SDK stream keeps flowing.
async function holdV2Steer(stage: "entry" | "offer", content = "racing steer") {
  const provider = await t3Loader.loadT3Providers();
  const Effect = provider.Effect as Record<string, (...args: any[]) => any>;
  const attempts: ("start" | "steer")[] = [];
  let entered = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const hold = (effect: unknown) => Effect.andThen(Effect.promise(() => {
    entered = true;
    return gate;
  }), effect);
  const loader = vi.spyOn(t3Loader, "loadT3Providers").mockResolvedValue({
    ...provider,
    makeClaudeAdapterV2(options) {
      let runnerOptions = options;
      if (stage === "offer") {
        const runner = options.queryRunner as { open: (...args: any[]) => unknown };
        runnerOptions = {
          ...options,
          queryRunner: {
            ...runner,
            open: (...args: any[]) => Effect.map(runner.open(...args), (query: Record<string, any>) => ({
              ...query,
              offer: (message: ClaudeSdkUserMessage, queued?: () => void) => {
                const offer = query.offer(message, queued);
                return message.message.content === content ? hold(offer) : offer;
              },
            })),
          },
        };
      }
      return Effect.map(provider.makeClaudeAdapterV2(runnerOptions), (adapter: Record<string, any>) => ({
        ...adapter,
        openSession: (...args: any[]) => Effect.map(adapter.openSession(...args), (session: Record<string, any>) => ({
          ...session,
          startTurn(input: unknown) {
            attempts.push("start");
            return session.startTurn(input);
          },
          steerTurn(input: unknown) {
            attempts.push("steer");
            const steer = session.steerTurn(input);
            return stage === "entry" ? hold(steer) : steer;
          },
        })),
      }));
    },
  });
  return { attempts, get entered() { return entered; }, release, restore: () => loader.mockRestore() };
}

it("finishes an opened native query before admitting its gated first offer", async () => {
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  const gate = await holdV2Steer("offer", "native wire");
  const run = await start("native-runner", "acceptEdits", {
    v2: true, config: { harmless: true, env: { T3_CLAUDE_TEST_MODE: "native-runner" } },
  });
  try {
    await until(() => gate.entered, { what: "the real runner reached the first offer" });
    const pid = run.pid;
    expect(pid).toBeGreaterThan(0);
    run.head.finish();
    gate.release();
    await run.head.exited;
    expect(run.exit).toMatchObject({ expected: true, silent: true });
    expect(alive(pid)).toBe(false);
    expect(existsSync(join(run.cwd, "native-prompts"))).toBe(false);
    expect(run.items).toEqual([]);
    expect(gate.attempts).toEqual(["start"]);
  } finally {
    gate.release();
    gate.restore();
    vi.unstubAllEnvs();
    await run.close();
  }
});

it.each(["entry", "offer"] as const)("sends a steer once on the same Head when completion wins at %s", async stage => {
  const gate = await holdV2Steer(stage);
  const run = await start("v2-steer-race", "acceptEdits", { v2: true });
  try {
    await until(() => run.items.some(item => item.kind === "command" && item.id === run.messageId && item.state === "started"),
      { what: "original command projected before requesting approval" });
    expect(await run.head.applySettings({ model: "sonnet" })).toBe(true);
    const original = await until(() => run.items.find(item => item.kind === "permission"), { what: "original V2 completion gate" });
    const pid = run.pid;
    const steer = randomUUID();
    run.head.send("racing steer", steer, [], { now: true });
    await until(() => gate.entered, { what: "V2 steer entered the adapter" });
    run.head.answer(original.requestId, true, original.input);
    await until(() => run.items.some(item => item.kind === "result" && item.text === "original completed"),
      { what: "original result projected before resuming the steer" });
    gate.release();
    await until(() => run.exit || run.items.some(item => item.kind === "result" && item.text === "racing steer"),
      { what: "follow-up turn completed" });
    expect(run.exit).toBeUndefined();
    expect(run.pid).toBe(pid);
    expect(gate.attempts).toEqual(["start", "steer", "start"]);
    expect(run.items.flatMap(item => item.kind === "command" && item.id === steer ? [item.state] : [])).toEqual(["started", "completed"]);
    expect(readFileSync(join(run.cwd, "input-received"), "utf8")).toBe("user\nuser\n");
  } finally {
    gate.release();
    gate.restore();
    await run.close();
  }
});

it("cancels an unoffered V2 steer on retirement and keeps the Head usable", async () => {
  const gate = await holdV2Steer("offer");
  const run = await start("v2-steer-race", "acceptEdits", { v2: true });
  try {
    await until(() => run.items.some(item => item.kind === "command" && item.id === run.messageId && item.state === "started"),
      { what: "original V2 command start" });
    const pid = run.pid;
    const steer = randomUUID();
    run.head.send("racing steer", steer, [], { now: true });
    await until(() => gate.entered, { what: "steer reached the old transport offer" });
    run.head.interrupt();
    gate.release();
    const next = randomUUID();
    run.head.send("replacement V2 turn", next);
    await until(() => run.exit || run.items.some(item => item.kind === "result" && item.text === "replacement V2 turn"),
      { what: "replacement transport completed a fresh command" });
    expect(run.exit).toBeUndefined();
    expect(run.pid).not.toBe(pid);
    expect(alive(pid)).toBe(false);
    expect(run.items.filter(item => item.kind === "command" && item.id === steer)).toEqual([{ kind: "command", id: steer, state: "cancelled" }]);
    expect(run.items.filter(item => item.kind === "init")).toEqual([
      { kind: "init", sessionId: run.id }, { kind: "init", sessionId: run.id },
    ]);
    expect(JSON.parse(readFileSync(join(run.cwd, "fresh-launch"), "utf8"))).toEqual({ resumed: run.id, sessionId: run.id, pid: run.pid });
    expect(run.items.flatMap(item => item.kind === "command" && item.id === next ? [item.state] : [])).toEqual(["started", "completed"]);
    expect(readFileSync(join(run.cwd, "input-received"), "utf8")).toBe("user\nuser\n");
  } finally {
    gate.release();
    gate.restore();
    await run.close();
  }
});

it.each(["acceptEdits", "auto", "bypassPermissions"] as const)(
  "registers and enforces all four SDK hooks in %s, preserving approvals, UUID, wake events and worker HTTP tools",
  async mode => {
    const run = await start("normal", mode);
    try {
      await until(() => !run.head.running || run.items.some(item => item.kind === "result"), { what: "SDK fixture result" });
      expect(run.pid).toBeGreaterThan(0);
      expect(run.calls).toEqual(["app_notify_owner"]);
      expect(run.items).toEqual(expect.arrayContaining([
        { kind: "init", sessionId: run.id },
        { kind: "command", id: run.messageId, state: "started" },
        { kind: "command", id: run.messageId, state: "completed" },
        expect.objectContaining({ kind: "permission", tool: "Read", noAlways: true }),
        expect.objectContaining({ kind: "backgroundStarted", id: "bash-1" }),
        expect.objectContaining({ kind: "subagentEnded", id: "bash-1" }),
        expect.objectContaining({ kind: "result", text: "wire complete", ok: true }),
      ]));
      run.head.finish();
      await run.head.exited;
      expect(run.head.gone()).toBe(true);
    } finally { await run.close(); }
  },
);

it.each(["reject-init", "reject-mcp"])("never sends a queued prompt when Claude reports %s", async mode => {
  const run = await start(mode);
  try {
    await run.head.exited;
    expect(run.pid).toBeGreaterThan(0);
    expect(existsSync(join(run.cwd, "input-received"))).toBe(false);
    expect(run.items).toEqual([]);
    expect(run.head.gone()).toBe(true);
  } finally { await run.close(); }
});


it("interrupts a run, denies its unanswered approval and ends the process tree", async () => {
  const run = await start("hold");
  try {
    const approval = await until(() => run.items.find(item => item.kind === "permission"), { what: "pending native approval" });
    run.head.interrupt();
    await until(() => existsSync(join(run.cwd, "approval-decision")) &&
      existsSync(join(run.cwd, "interrupt-received")), { what: "denial and interrupt receipt" });
    expect(readFileSync(join(run.cwd, "approval-decision"), "utf8")).toBe('{"behavior":"deny"}\n');
    expect(run.items).toContainEqual({ kind: "permissionCancelled", requestId: approval.requestId });
  } finally {
    await run.close();
    expect(run.head.gone()).toBe(true);
  }
});

it("denies a native Allow when the user interrupts before the SDK receives it", async () => {
  const run = await start("hold");
  try {
    const approval = await until(() => run.items.find(item => item.kind === "permission"), { what: "pending native approval" });
    run.head.answer(approval.requestId, true, approval.input);
    run.head.interrupt();
    const receipt = join(run.cwd, "approval-decision");
    await until(() => existsSync(receipt) && readFileSync(receipt, "utf8").endsWith("\n"), { what: "SDK permission decision" });
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({ behavior: "deny" });
  } finally {
    await run.close();
  }
});

it("denies a native Allow with arguments changed after opening the card", async () => {
  const run = await start("hold");
  try {
    const approval = await until(() => run.items.find(item => item.kind === "permission"), { what: "pending native approval" });
    approval.input.file_path = "other.md";
    run.head.answer(approval.requestId, true, approval.input);
    const receipt = join(run.cwd, "approval-decision");
    await until(() => existsSync(receipt) && readFileSync(receipt, "utf8").endsWith("\n"), { what: "SDK permission decision" });
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({ behavior: "deny" });
  } finally { await run.close(); }
});

it("denies native callbacks outside the active command, and allows a request in the next started turn", async () => {
  const run = await start("late-native");
  const receipt = join(run.cwd, "approval-decision");
  const reply = async (id: string) => until(() => {
    if (!existsSync(receipt)) return;
    const lines = readFileSync(receipt, "utf8").split("\n").slice(0, -1);
    return lines.map(line => JSON.parse(line)).find(entry => entry.id === id);
  }, { what: `SDK response for ${id}` });
  try {
    await until(() => run.items.some(item => item.kind === "command" && item.id === run.messageId && item.state === "started"), { what: "first native command start" });
    const queued = randomUUID();
    run.head.send("queue before interrupt", queued);
    await until(() => run.items.some(item => item.kind === "command" && item.id === queued && item.state === "queued"), { what: "second command queued by Claude" });
    run.head.interrupt();
    expect(await reply("late-interrupted")).toMatchObject({ behavior: "deny" });
    const next = randomUUID();
    run.head.send("next prompt", next);
    expect(await reply("before-started")).toMatchObject({ behavior: "deny" });
    expect(await reply("fresh-started")).toMatchObject({ behavior: "allow" });
    expect(await reply("after-completed")).toMatchObject({ behavior: "deny" });
    expect(run.items.filter(item => item.kind === "permission")).toHaveLength(1);
    expect(run.items).toContainEqual({ kind: "command", id: next, state: "completed" });
  } finally { await run.close(); }
});

it("rejects the retired SDK callback even after the next native command starts", async () => {
  type Permission = (name: string, input: Record<string, unknown>, request: ClaudeSdkPermissionContext) => Promise<{ behavior: string }>;
  const callbacks: Permission[] = [];
  const provider = await t3Loader.loadT3Providers();
  const loader = vi.spyOn(t3Loader, "loadT3Providers").mockResolvedValue({
    ...provider,
    openClaudeSdkQuery(input) {
      callbacks.push(input.options.canUseTool as Permission);
      return provider.openClaudeSdkQuery(input);
    },
  });
  const run = await start("swap-wire");
  try {
    const original = await until(() => run.items.find(item => item.kind === "permission"), { what: "original native approval" });
    const oldPid = run.pid;
    run.head.interrupt();
    const next = randomUUID();
    run.head.send("next prompt", next, [], { now: true });
    const fresh = await until(() => run.items.find((item): item is Extract<StreamItem, { kind: "permission" }> =>
      item.kind === "permission" && item !== original), { what: "fresh native permission" });
    expect(fresh.requestId).not.toBe(original.requestId);
    expect(run.items).toContainEqual({ kind: "permissionCancelled", requestId: original.requestId });
    run.head.answer(original.requestId, false, original.input);
    const duplicate = callbacks[1]("Read", fresh.input, {
      requestId: "reused-approval-id", signal: new AbortController().signal,
    });
    expect(run.items.filter(item => item.kind === "permission")).toEqual([original, fresh]);
    expect(await duplicate).toMatchObject({ behavior: "deny" });
    const decision = await callbacks[0]("Read", { file_path: "fixture.md" }, {
      requestId: "late-from-retired-query", signal: new AbortController().signal,
    });
    expect(decision.behavior).toBe("deny");
    expect(callbacks).toHaveLength(2);
    expect(run.pid).not.toBe(oldPid);
    expect(alive(oldPid)).toBe(false);
    expect(JSON.parse(readFileSync(join(run.cwd, "fresh-launch"), "utf8"))).toEqual({ resumed: run.id, sessionId: run.id, pid: run.pid, priority: "now" });
    expect(run.items.filter(item => item.kind === "permission")).toEqual([original, fresh]);
    expect(run.exit).toBeUndefined();
    run.head.answer(fresh.requestId, true, fresh.input);
    await until(() => run.items.some(item => item.kind === "result" && item.text === "fresh swap complete"), { what: "fresh tool permitted with its own authority" });
    expect(run.items).toContainEqual({ kind: "command", id: next, state: "completed" });
  } finally {
    loader.mockRestore();
    await run.close();
  }
});

it("revokes the old HTTP connection before a late request and refreshes for the next prompt", async () => {
  const run = await start("late-http");
  try {
    await until(() => run.items.some(item => item.kind === "init"), { what: "old SDK connection" });
    run.head.interrupt();
    const receipt = join(run.cwd, "late-http-status");
    await until(() => existsSync(receipt) && readFileSync(receipt, "utf8").endsWith("\n"), { what: "late HTTP response" });
    expect(readFileSync(receipt, "utf8")).toBe("401\n");
    expect(run.calls).toEqual([]);
    run.head.send("fresh", randomUUID());
    await until(() => run.items.some(item => item.kind === "result" && item.text === "fresh authority"), { what: "tool call on new authority" });
    expect(run.calls).toEqual(["app_notify_owner"]);
  } finally { await run.close(); }
});

it("requires a matching resume init before dispatching a tool", async () => {
  const run = await start("resume-mcp-before-init", "acceptEdits", { config: { resume: true } });
  try {
    await until(() => run.items.some(item => item.kind === "result" && item.text === "post-init MCP allowed"), { what: "MCP dispatch after confirmed resume" });
    expect(readFileSync(join(run.cwd, "before-init"), "utf8")).toBe("-32003\n");
    expect(run.calls).toEqual(["app_notify_owner"]);
  } finally { await run.close(); }
});

it("denies HTTP and native tools for a started fresh command until its session is verified", async () => {
  const run = await start("fresh-mcp-before-init", "acceptEdits", { config: { resume: false } });
  try {
    await until(() => run.exit || run.items.some(item => item.kind === "result"), { what: "fresh post-init MCP result" });
    const [mcpCode, nativeResponse] = readFileSync(join(run.cwd, "before-init"), "utf8").trim().split("\n");
    expect(mcpCode).toBe("-32003");
    expect(JSON.parse(nativeResponse!)).toMatchObject({ behavior: "deny", message: "No active Claude command for this approval." });
    const permission = run.items.filter(item => item.kind === "permission");
    expect(permission).toEqual([expect.objectContaining({ kind: "permission", tool: "Read" })]);
    expect(run.items).toContainEqual({ kind: "command", id: run.messageId, state: "started" });
    expect(run.items).toContainEqual({ kind: "init", sessionId: run.id });
    expect(run.items).toContainEqual(expect.objectContaining({ kind: "result", text: "post-init MCP allowed", ok: true }));
    expect(run.calls).toEqual(["app_notify_owner"]);
  } finally { await run.close(); }
});

it.each([
  { mode: "fresh-wrong-init-id", verifiedInit: false },
  { mode: "fresh-output-drift", verifiedInit: true },
])("closes a fresh session with $mode before projecting wrong-UUID frames", async ({ mode, verifiedInit }) => {
  const run = await start(mode, "acceptEdits", { config: { resume: false } });
  try {
    const exit = await until(() => run.exit, { what: "closed after a wrong UUID in a fresh session" });
    expect(exit).toMatchObject({ expected: false, stderr: "Claude did not verify the conversation." });
    expect(exit.resumeMissing).toBeUndefined();
    expect(run.items.filter(item => item.kind === "init")).toEqual(verifiedInit ? [{ kind: "init", sessionId: run.id }] : []);
    expect(run.items.some(item => item.kind === "result")).toBe(false);
    expect(run.calls).toEqual([]);
  } finally { await run.close(); }
});

it("preserves the stored spelling of a resumed UUID", async () => {
  const cwd = tempDir("claude-resume-id");
  const sessionId = "ABFE14BD-C53D-489F-8996-9F179F9E1234";
  const { bot, events } = startBot(cwd, "resume-normalized-id", 500);
  bot.headRun.sessionResumed(sessionId);
  bot.session.promptHash = bot.restarts.promptHash();
  bot.store.saveHead(bot.session);
  try {
    const { turnId } = bot.send("resume the saved UUID");
    const finished = await until(() => events.find(event => event.type === "turn.finished" && event.turnId === turnId), { what: "resumed result" });
    expect(finished).toMatchObject({ status: "done", text: "fallback fixture complete" });
    expect(bot.store.loadHead()).toMatchObject({ sessionId, started: true });
  } finally { await bot.shutdown({ tidy: false }); }
});

it("delivers each turn frame when the CLI normalizes the case of the session UUID", async () => {
  const sessionId = "ABFE14BD-C53D-489F-8996-9F179F9E1234";
  const run = await start("resume-normalized-output", "acceptEdits", { config: { sessionId, resume: true } });
  try {
    await until(() => run.items.some(item => item.kind === "result"), { what: "case-normalized SDK result" });
    expect(run.items).toEqual(expect.arrayContaining([
      { kind: "init", sessionId },
      { kind: "assistantText", text: "case-normalized assistant" },
      expect.objectContaining({ kind: "toolResult", output: "case-normalized tool result" }),
      { kind: "delta", text: "case-normalized delta" },
      expect.objectContaining({ kind: "result", text: "fallback fixture complete" }),
    ]));
  } finally { await run.close(); }
});

const sessionOutput = [
  { type: "assistant", item: "assistantText" }, { type: "user", item: "toolResult" },
  { type: "stream_event", item: "delta" }, { type: "result", item: "result" },
] as const;
it.each(["before-init", "drift", "missing"].flatMap(stage => sessionOutput.map(frame => ({ stage, ...frame }))))(
  "refuses $type with $stage session identity", async ({ stage, type, item }) => {
    const run = await start(`resume-output-${stage}-${type}`, "acceptEdits", { config: { resume: true } });
    try {
      const exit = await until(() => run.exit, { what: `closed after ${stage} ${type}` });
      expect(exit).toMatchObject({ expected: false, stderr: "Claude did not verify the resumed conversation." });
      expect(exit.resumeMissing).toBeUndefined();
      expect(run.items.some(frame => frame.kind === item)).toBe(false);
      expect(run.items.some(frame => frame.kind === "init")).toBe(stage !== "before-init");
    } finally { await run.close(); }
  },
);

it("cancels a pending HTTP tool approval when the turn ends", async () => {
  const calls: string[] = [];
  const run = await start("mcp-result", "acceptEdits", {
    config: { externalMcp: { approved: { command: "approved-fixture" } } },
    poolOptions: {
      clientFactory: () => ({
        transport: "stdio", pid: null, alive: true,
        async initialize() {},
        async listTools() { return [{ name: "external_tool", description: "Pending tool", inputSchema: { type: "object" } }]; },
        async callTool(name) { calls.push(name); return { content: [{ type: "text", text: name }] }; },
        async close() {},
        onUnexpectedExit() { return () => {}; },
      }),
    },
  });
  try {
    const approval = await until(() => run.items.find(item => item.kind === "permission"), { what: "HTTP approval card" });
    run.head.send("finish the turn", randomUUID());
    const receipt = join(run.cwd, "mcp-result-status");
    await until(() => existsSync(receipt) && readFileSync(receipt, "utf8").endsWith("\n"), { what: "HTTP rejection after result" });
    expect(readFileSync(receipt, "utf8")).toBe("403\n");
    expect(run.items).toContainEqual({ kind: "permissionCancelled", requestId: approval.requestId });
    expect(calls).toEqual([]);
  } finally { await run.close(); }
});

it("stops the tree before the SDK parses an over-limit stdout line", async () => {
  const run = await start("long-line");
  const pidFile = join(run.cwd, "helper-pid");
  try {
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"), { what: "child helper with stdout probe" });
    await until(() => run.exit, { what: "line-cap exit", timeout: 3_000 });
    expect(run.exit?.stderr).toBe(CLI_LINE_TOO_LONG);
    expect(run.items).toContainEqual({ kind: "command", id: run.messageId, state: "completed" });
    expect(run.items.some(item => item.kind === "assistantText")).toBe(false);
    expect(run.head.gone()).toBe(true);
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  } finally { await run.close(); }
});

function startBot(cwd: string, mode: string, interruptGraceMs: number) {
  const profile = mainProfile(cwd);
  const events: Event[] = [];
  const ledgerFile = join(cwd, "processes.json");
  const bot = new Bot({
    profile, deferStartup: true, ledger: new ProcessLedger(ledgerFile),
    headConfig: (_profile, config) => ({
      ...config, command: process.execPath, prefixArgs: [fixture], cwd, engineLayer: true,
      env: { T3_CLAUDE_TEST_MODE: mode }, allowedTools: [],
    }),
    launch: () => ({ subagentHourCache: false, engineBackends: { claude: "t3", codex: "legacy", agy: "legacy" } }),
    prompts: (engine, heads) => botPrompts({ profile, engine, heads }),
    emit: event => { events.push(event); }, log() {},
    idleMs: 60_000, approvalTimeoutMs: 10_000, interruptGraceMs,
  });
  return { bot, events, ledgerFile };
}

it.each([
  "resume-reject", "resume-timeout", "resume-wrong-session", "resume-unrelated-stderr", "resume-silent-delivered", "resume-missing-stderr", "resume-missing-result",
  "resume-drift", "resume-invalid-init",
])("handles existing Claude session after %s", async mode => {
  const cwd = tempDir("claude-resume-setup");
  const sessionId = randomUUID();
  const { bot, events } = startBot(cwd, mode, 500);
  bot.headRun.sessionResumed(sessionId);
  bot.session.promptHash = bot.restarts.promptHash();
  bot.store.saveHead(bot.session);
  if (mode === "resume-timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { turnId } = bot.send("resume without replay");
    if (mode === "resume-timeout") {
      const gate = join(cwd, "mcp-setup-received");
      const deadline = Date.now() + 10_000;
      while (!existsSync(gate) && Date.now() < deadline) await realDelay(10);
      expect(existsSync(gate)).toBe(true);
      vi.advanceTimersByTime(POLICY_INIT_TIMEOUT_MS);
      vi.useRealTimers();
    }
    const finished = await until(() => events.find(event => event.type === "turn.finished" && event.turnId === turnId), { what: "reported resume outcome" });
    const attempts = readFileSync(join(cwd, "setup-attempts"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const promptReceipt = join(cwd, "input-received");
    if (mode.startsWith("resume-missing-")) {
      expect(finished).toMatchObject({ status: "done", text: "fallback fixture complete" });
      expect(bot.session.sessionId).not.toBe(sessionId);
      expect(attempts).toEqual([{ resumed: sessionId, sessionId }, { sessionId: bot.session.sessionId }]);
      expect(readFileSync(promptReceipt, "utf8")).toBe("user\n");
    } else {
      expect(finished).toMatchObject({ status: "failed" });
      expect(bot.session).toMatchObject({ sessionId, started: true });
      expect(attempts).toEqual([{ resumed: sessionId, sessionId }]);
      if (["resume-silent-delivered", "resume-drift", "resume-invalid-init"].includes(mode)) expect(readFileSync(promptReceipt, "utf8")).toBe("user\n");
      else expect(existsSync(promptReceipt)).toBe(false);
    }
    expect(bot.store.loadHead()).toMatchObject({ sessionId: bot.session.sessionId, started: true });
  } finally {
    vi.useRealTimers();
    await bot.shutdown({ tidy: false });
  }
});

it.each([
  { mode: "swap-queue", grace: 2_000, sameHead: true },
  { mode: "swap-queue-timeout", grace: 50, sameHead: false },
])("preserves the session and waiting turns across $mode", async ({ mode, grace, sameHead }) => {
  const cwd = tempDir("claude-swap-queue");
  const { bot, events, ledgerFile } = startBot(cwd, mode, grace);
  try {
    const first = bot.send("Hold the original turn");
    await until(() => bot.session.started && bot.head?.pid && bot.head.pid > 0, { what: "first bot session started" });
    const oldHead = bot.head;
    const oldPid = oldHead?.pid ?? -1;
    const sessionId = bot.session.sessionId;
    bot.send("Steer the original turn");
    const steerReceipt = join(cwd, "steered");
    await until(() => existsSync(steerReceipt) && readFileSync(steerReceipt, "utf8").endsWith("\n"), { what: "original CLI received the steer" });
    expect(JSON.parse(readFileSync(steerReceipt, "utf8"))).toMatchObject({ priority: "now" });
    const queued = bot.deliverTo("claude", "Run the queued turn", null, { origin: "app" });
    expect(bot.queue.some(turn => turn.id === queued.id)).toBe(true);
    if (first.turnId === null) throw new Error("Expected a turn ID for the original prompt.");
    expect(await bot.stop(first.turnId)).toMatchObject({ stopped: true });
    const finished = await until(() => events.find(event => event.type === "turn.finished" && event.turnId === queued.id), { what: "queued turn completes" });
    expect(finished).toMatchObject({ status: "done", text: "queued turn completed" });
    expect(events.find(event => event.type === "turn.finished" && event.turnId === first.turnId)).toMatchObject({ status: "stopped" });
    expect(bot.head === oldHead).toBe(sameHead);
    expect(bot.session.sessionId).toBe(sessionId);
    expect(bot.steered.size).toBe(0);
    expect(alive(oldPid)).toBe(false);
    expect(JSON.parse(readFileSync(join(cwd, "fresh-launch"), "utf8"))).toEqual({ resumed: sessionId, sessionId, pid: bot.head?.pid });
    expect(readFileSync(join(cwd, "input-received"), "utf8")).toBe("user\nuser\nuser\n");
    expect(JSON.parse(readFileSync(ledgerFile, "utf8")).map((entry: { pgid: number }) => entry.pgid)).toEqual([bot.head?.pid]);
  } finally { await bot.shutdown({ tidy: false }); }
});

it.each([
  { mode: "swap-queue", grace: 2_000, failure: "alive" },
  { mode: "swap-queue", grace: 2_000, failure: "reject" },
  { mode: "swap-queue-timeout", grace: 50, failure: "alive" },
  { mode: "swap-queue-timeout", grace: 50, failure: "reject" },
])("holds the queue and PID during $mode when termination returns $failure", async ({ mode, grace, failure }) => {
  const cwd = tempDir("claude-unconfirmed-tree");
  const { bot, events, ledgerFile } = startBot(cwd, mode, grace);
  const adapter = processTree.processTreeAdapter();
  const spawned: processTree.ManagedProcess[] = [];
  let permitExit = false;
  let terminationAttempts = 0;
  let checkedUnconfirmed = false;
  const controlled = vi.spyOn(processTree, "processTreeAdapter").mockReturnValue({
    ...adapter,
    spawn(...args) {
      const child = adapter.spawn(...args);
      spawned.push(child);
      if (spawned.length !== 1) return child;
      return {
        ...child,
        gone() {
          if (permitExit) return child.gone?.() ?? false;
          if (terminationAttempts) checkedUnconfirmed = true;
          return false;
        },
        async terminate(options) {
          if (permitExit) return child.terminate(options);
          terminationAttempts++;
          if (failure === "reject") throw new Error("fixture termination refused");
          return { killed: [], forced: true, alive: true };
        },
      };
    },
  });
  const forget = vi.spyOn(ProcessLedger.prototype, "forget");
  let stopped: ReturnType<Bot["stop"]> | undefined;
  try {
    const first = bot.send("Hold the original turn");
    await until(() => bot.session.started && bot.head?.pid === spawned[0]?.pid, { what: "original process ready" });
    const oldHead = bot.head;
    const oldPid = oldHead!.pid;
    const sessionId = bot.session.sessionId;
    const queued = bot.deliverTo("claude", "Run the queued turn", null, { origin: "app" });
    let stopReturned = false;
    if (first.turnId === null) throw new Error("Expected a turn ID for the original prompt.");
    stopped = bot.stop(first.turnId);
    void stopped.then(() => { stopReturned = true; }, () => { stopReturned = true; });
    await until(() => terminationAttempts > 0 && (checkedUnconfirmed || stopReturned || bot.head !== oldHead), {
      what: "termination tried without confirmation",
    });
    if (mode === "swap-queue-timeout") expect(await stopped).toMatchObject({ stopped: true });
    expect(bot.head === oldHead).toBe(true);
    expect(bot.draining?.head === oldHead).toBe(true);
    expect(oldHead!.running).toBe(true);
    expect(forget.mock.calls.filter(([pid]) => pid === oldPid)).toHaveLength(0);
    expect(JSON.parse(readFileSync(ledgerFile, "utf8")).map((entry: { pgid: number }) => entry.pgid)).toEqual([oldPid]);
    expect(spawned.map(child => child.pid)).toEqual([oldPid]);
    expect(readFileSync(join(cwd, "input-received"), "utf8")).toBe("user\n");
    permitExit = true;
    await spawned[0].terminate({ graceMs: 0 });
    expect(await stopped).toMatchObject({ stopped: true });
    const finished = await until(() => events.find(event => event.type === "turn.finished" && event.turnId === queued.id), { what: "queued turn after confirmed exit" });
    expect(finished).toMatchObject({ status: "done", text: "queued turn completed" });
    expect(forget.mock.calls.filter(([pid]) => pid === oldPid)).toHaveLength(1);
    expect(bot.draining).toBeNull();
    expect(spawned).toHaveLength(2);
    expect(JSON.parse(readFileSync(ledgerFile, "utf8")).map((entry: { pgid: number }) => entry.pgid)).toEqual([spawned[1].pid]);
    expect(bot.session.sessionId).toBe(sessionId);
    expect(readFileSync(join(cwd, "input-received"), "utf8")).toBe("user\nuser\n");
    expect(JSON.parse(readFileSync(join(cwd, "fresh-launch"), "utf8"))).toEqual({ resumed: sessionId, sessionId, pid: spawned[1].pid });
  } finally {
    permitExit = true;
    await Promise.allSettled(spawned.map(child => child.terminate({ graceMs: 0 })));
    await stopped?.catch(() => {});
    try { await bot.shutdown({ tidy: false }); }
    finally { forget.mockRestore(); controlled.mockRestore(); }
  }
});

it.each([
  { selector: "exact", deny: ["mcp__botling__app_notify_owner", "mcp__approved__external_tool"], codes: [-32003, 0, -32003, 0] },
  { selector: "server", deny: ["mcp__botling", "mcp__approved"], codes: [-32003, -32003, -32003, -32003] },
  { selector: "server wildcard", deny: ["mcp__botling__*", "mcp__approved__*"], codes: [-32003, -32003, -32003, -32003] },
])("enforces $selector HTTP MCP deny ahead of explicit allow and bypass", async ({ deny, codes }) => {
  const appNames = ["app_notify_owner", "app_secondary_probe"];
  const externalNames = ["external_tool", "external_secondary"];
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object" } });
  const calls: string[] = [];
  const run = await start("mcp-deny", "bypassPermissions", {
    config: {
      appMcp: { server: "botling", tools: appNames.map(tool) },
      externalMcp: { approved: { command: "approved-fixture" } },
      allowedTools: externalNames.map(name => `mcp__approved__${name}`),
      userSettings: { permissions: { deny } },
    },
    poolOptions: {
      clientFactory: () => ({
        transport: "stdio", pid: null, alive: true,
        async initialize() {},
        async listTools() { return externalNames.map(tool); },
        async callTool(name) { calls.push(name); return { content: [{ type: "text", text: name }] }; },
        async close() {},
        onUnexpectedExit() { return () => {}; },
      }),
    },
  });
  try {
    const result = await until(() => run.items.find(item => item.kind === "result"), { what: "direct HTTP MCP decisions" });
    expect(JSON.parse(result.text)).toEqual(codes);
    expect(run.calls).toEqual(appNames.filter((_, index) => codes[index] === 0));
    expect(calls).toEqual(externalNames.filter((_, index) => codes[index + appNames.length] === 0));
    expect(run.items.some(item => item.kind === "permission")).toBe(false);
  } finally { await run.close(); }
});

it.each([
  { scope: "worker", mode: "acceptEdits" },
  { scope: "worker", mode: "bypassPermissions" },
  { scope: "lean", mode: "bypassPermissions" },
  { scope: "harmless", mode: "acceptEdits" },
] as const)("limits Claude $scope MCP ($mode) to its original trusted server views", async ({ scope, mode }) => {
  const configDir = tempDir("claude-mcp-trust");
  const approved = { command: "approved-fixture" };
  const untrusted = { command: "untrusted-fixture" };
  writeFileSync(join(configDir, ".mcp.json"), JSON.stringify({ mcpServers: { approved, untrusted, not_enabled: approved } }));
  const pluginDir = join(configDir, "enabled-plugin");
  mkdirSync(pluginDir);
  writeFileSync(join(pluginDir, ".mcp.json"), JSON.stringify({ mcpServers: { server: { command: "plugin-fixture" } } }));
  const pluginMcp = pluginMcpServers([{ plugin: "fixture", dir: pluginDir }]);
  const id = randomUUID();
  const external = resolveActiveExternalMcp({
    botExternalMcp: {
      [id]: [
        { name: "approved", source: "project", configHash: canonicalExternalMcpHash(approved) },
        { name: "untrusted", source: "project", configHash: canonicalExternalMcpHash(approved) },
      ],
      [randomUUID()]: [{ name: "not_enabled", source: "project", configHash: canonicalExternalMcpHash(approved) }],
    },
  }, { id, folder: configDir }, { pluginMcp, claudeJsonFile: join(configDir, "missing-user-mcp.json") }).servers;
  expect(Object.keys(external)).toEqual(["approved"]);
  const calls: string[] = [];
  const opened: string[] = [];
  const expected = scope === "worker" ? ["botling", "plugin_fixture_server", "approved"] : scope === "lean" ? ["botling"] : [];
  const run = await start("mcp-views", mode, {
    config: {
      env: {
        T3_CLAUDE_TEST_MODE: "mcp-views", T3_CLAUDE_TEST_PERMISSION_MODE: scope === "harmless" ? "default" : mode,
        T3_CLAUDE_TEST_VIEWS: JSON.stringify(expected),
      },
      lean: scope === "lean", harmless: scope === "harmless",
      pluginMcp, externalMcp: external,
      allowedTools: ["mcp__plugin_fixture_server__plugin_allow", "mcp__approved__external_tool"],
      userSettings: { permissions: { deny: ["mcp__plugin_fixture_server__plugin_deny"] } },
    },
    poolOptions: {
      clientFactory(spec) {
        opened.push(spec.serverName);
        const names = spec.source === "plugin" ? ["plugin_allow", "plugin_deny", "app_handoff"] : ["external_tool"];
        return {
          transport: "stdio", pid: null, alive: true,
          async initialize() {},
          async listTools() { return names.map(name => ({ name, description: name, inputSchema: { type: "object" } })); },
          async callTool(name) { calls.push(name); return { content: [{ type: "text", text: name }] }; },
          async close() {},
          onUnexpectedExit() { return () => {}; },
        };
      },
    },
  });
  try {
    const legacyArgs = headArguments(run.config);
    const mcpArg = legacyArgs.indexOf("--mcp-config");
    const legacyServers = mcpArg < 0 ? [] : Object.keys(JSON.parse(legacyArgs[mcpArg + 1]).mcpServers);
    expect(legacyServers.sort()).toEqual([...expected].sort());
    await until(() => !run.head.running || run.items.some(item => item.kind === "result"), { what: "checked SDK MCP views" });
    expect(run.items).toContainEqual(expect.objectContaining({ kind: "result", ok: true, text: "MCP views checked" }));
    expect(run.items.some(item => item.kind === "permission")).toBe(false);
    expect(opened).toEqual(scope === "worker" ? ["plugin_fixture_server", "approved"] : []);
    expect(calls).toEqual(scope === "worker" ? ["plugin_allow", "external_tool"] : []);
    if (scope === "worker") {
      run.head.interrupt();
      const receipt = join(run.cwd, "late-http-status");
      await until(() => existsSync(receipt) && readFileSync(receipt, "utf8").endsWith("\n"), { what: "retired per-server credentials" });
      expect(readFileSync(receipt, "utf8")).toBe("401,401,401\n");
    }
  } finally { await run.close(); }
});

it("routes the built core's Claude coordinator and its local worker through t3 when selected", async () => {
  const core = new CoreHarness(tempDir("t3-claude-core"), {
    BOTLING_ENGINE_BACKEND: "claude=t3", BOTLING_FAKE_CLI: fixture, T3_CLAUDE_TEST_MODE: "core",
  });
  try {
    const { turnId } = await core.call({ type: "chat.send", botId: MAIN, text: "Start the fixture worker." });
    const finished = () => core.of("turn.finished").map(event => event.event as { turnId: string; status: string; text: string });
    const headTurn = await until(() => finished().find(event => event.turnId === turnId), { what: "coordinator dispatch" });
    expect(headTurn.status).toBe("done");
    expect(headTurn.text).toMatch(/^Dispatched [0-9a-f-]{36}$/);
    const report = await until(() => finished().find(event => event.turnId !== turnId), { what: "worker's report turn" });
    expect(report).toMatchObject({ status: "done", text: "fixture report received" });
  } finally {
    await core.kill("SIGTERM");
  }
});
