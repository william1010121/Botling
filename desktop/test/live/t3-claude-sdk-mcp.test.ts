// Real pinned CLI and the product's Claude Head/Worker V2 path against a local synthetic model.
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import * as hotSettings from "../../src/core/agent/hot-settings";
import { canonicalExternalMcpHash, resolveActiveExternalMcp } from "../../src/core/agent/external-mcp";
import type { HeadExit } from "../../src/core/agent/head";
import { UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { StreamItem } from "../../src/core/agent/stream";
import { T3ClaudeHead } from "../../src/core/agent/t3-bridge/claude-head";
import { T3BridgeRuntime } from "../../src/core/agent/t3-bridge/runtime";
import { CoreHarness, MAIN } from "../core-harness";
import { tempDir, until } from "../helpers";

const cli = process.env.BOTLING_LIVE_CLAUDE_SDK_PATH;
const ownerTool = "mcp__botling__app_notify_owner";
const coordinatorTool = "mcp__botling__app_handoff";
const externalTool = "mcp__approved__external_tool";

function respond(res: ServerResponse, model: string, index: number, input?: Record<string, unknown>, tool = ownerTool, text = `fixture result ${index}`) {
  const send = (type: string, fields: Record<string, unknown>) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  send("message_start", { message: {
    id: `msg_fixture_${index}`, type: "message", role: "assistant", model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 },
  } });
  send("content_block_start", { index: 0, content_block: input
    ? { type: "tool_use", id: `toolu_fixture_${index}`, name: tool, input: {} }
    : { type: "text", text: "" } });
  send("content_block_delta", { index: 0, delta: input
    ? { type: "input_json_delta", partial_json: JSON.stringify(input) }
    : { type: "text_delta", text } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: input ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } });
  send("message_stop", {});
  res.end();
}

it.skipIf(!cli).each([false, true])("uses initial SDK instances for owner, deferred steer, Read and external MCP (worker: %s)", async worker => {
  expect(isAbsolute(cli!)).toBe(true);
  const appTool = worker ? ownerTool : coordinatorTool;
  const cwd = tempDir("t3-claude-sdk-mcp");
  const home = join(cwd, "home");
  mkdirSync(home);
  const receiptFile = join(cwd, "receipt");
  const controls = join(cwd, "controls");
  const setup = join(cwd, "setup");
  const readPath = join(cwd, "synthetic-read.txt");
  const stoppedReadPath = join(cwd, "synthetic-stopped-read.txt");
  writeFileSync(readPath, "BOTLING_FIXTURE_READ", { flag: "wx" });
  writeFileSync(stoppedReadPath, "BOTLING_FIXTURE_STOPPED_READ", { flag: "wx" });
  const version = spawnSync(cli!, ["--version"], { env: { PATH: "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: home }, encoding: "utf8" });
  expect(version.stdout.trim()).toBe("2.1.330 (Claude Code)");
  const botId = randomUUID();
  const approved = { command: "synthetic-approved-fixture" };
  const configDir = join(cwd, "mcp-input");
  mkdirSync(configDir);
  writeFileSync(join(configDir, ".mcp.json"), JSON.stringify({ mcpServers: { approved, blocked: approved } }));
  const externalMcp = resolveActiveExternalMcp({
    botExternalMcp: { [botId]: [{ name: "approved", source: "project", configHash: canonicalExternalMcpHash(approved) }] },
  }, { id: botId, folder: configDir }, { claudeJsonFile: join(configDir, "absent.json") }).servers;
  expect(Object.keys(externalMcp)).toEqual(["approved"]);
  const calls: unknown[] = [];
  const pids: number[] = [];
  const aggregator = new UnifiedMcpAggregator({ poolOptions: {
    clientFactory(spec) {
      expect(spec.serverName).toBe("approved");
      return {
        transport: "stdio", pid: null, alive: true,
        async initialize() {},
        async listTools() { return [{ name: "external_tool", description: "Synthetic proxy tool",
          inputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] } }]; },
        async callTool(name, args) {
          calls.push({ name, args });
          return { content: [{ type: "text", text: "fixture proxy result" }] };
        },
        async close() {},
        onUnexpectedExit() { return () => {}; },
      };
    },
  } });
  const runtime = new T3BridgeRuntime({ stateDir: join(cwd, "t3") });
  const items: StreamItem[] = [];
  const ownerDeliveries: unknown[] = [];
  const initial = randomUUID();
  const steer = randomUUID();
  let head: T3ClaudeHead;
  let exit: HeadExit | undefined;
  let requests = 0;
  let queuedBeforeResult = false;
  let endpointFailure: unknown;
  let staleWasPresented = false;
  let nativeReadReturned = false;
  let proxyReturned = false;
  let stoppedReadDenied = false;
  let pendingRead: Extract<StreamItem, { kind: "permission" }> | undefined;
  const endpoint = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      let content = "";
      for await (const chunk of req) content += chunk;
      if (path === "/v1/messages/count_tokens") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"input_tokens":20}');
        return;
      }
      if (path !== "/v1/messages") { res.writeHead(404).end(); return; }
      const body = JSON.parse(content);
      const index = ++requests;
      const advertised = body.tools.map((tool: { name: string }) => tool.name);
      expect(advertised).toContain(appTool);
      expect(advertised).not.toContain(worker ? coordinatorTool : ownerTool);
      expect(advertised).toContain(externalTool);
      expect(advertised).not.toContain("mcp__blocked__external_tool");
      if (index === 1) expect(JSON.parse(readFileSync(controls, "utf8").trim())).toEqual([
        { name: "botling", status: "connected", transport: "sdk", scope: "dynamic", source: "sdk" },
        { name: "approved", status: "connected", transport: "sdk", scope: "dynamic", source: "sdk" },
      ]);
      if (index === 2) {
        // Hold only the synthetic model's answer. The CLI must see the steer while this turn is running.
        head.send("synthetic steer", steer, [], { now: true });
        await until(() => items.some(item => item.kind === "command" && item.id === steer && item.state === "queued"), {
          timeout: 5_000, what: "native CLI queued the immediate steer",
        });
      }
      const input = index === 1 ? { label: "first" } : index === 3 ? { label: "second" }
        : index === 4 ? { label: "first", __botling_sdk_receipt: readFileSync(receiptFile, "utf8") }
        : index === 5 ? { file_path: readPath } : index === 8 ? { file_path: stoppedReadPath }
          : index === 6 ? { label: "proxy" } : undefined;
      if (index === 5) {
        staleWasPresented = body.messages.some((message: { content: unknown }) => Array.isArray(message.content) &&
          message.content.some(block => block.type === "tool_result" && block.tool_use_id === "toolu_fixture_4" && block.is_error));
      }
      if (index === 6) {
        nativeReadReturned = body.messages.some((message: { content: unknown }) => Array.isArray(message.content) &&
          message.content.some(block => block.type === "tool_result" && block.tool_use_id === "toolu_fixture_5" &&
            !block.is_error && JSON.stringify(block.content).includes("BOTLING_FIXTURE_READ")));
      }
      if (index === 7) {
        proxyReturned = body.messages.some((message: { content: unknown }) => Array.isArray(message.content) &&
          message.content.some(block => block.type === "tool_result" && block.tool_use_id === "toolu_fixture_6" &&
            !block.is_error && JSON.stringify(block.content).includes("fixture proxy result")));
      }
      if (index === 9) {
        // The CLI can report the denied approval to the model before the process tree exits.
        const results = body.messages.flatMap((message: { content: unknown }) => Array.isArray(message.content)
          ? message.content.filter(block => block.type === "tool_result" && block.tool_use_id === "toolu_fixture_8") : []);
        expect(results).toEqual([expect.objectContaining({ is_error: true })]);
        expect(JSON.stringify(results)).not.toContain("BOTLING_FIXTURE_STOPPED_READ");
        stoppedReadDenied = true;
      }
      respond(res, body.model, index, input, index === 5 || index === 8 ? "Read" : index === 6 ? externalTool : appTool);
    } catch (failure) { endpointFailure = failure; res.destroy(); }
  });
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  try {
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    await aggregator.start();
    head = new T3ClaudeHead({
      command: process.execPath, prefixArgs: [join(__dirname, "../fixtures/claude-sdk-mcp-tap.mjs")],
      cwd, sessionId: botId, resume: false, engineLayer: true, persistSession: false, externalMcp,
      env: {
        HOME: home, PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: home,
        CLAUDE_SDK_FIXTURE_CLI: cli!, CLAUDE_SDK_FIXTURE_RECEIPT: receiptFile,
        CLAUDE_SDK_FIXTURE_CONTROLS: controls, CLAUDE_SDK_FIXTURE_BOOT: setup,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`,
        ANTHROPIC_API_KEY: "synthetic-local-fixture", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
      },
      model: "claude-sonnet-4-6", tools: ["Read"], allowedTools: [externalTool], agentGuard: "Only synthetic fixture tools",
      userSettings: { permissions: { ask: ["Read"] } },
      appMcp: { server: "botling", tools: [
        { name: "app_notify_owner", description: "Send the synthetic marker to its owner.",
          inputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false } },
        { name: "app_handoff", description: "Coordinator only.", inputSchema: { type: "object" } },
      ] },
    }, {
      onItem(item) {
        if (item.kind === "command" && item.id === steer && item.state === "queued") {
          queuedBeforeResult = !items.some(item => item.kind === "result");
        }
        items.push(item);
        if (item.kind === "permission") {
          if (requests === 8) pendingRead = item;
          else head.answer(item.requestId, item.tool === "Read" && item.input.file_path === readPath, item.input);
        }
      },
      onExit(value) { exit = value; },
      onProcessStarted(pid) { pids.push(pid); },
      async onAppTool(name, input) {
        expect(name).toBe(worker ? "app_notify_owner" : "app_handoff");
        ownerDeliveries.push({ ...input });
        return "synthetic owner received the marker";
      },
    }, { ensureMcpAggregator: async () => aggregator, ensureT3Runtime: () => runtime }, worker);
    head.start();
    head.send("synthetic start", initial);
    await until(() => exit || endpointFailure || items.some(item => item.kind === "result" && item.text === "fixture result 7"), {
      timeout: 20_000, what: "both Claude results and stale receipt denial",
    });
    expect(endpointFailure).toBeUndefined();
    expect(exit).toBeUndefined();
    expect(queuedBeforeResult).toBe(true);
    expect(items).toContainEqual(expect.objectContaining({ kind: "init", sessionId: botId }));
    const firstResult = items.findIndex(item => item.kind === "result");
    const steerStart = items.findIndex(item => item.kind === "command" && item.id === steer && item.state === "started");
    expect(firstResult).toBeGreaterThanOrEqual(0);
    expect(steerStart).toBeGreaterThan(firstResult);
    expect(items.filter(item => item.kind === "command" && item.id === steer && item.state === "started")).toHaveLength(1);
    expect(requests).toBe(7);
    expect(items.filter(item => item.kind === "permission")).toEqual([
      expect.objectContaining({ kind: "permission", tool: "Read", input: { file_path: readPath } }),
    ]);
    expect(nativeReadReturned).toBe(true);
    expect(staleWasPresented).toBe(true);
    expect(ownerDeliveries).toEqual([{ label: "first" }, { label: "second" }]);
    expect(proxyReturned).toBe(true);
    expect(calls).toEqual([{ name: "external_tool", args: { label: "proxy" } }]);
    expect(readFileSync(setup, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
      { operation: "initialize", names: ["approved", "botling"] },
    ]);
    head.send("hold native permission for Stop", randomUUID());
    const stoppedRead = await until(() => pendingRead, { what: "second native Read awaiting approval" });
    expect(stoppedRead.input).toEqual({ file_path: stoppedReadPath });
    await head.terminate();
    head.answer(stoppedRead.requestId, true, stoppedRead.input);
    expect(items).toContainEqual({ kind: "permissionCancelled", requestId: stoppedRead.requestId });
    expect(endpointFailure).toBeUndefined();
    expect(requests).toBe(stoppedReadDenied ? 9 : 8);
    expect(pids).toHaveLength(1);
    expect(head.gone()).toBe(true);
  } finally {
    await head!?.terminate();
    endpoint.closeAllConnections();
    await new Promise<void>(resolve => endpoint.close(() => resolve()));
    await Promise.all([aggregator.close(), runtime.dispose()]);
    rmSync(cwd, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 35_000);

it.skipIf(!cli)("dispatches and receives a local worker report through built Core and the native SDK runner", async () => {
  type ModelBlock = { type?: string; text?: string; tool_use_id?: string; is_error?: boolean };
  const cwd = tempDir("t3-claude-sdk-core");
  const home = join(cwd, "home");
  const setup = join(cwd, "setup");
  mkdirSync(home);
  let core: CoreHarness | undefined;
  let failure: unknown;
  let sequence = 0;
  let searchIndex = 0;
  let handoffIndex = 0;
  let workerRan = false;
  const endpoint = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (path === "/v1/messages/count_tokens") {
        res.writeHead(200, { "Content-Type": "application/json" }).end('{"input_tokens":20}');
        return;
      }
      if (path !== "/v1/messages") { res.writeHead(404).end(); return; }
      let input = "";
      for await (const chunk of req) input += chunk;
      const body: { model: string; tools: { name: string }[]; messages: { content: string | ModelBlock[] }[] } = JSON.parse(input);
      const index = ++sequence;
      const advertised = body.tools.map(tool => tool.name);
      const last = body.messages.at(-1)?.content;
      const blocks: ModelBlock[] = Array.isArray(last) ? last : [{ text: last }];
      const prompt = blocks.map(block => block.text ?? "").join("\n");
      if (prompt.includes("SDK worker marker")) {
        respond(res, body.model, index, undefined, undefined, "SDK report received");
      } else if (prompt.includes("Return the synthetic worker marker.")) {
        expect(advertised).not.toContain(coordinatorTool);
        workerRan = true;
        respond(res, body.model, index, undefined, undefined, "SDK worker marker");
      } else if (!searchIndex && !advertised.includes(coordinatorTool)) {
        expect(advertised).toContain("ToolSearch");
        expect(prompt).toContain("Start a synthetic worker.");
        searchIndex = index;
        respond(res, body.model, index, { query: `select:${coordinatorTool}` }, "ToolSearch");
      } else if (!handoffIndex) {
        expect(advertised).toContain(coordinatorTool);
        if (searchIndex) expect(blocks).toContainEqual(expect.objectContaining({ tool_use_id: `toolu_fixture_${searchIndex}` }));
        else expect(prompt).toContain("Start a synthetic worker.");
        handoffIndex = index;
        respond(res, body.model, index, { instructions: "Return the synthetic worker marker." }, coordinatorTool);
      } else {
        const result = blocks.find(block => block.type === "tool_result" && block.tool_use_id === `toolu_fixture_${handoffIndex}`);
        expect(result, `model request ${index}, block types: ${blocks.map(block => block.type).join(", ")}`).toBeDefined();
        expect(result?.is_error).toBeFalsy();
        respond(res, body.model, index, undefined, undefined, "SDK worker dispatched");
      }
    } catch (error) { failure = error; res.destroy(); }
  });
  try {
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    core = new CoreHarness(join(cwd, "core"), {
      BOTLING_ENGINE_BACKEND: "claude=t3", BOTLING_CLAUDE_V2_SDK_MCP: "1", BOTLING_MODEL: "claude-sonnet-4-6",
      BOTLING_FAKE_CLI: join(__dirname, "../fixtures/claude-sdk-mcp-tap.mjs"),
      HOME: home, CLAUDE_CONFIG_DIR: home, CLAUDE_SDK_FIXTURE_CLI: cli!,
      CLAUDE_SDK_FIXTURE_BOOT: setup, CLAUDE_SDK_FIXTURE_CONTROLS: join(cwd, "controls"),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`,
      ANTHROPIC_API_KEY: "synthetic-local-fixture", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
    });
    const { turnId } = await core.call({ type: "chat.send", botId: MAIN, text: "Start a synthetic worker." });
    const finished = () => core?.of("turn.finished").map(event => event.event as { turnId: string; status: string; text: string }) ?? [];
    await until(() => failure || finished().some(event => event.text === "SDK report received"), { timeout: 20_000, what: "native local worker report" });
    if (failure) throw failure;
    expect(finished()).toContainEqual(expect.objectContaining({ turnId, status: "done", text: "SDK worker dispatched" }));
    expect(finished()).toContainEqual(expect.objectContaining({ status: "done", text: "SDK report received" }));
    expect(workerRan).toBe(true);
    expect(readFileSync(setup, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
      { operation: "initialize", names: ["botling"] },
      { operation: "initialize", names: ["botling"] },
    ]);
  } finally {
    await core?.kill("SIGTERM");
    endpoint.closeAllConnections();
    await new Promise<void>(resolve => endpoint.close(() => resolve()));
    rmSync(cwd, { recursive: true, force: true });
  }
}, 35_000);

it.skipIf(!cli).each([false, true])("uses the pinned CLI and Kit runner with SDK registration required = %s", async requireSdk => {
  const cwd = tempDir("t3-claude-native-runner");
  const home = join(cwd, "home");
  mkdirSync(home);
  const version = spawnSync(cli!, ["--version"], { env: { PATH: "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: home }, encoding: "utf8" });
  expect(version.stdout.trim()).toBe("2.1.330 (Claude Code)");
  const controls = join(cwd, "controls");
  const runtime = new T3BridgeRuntime({ stateDir: join(cwd, "t3") });
  const aggregator = new UnifiedMcpAggregator();
  const items: StreamItem[] = [];
  const requests: { model: string; output_config?: { effort?: string } }[] = [];
  let exit: HeadExit | undefined;
  let head: T3ClaudeHead | undefined;
  const lifecycle = join(cwd, "lifecycle");
  let inputEnded = false;
  const openSession = runtime.openClaudeSession.bind(runtime);
  const open = vi.spyOn(runtime, "openClaudeSession").mockImplementation(async input => {
    const session = await openSession(input);
    if (session.native) {
      const finishInput = session.native.finishInput;
      vi.spyOn(session.native, "finishInput").mockImplementation(async () => {
        await finishInput();
        inputEnded = true;
      });
    }
    return session;
  });
  let releaseModel!: () => void;
  const modelGate = new Promise<void>(resolve => { releaseModel = resolve; });
  const readLifecycle = () => existsSync(lifecycle)
    ? readFileSync(lifecycle, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const endpoint = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/v1/messages/count_tokens") {
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"input_tokens":20}');
      return;
    }
    if (path !== "/v1/messages") { res.writeHead(404).end(); return; }
    let content = "";
    for await (const chunk of req) content += chunk;
    const body = JSON.parse(content);
    requests.push(body);
    const index = requests.length;
    if (requireSdk && index === 1) await modelGate;
    respond(res, body.model, index);
  });
  const effort = vi.spyOn(hotSettings, "claudeHotEffortEnabled").mockReturnValue(true);
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  try {
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    await aggregator.start();
    const sessionId = randomUUID();
    head = new T3ClaudeHead({
      command: process.execPath, prefixArgs: [join(__dirname, "../fixtures/claude-sdk-mcp-tap.mjs")],
      cwd, sessionId, resume: false, engineLayer: true, persistSession: false,
      harmless: !requireSdk, allowedTools: [], model: "claude-haiku-4-5", effort: "low",
      env: {
        HOME: home, PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: home,
        CLAUDE_SDK_FIXTURE_CLI: cli!, CLAUDE_SDK_FIXTURE_CONTROLS: controls, CLAUDE_SDK_FIXTURE_LIFECYCLE: lifecycle,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`,
        ANTHROPIC_API_KEY: "synthetic-local-fixture", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
      },
      appMcp: { server: "botling", tools: [
        { name: "app_notify_owner", description: "Synthetic fixture marker.", inputSchema: { type: "object" } },
      ] },
    }, {
      onItem(item) { items.push(item); },
      onExit(value) { exit = value; },
      async onAppTool() { throw new Error("The fixture must not call an app tool."); },
    }, { ensureMcpAggregator: async () => aggregator, ensureT3Runtime: () => runtime }, true);
    head.start();
    head.send("synthetic first", randomUUID());
    if (requireSdk) {
      await until(() => requests[0], { what: "the CLI's first model request is in flight" });
      head.finish();
      await until(() => inputEnded, { what: "Kit finished the input queue while the first model request was held" });
      // The SDK waits for the first result before it ends the CLI wire.
      expect(readLifecycle()).toEqual([]);
      expect(exit).toBeUndefined();
      releaseModel();
    }
    await until(() => exit || items.some(item => item.kind === "result" && item.text === "fixture result 1"), { what: "Kit runner startup decision" });
    if (requireSdk) {
      expect(JSON.parse(readFileSync(controls, "utf8").trim())).toEqual([
        { name: "botling", status: "connected", transport: "sdk", scope: "dynamic", source: "sdk" },
      ]);
      expect(requests).toHaveLength(1);
      expect(items.filter(item => item.kind === "result").map(item => item.text)).toEqual(["fixture result 1"]);
    } else {
      expect(exit).toBeUndefined();
      const pid = head.pid;
      const modelApplied = await head.applySettings({ model: "sonnet" });
      const effortApplied = await head.applySettings({ effort: "high" });
      expect({ modelApplied, effortApplied, controls: readFileSync(controls, "utf8").trim().split("\n").map(line => JSON.parse(line)) }).toEqual({
        modelApplied: true, effortApplied: true,
        controls: [[], { operation: "set_model", response: "success" }, { operation: "apply_flag_settings", response: "success" }],
      });
      head.send("synthetic next", randomUUID());
      await until(() => exit || items.some(item => item.kind === "result" && item.text === "fixture result 2"), { what: "result after acknowledged controls" });
      expect(exit).toBeUndefined();
      expect(head.pid).toBe(pid);
      expect(requests.map(request => request.model)).toEqual([
        "claude-haiku-4-5", "claude-sonnet-5-5",
      ]);
      const ids = items.flatMap(item => item.kind === "init" ? [item.sessionId] : []);
      expect([...new Set(ids)]).toEqual([sessionId]);
    }
    head.finish();
    await head.exited;
    expect(head.gone()).toBe(true);
    expect(exit).toMatchObject({ code: 0, signal: null, stderr: "", expected: true });
    const events = readLifecycle();
    expect(events).toEqual([
      { event: "stdin-eof", pid: expect.any(Number) },
      { event: "cli-exit", pid: events[0]?.pid, code: 0, signal: null },
    ]);
  } finally {
    releaseModel();
    open.mockRestore();
    effort.mockRestore();
    vi.unstubAllEnvs();
    await head?.terminate();
    endpoint.closeAllConnections();
    await new Promise<void>(resolve => endpoint.close(() => resolve()));
    await Promise.all([aggregator.close(), runtime.dispose()]);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 35_000);
