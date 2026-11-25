// Real pinned CLI and the product's Claude Head/Worker V2 path against a local synthetic model.
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import * as hotSettings from "../../src/core/agent/hot-settings";
import type { HeadExit } from "../../src/core/agent/head";
import { UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { StreamItem } from "../../src/core/agent/stream";
import { T3ClaudeHead } from "../../src/core/agent/t3-bridge/claude-head";
import { T3BridgeRuntime } from "../../src/core/agent/t3-bridge/runtime";
import { tempDir, until } from "../helpers";

const cli = process.env.BOTLING_LIVE_CLAUDE_SDK_PATH;
const ownerTool = "mcp__botling__app_notify_owner";

function respond(res: ServerResponse, model: string, index: number, input?: Record<string, unknown>, tool = ownerTool) {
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
    : { type: "text_delta", text: `fixture result ${index}` } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: input ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } });
  send("message_stop", {});
  res.end();
}

it.skipIf(!cli)("preserves immediate SDK MCP, denies a stale receipt, and answers a native Read once", async () => {
  expect(isAbsolute(cli!)).toBe(true);
  const cwd = tempDir("t3-claude-sdk-mcp");
  const home = join(cwd, "home");
  mkdirSync(home);
  const receiptFile = join(cwd, "receipt");
  const readPath = join(cwd, "synthetic-read.txt");
  writeFileSync(readPath, "BOTLING_FIXTURE_READ", { flag: "wx" });
  const version = spawnSync(cli!, ["--version"], { env: { PATH: "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: home }, encoding: "utf8" });
  expect(version.stdout.trim()).toBe("2.1.330 (Claude Code)");
  const aggregator = new UnifiedMcpAggregator();
  const runtime = new T3BridgeRuntime({ stateDir: join(cwd, "t3") });
  const items: StreamItem[] = [];
  const ownerDeliveries: unknown[] = [];
  const botId = randomUUID();
  const initial = randomUUID();
  const steer = randomUUID();
  let head: T3ClaudeHead;
  let exit: HeadExit | undefined;
  let requests = 0;
  let queuedBeforeResult = false;
  let endpointFailure: unknown;
  let staleWasPresented = false;
  let nativeReadReturned = false;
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
      expect(advertised).toContain(ownerTool);
      expect(advertised).not.toContain("mcp__botling__app_handoff");
      if (index === 2) {
        // Hold only the synthetic model's answer. The CLI must see the steer while this turn is running.
        head.send("synthetic steer", steer, [], { now: true });
        await until(() => items.some(item => item.kind === "command" && item.id === steer && item.state === "queued"), {
          timeout: 5_000, what: "native CLI queued the immediate steer",
        });
      }
      const input = index === 1 ? { label: "first" } : index === 3 ? { label: "second" }
        : index === 4 ? { label: "first", __botling_sdk_receipt: readFileSync(receiptFile, "utf8") }
        : index === 5 ? { file_path: readPath } : undefined;
      if (index === 5) {
        staleWasPresented = body.messages.some((message: { content: unknown }) => Array.isArray(message.content) &&
          message.content.some(block => block.type === "tool_result" && block.tool_use_id === "toolu_fixture_4" && block.is_error));
      }
      if (index === 6) {
        nativeReadReturned = body.messages.some((message: { content: unknown }) => Array.isArray(message.content) &&
          message.content.some(block => block.type === "tool_result" && block.tool_use_id === "toolu_fixture_5" &&
            !block.is_error && JSON.stringify(block.content).includes("BOTLING_FIXTURE_READ")));
      }
      respond(res, body.model, index, input, index === 5 ? "Read" : ownerTool);
    } catch (failure) { endpointFailure = failure; res.destroy(); }
  });
  vi.stubEnv("BOTLING_CLAUDE_V2_SDK_MCP", "1");
  try {
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    await aggregator.start();
    head = new T3ClaudeHead({
      command: process.execPath, prefixArgs: [join(__dirname, "../fixtures/claude-sdk-mcp-tap.mjs")],
      cwd, sessionId: botId, resume: false, engineLayer: true, persistSession: false,
      env: {
        HOME: home, PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: home,
        CLAUDE_SDK_FIXTURE_CLI: cli!, CLAUDE_SDK_FIXTURE_RECEIPT: receiptFile,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`,
        ANTHROPIC_API_KEY: "synthetic-local-fixture", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
      },
      model: "claude-sonnet-4-6", tools: ["Read"], allowedTools: [], agentGuard: "Only synthetic fixture tools",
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
        if (item.kind === "permission") head.answer(item.requestId, item.tool === "Read" && item.input.file_path === readPath, item.input);
      },
      onExit(value) { exit = value; },
      async onAppTool(name, input) {
        expect(name).toBe("app_notify_owner");
        ownerDeliveries.push({ ...input });
        return "synthetic owner received the marker";
      },
    }, { ensureMcpAggregator: async () => aggregator, ensureT3Runtime: () => runtime }, true);
    head.start();
    head.send("synthetic start", initial);
    await until(() => exit || endpointFailure || items.some(item => item.kind === "result" && item.text === "fixture result 6"), {
      timeout: 20_000, what: "both Claude results and stale receipt denial",
    });
    expect(endpointFailure).toBeUndefined();
    expect(exit).toBeUndefined();
    expect(queuedBeforeResult).toBe(true);
    expect(items).toContainEqual(expect.objectContaining({ kind: "init", sessionId: botId }));
    expect(items).toContainEqual({ kind: "command", id: steer, state: "started" });
    expect(requests).toBe(6);
    expect(items.filter(item => item.kind === "permission")).toEqual([
      expect.objectContaining({ kind: "permission", tool: "Read", input: { file_path: readPath } }),
    ]);
    expect(nativeReadReturned).toBe(true);
    expect(staleWasPresented).toBe(true);
    expect(ownerDeliveries).toEqual([{ label: "first" }, { label: "second" }]);
    head.finish();
    await until(() => exit, { timeout: 10_000, what: "the owned CLI tree has exited" });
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
    respond(res, body.model, requests.length);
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
        CLAUDE_SDK_FIXTURE_CLI: cli!, CLAUDE_SDK_FIXTURE_CONTROLS: controls,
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
    await until(() => exit || items.some(item => item.kind === "result" && item.text === "fixture result 1"), { what: "Kit runner startup decision" });
    if (requireSdk) {
      // Pinned CLI registers the SDK server but leaves it pending in the dynamic transport.
      expect(JSON.parse(readFileSync(controls, "utf8").trim())).toContainEqual({
        name: "botling", status: "pending", transport: "sdk", scope: "dynamic", source: "sdk",
      });
      expect(exit).toMatchObject({ setupFailed: true });
      expect(requests).toEqual([]);
      expect(head.gone()).toBe(true);
      return;
    }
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
    head.finish();
    await head.exited;
    expect(head.gone()).toBe(true);
  } finally {
    effort.mockRestore();
    vi.unstubAllEnvs();
    await head?.terminate();
    endpoint.closeAllConnections();
    await new Promise<void>(resolve => endpoint.close(() => resolve()));
    await Promise.all([aggregator.close(), runtime.dispose()]);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 35_000);
