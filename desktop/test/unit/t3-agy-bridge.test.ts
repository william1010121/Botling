// Botling 4 Phase 1B-2b: Antigravity t3-bridge (Head + Worker behind engineBackend.agy === "t3")
// wired to UnifiedMcpAggregator, strict event translation, policy hooks, epoch/revoke, and lazy zero-overhead legacy default.
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGY_CONVERSATION_GONE, AgyAcpHead } from "../../src/core/agent/agy-acp";
import { AgyWorkers } from "../../src/core/agent/agy-workers";
import { UnifiedMcpAggregator, type RegisteredMcpSession } from "../../src/core/agent/mcp-aggregator";
import { AgyEventTranslator, mapTurnUsage, type T3ProviderEvent } from "../../src/core/agent/t3-bridge/agy-events";
import { T3AgyHead, isAgyHead, type T3AgyHeadServices } from "../../src/core/agent/t3-bridge/agy-head";
import { T3AgyWorkerAdapter } from "../../src/core/agent/t3-bridge/agy-worker";
import {
  T3BridgeRuntime,
  buildAntigravityModelSelection,
  sanitizeProviderInstanceId,
  type T3AntigravitySession,
  type T3AntigravitySessionInput,
} from "../../src/core/agent/t3-bridge/runtime";
import { CoreT3Services } from "../../src/core/server/t3-services";
import { Bot } from "../../src/core/bot";
import { ProcessLedger } from "../../src/core/process/ledger";
import { SPEC_DENIED } from "../../src/core/spec-guard";
import { WorkerCore } from "../../src/core/worker-core";
import type { CodexItem } from "../../src/core/agent/codex";
import type { AgyConfig } from "../../src/core/agent/agy";

const dirs: string[] = [];
const aggregators: UnifiedMcpAggregator[] = [];
const runtimes: T3BridgeRuntime[] = [];
const httpServers: Server[] = [];
const heads: T3AgyHead[] = [];
const managers: AgyWorkers[] = [];
const t3ServicesList: CoreT3Services[] = [];

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function startUpstreamHttpMcp(tools: { name: string; description: string; handler: (args: Record<string, unknown>) => unknown }[]): Promise<string> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.setHeader("Content-Type", "application/json");
    if (msg.method === "initialize") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "demo", version: "1" } } }));
      return;
    }
    if (msg.method === "tools/list") {
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: "object", properties: { msg: { type: "string" } }, additionalProperties: false } })) },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      const found = tools.find((t) => t.name === msg.params?.name);
      if (!found) {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown tool" } }));
        return;
      }
      const out = await found.handler((msg.params?.arguments ?? {}) as Record<string, unknown>);
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out) }], isError: false } }));
      return;
    }
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
  });
  httpServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("upstream bind failed");
  return `http://127.0.0.1:${addr.port}/mcp`;
}

async function rpcPost(url: string, token: string, payload: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

interface MockSessionRecord {
  input: T3AntigravitySessionInput;
  turns: Array<{ text: string; messageId: string; model: string | null; effort: string | null; bypassPermissions: boolean }>;
  responses: Array<{ requestId: string; decision: "accept" | "decline" | "cancel" }>;
  interrupts: string[];
  modelApplies: Array<{ model: string | null; effort: string | null }>;
  closed: boolean;
  emit: (event: T3ProviderEvent) => void;
  session: T3AntigravitySession;
}

function createMockRuntime(opts: {
  nativeThreadId?: string | ((input: T3AntigravitySessionInput) => string);
  models?: string[];
  startedModel?: string | null;
  onStartTurn?: (rec: MockSessionRecord, turn: MockSessionRecord["turns"][number], turnId: string) => void;
  openGate?: () => Promise<void>;
} = {}) {
  const records: MockSessionRecord[] = [];
  let turnSeq = 0;
  const runtime = new T3BridgeRuntime({
    openAntigravitySessionFactory: async (input) => {
      if (opts.openGate) await opts.openGate();
      const nativeThreadId = typeof opts.nativeThreadId === "function"
        ? opts.nativeThreadId(input)
        : opts.nativeThreadId ?? (input.resume && input.initialNativeThreadId ? input.initialNativeThreadId : "11111111-2222-4333-8444-555555555555");
      const rec: MockSessionRecord = {
        input,
        turns: [],
        responses: [],
        interrupts: [],
        modelApplies: [],
        closed: false,
        emit: (ev) => input.onEvent(ev),
        session: null as unknown as T3AntigravitySession,
      };
      const session: T3AntigravitySession = {
        nativeThreadId,
        providerThread: { id: `pt-${nativeThreadId}`, nativeThreadRef: { driver: "antigravity", nativeId: nativeThreadId } },
        models: opts.models ?? ["gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-pro-orchestrator-neon"],
        startedModel: opts.startedModel !== undefined ? opts.startedModel : (input.model ?? "gemini-4-neon-high"),
        async startTurn(turnInput) {
          const turnId = `turn-${++turnSeq}`;
          const recorded = {
            text: turnInput.text,
            messageId: turnInput.messageId,
            model: turnInput.model,
            effort: turnInput.effort,
            bypassPermissions: turnInput.bypassPermissions,
          };
          rec.turns.push(recorded);
          rec.emit({
            type: "provider_turn.updated",
            providerTurn: {
              id: turnId,
              status: "running",
              providerThreadId: `pt-${nativeThreadId}`,
              ordinal: turnInput.providerTurnOrdinal,
            },
          });
          if (opts.onStartTurn) {
            queueMicrotask(() => opts.onStartTurn!(rec, recorded, turnId));
          }
        },
        async applyModelSelection(target) {
          rec.modelApplies.push(target);
          return true;
        },
        async interruptTurn(turnId) {
          rec.interrupts.push(turnId);
        },
        async respondToRuntimeRequest(requestId, decision) {
          rec.responses.push({ requestId, decision });
        },
        async close() {
          rec.closed = true;
        },
      };
      rec.session = session;
      records.push(rec);
      return session;
    },
  });
  runtimes.push(runtime);
  return { runtime, records };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition.");
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const h of heads.splice(0)) await h.terminate(100).catch(() => {});
  for (const m of managers.splice(0)) await m.close().catch(() => {});
  for (const s of t3ServicesList.splice(0)) await s.close().catch(() => {});
  for (const r of runtimes.splice(0)) await r.dispose().catch(() => {});
  for (const a of aggregators.splice(0)) await a.close().catch(() => {});
  for (const s of httpServers.splice(0)) await new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); });
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("agy-events.ts: ProviderAdapterV2Event -> Botling StreamItem & WorkerEvent translation", () => {
  it("maps turnTokenUsage accurately and rejects unavailable usage", () => {
    expect(mapTurnUsage(null)).toBeNull();
    expect(mapTurnUsage({ usageStatus: "unavailable" })).toBeNull();
    expect(
      mapTurnUsage({
        usageStatus: "complete",
        inputTokens: 1_500,
        outputTokens: 300,
        cachedInputTokens: 1_000,
        cacheCreationTokens: 200,
        reasoningTokens: 120,
      }),
    ).toEqual({ input: 300, output: 300, cacheRead: 1_000, cacheWrite: 200 });
    // Clamps negative uncached input to 0.
    expect(
      mapTurnUsage({ usageStatus: "partial", inputTokens: 100, outputTokens: 50, cachedInputTokens: 500 }),
    ).toEqual({ input: 0, output: 50, cacheRead: 500, cacheWrite: 0 });
  });

  it("translates Head cumulative text, reasoning, tools, mirrored local dedup, approvals, usage, and terminal cancellation", () => {
    const tr = new AgyEventTranslator({ worker: false, suppressMirroredLocalTools: true });
    tr.beginTurn();

    // Cumulative message.updated produces incremental deltas only.
    expect(tr.translateForHead({ type: "message.updated", message: { id: "m1", role: "assistant", text: "Hello", streaming: true } }))
      .toEqual([{ kind: "delta", text: "Hello" }]);
    expect(tr.translateForHead({ type: "message.updated", message: { id: "m1", role: "assistant", text: "Hello world", streaming: false } }))
      .toEqual([{ kind: "delta", text: " world" }]);

    // Reasoning emits stepText once on completion, never per streaming chunk.
    expect(tr.translateForHead({ type: "turn_item.updated", turnItem: { id: "r1", type: "reasoning", text: "thinking...", status: "running", streaming: true } }))
      .toEqual([]);
    expect(tr.translateForHead({ type: "turn_item.updated", turnItem: { id: "r1", type: "reasoning", text: "thinking done", status: "completed", streaming: false } }))
      .toEqual([{ kind: "stepText", text: "thinking done" }]);
    expect(tr.translateForHead({ type: "turn_item.updated", turnItem: { id: "r1", type: "reasoning", text: "thinking done", status: "completed", streaming: false } }))
      .toEqual([]);

    // Mirrored Botling local tool is suppressed from UI cards, but still counts failures.
    expect(tr.translateForHead({
      type: "turn_item.updated",
      turnItem: { id: "t-local", type: "dynamic_tool", toolName: "mcp_botling_read_file", title: "Run mcp_botling_read_file", status: "running", input: { path: "a.txt" } },
    })).toEqual([]);
    expect(tr.translateForHead({
      type: "turn_item.updated",
      turnItem: { id: "t-local", type: "dynamic_tool", toolName: "mcp_botling_read_file", title: "Run mcp_botling_read_file", status: "failed", output: "missing" },
    })).toEqual([]);
    expect(tr.failedToolCount).toBe(1);

    // Non-local tool emits textBlock + toolUse, then toolResult, and next text starts a new textBlock.
    const started = tr.translateForHead({
      type: "turn_item.updated",
      turnItem: { id: "t-ext", type: "dynamic_tool", toolName: "botling.ext_demo__ping", title: "Demo Ping", status: "running", input: { msg: "hi" } },
    });
    expect(started).toEqual([
      { kind: "textBlock" },
      { kind: "toolUse", id: "t-ext", tool: "botling.ext_demo__ping", title: "Demo Ping", detail: '{"msg":"hi"}', input: { msg: "hi" }, parent: null },
    ]);
    expect(tr.translateForHead({
      type: "turn_item.updated",
      turnItem: { id: "t-ext", type: "dynamic_tool", toolName: "botling.ext_demo__ping", title: "Demo Ping", status: "completed", output: "pong" },
    })).toEqual([{ kind: "toolResult", id: "t-ext", output: "pong", failed: false, parent: null, launch: null }]);

    // Approval open + turn terminal cancels remaining open approval before emitting result.
    tr.translateForHead({
      type: "turn_item.updated",
      turnItem: { id: "ar-1", type: "approval_request", requestId: "req-1", requestKind: "command", prompt: "Run echo hi", title: "botling_run_command", input: { command: "echo hi" } },
    });
    expect(tr.translateForHead({
      type: "runtime_request.updated",
      runtimeRequest: { id: "req-1", kind: "command", status: "pending" },
    })).toEqual([
      { kind: "permission", requestId: "t3:req-1", tool: "command", summary: "Run echo hi", input: { command: "echo hi" } },
    ]);

    // Usage emitted once per turn.
    expect(tr.translateForHead({
      type: "provider_turn.updated",
      providerTurn: { turnTokenUsage: { usageStatus: "complete", inputTokens: 400, outputTokens: 100, cachedInputTokens: 150, cacheCreationTokens: 50 } },
    })).toEqual([{ kind: "usage", totalCost: 0, tokens: { input: 200, output: 100, cacheRead: 150, cacheWrite: 50 } }]);

    // Terminal event cancels open approval AND emits result; late events afterwards are dropped.
    const terminal = tr.translateForHead({ type: "turn.terminal", status: "completed" });
    expect(terminal).toEqual([
      { kind: "permissionCancelled", requestId: "t3:req-1" },
      { kind: "result", ok: true, how: "normal", failedTools: 1, text: "Hello world", error: "", subtype: "completed" },
    ]);
    expect(tr.translateForHead({ type: "message.updated", message: { id: "m2", role: "assistant", text: "late", streaming: false } }))
      .toEqual([]);
  });

  it("translates Worker events with delta-only usage, commentary reasoning, secret redaction, and ACP -32002 detection", () => {
    const tr = new AgyEventTranslator({ worker: true, suppressMirroredLocalTools: false });
    tr.beginTurn();

    expect(tr.translateForWorker({ type: "turn_item.updated", turnItem: { id: "r1", type: "reasoning", text: "plan", status: "completed", streaming: false } }))
      .toEqual([{ type: "textWhole", text: "plan", phase: "commentary" }]);

    // First usage update emits full delta; second cumulative update emits ONLY the positive delta!
    expect(tr.translateForWorker({
      type: "provider_turn.updated",
      providerTurn: { turnTokenUsage: { usageStatus: "partial", inputTokens: 100, outputTokens: 40, cachedInputTokens: 20, cacheCreationTokens: 0 } },
    })).toEqual([{ type: "usage", tokens: { input: 80, output: 40, cacheRead: 20, cacheWrite: 0 }, cost: 0 }]);

    expect(tr.translateForWorker({
      type: "provider_turn.updated",
      providerTurn: { turnTokenUsage: { usageStatus: "complete", inputTokens: 150, outputTokens: 70, cachedInputTokens: 50, cacheCreationTokens: 10 } },
    })).toEqual([{ type: "usage", tokens: { input: 10, output: 30, cacheRead: 30, cacheWrite: 10 }, cost: 0 }]);

    // Failure redacts secrets.
    const failed = tr.translateForWorker({
      type: "turn.terminal",
      status: "failed",
      failure: { message: "Auth failed with Bearer supersecret999 and sk-ant-api03-SECRETTOKEN12345" },
    });
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ type: "end", end: { how: "error" } });
    const errText = (failed[0] as Extract<typeof failed[number], { type: "end" }>).end.error ?? "";
    expect(errText).not.toContain("supersecret999");
    expect(errText).not.toContain("SECRETTOKEN12345");

    // ACP -32002 preserves AGY_CONVERSATION_GONE so Bot retries cleanly.
    const tr2 = new AgyEventTranslator({ worker: false });
    tr2.beginTurn();
    const gone = tr2.translateForHead({
      type: "turn.terminal",
      status: "failed",
      failure: { code: -32002, message: "Resource not found (-32002)" },
    });
    expect(gone[0]).toMatchObject({ kind: "result", ok: false, how: "error", error: AGY_CONVERSATION_GONE });
  });
});

describe("runtime.ts: ProviderInstanceId sanitization, ModelSelection wire format, and lazy T3BridgeRuntime", () => {
  it("sanitizes ProviderInstanceId to ^[a-zA-Z][a-zA-Z0-9_-]*$ (max 64 chars, no colons) and builds thought_level wire options", () => {
    const validRe = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
    for (const raw of ["bot:123:agy", "123-numeric", "with spaces/and:colons", "a".repeat(120), "", "constructor", "__proto__"]) {
      const id = sanitizeProviderInstanceId(raw);
      expect(validRe.test(id), `${raw} -> ${id}`).toBe(true);
      expect(id).not.toContain(":");
    }

    expect(buildAntigravityModelSelection("agy-head", "gemini-4-neon-xhigh", "xhigh")).toEqual({
      instanceId: "agy-head",
      model: "gemini-4-neon-xhigh",
      options: [{ id: "thought_level", value: "xhigh" }],
    });
    expect(buildAntigravityModelSelection("agy-head", "gemini-pro-orchestrator-neon", null)).toEqual({
      instanceId: "agy-head",
      model: "gemini-pro-orchestrator-neon",
    });
  });

  it("initializes lazily, configures HostProcess + disabled readKeyringSecret, and enforces CS-02 on dispose", async () => {
    const rtSrc = readFileSync(join(__dirname, "../../src/core/agent/t3-bridge/runtime.ts"), "utf8");
    expect(rtSrc).toContain("HostProcess.IsExecutable");
    expect(rtSrc).toContain("HostProcess.ExecutablePath");
    expect(rtSrc).toContain("readKeyringSecret");
    expect(rtSrc).toContain("disableDefaultInstructions: true");
    expect(rtSrc).toContain('mcpServerName: "botling"');
    expect(rtSrc).toContain("clientFileReads: false");

    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => { releaseGate = r; });
    const { runtime, records } = createMockRuntime({ openGate: () => gate });
    expect(runtime.isLoaded).toBe(false);

    const opening = runtime.openAntigravitySession({
      instanceId: "agy-test",
      threadId: "t1",
      providerSessionId: "ps1",
      cwd: "/tmp",
      acpHome: "/tmp",
      command: "/Users/x/.local/bin/agy",
      model: null,
      effort: null,
      resume: false,
      bypassPermissions: false,
      worker: false,
      specLocked: false,
      mcpSession: { serverName: "botling", endpoint: "http://127.0.0.1:1/mcp", authorizationHeader: "Bearer tok" },
      onEvent: () => {},
      permissionDisposition: () => "ask",
    });

    // CS-02: disposing while openAntigravitySession is awaiting must close the opened session and reject.
    const disposing = runtime.dispose();
    releaseGate();
    await expect(opening).rejects.toThrow(/disposed/i);
    await disposing;
    expect(records[0]?.closed).toBe(true);
    await expect(runtime.openAntigravitySession(records[0]!.input)).rejects.toThrow(/disposed/i);
  });
});

describe("T3AgyHead wired to UnifiedMcpAggregator", () => {
  it("prepares profile hooks (0o600) + skills, proxies external MCP over HTTP, handles thought_level xhigh & Orchestrator, inserts, hot-settings, epoch bump, and revoke", async () => {
    const cwd = temp("t3-agy-head-cwd-");
    const home = temp("t3-agy-head-home-");
    const skillRoot = temp("t3-agy-head-skills-");
    mkdirSync(join(skillRoot, "demo-skill"), { recursive: true });
    writeFileSync(join(skillRoot, "demo-skill", "SKILL.md"), "# Demo Skill\n");

    const upstreamUrl = await startUpstreamHttpMcp([
      { name: "ping", description: "Ping demo", handler: (args) => `pong:${String(args.msg ?? "")}` },
    ]);

    const agg = new UnifiedMcpAggregator();
    aggregators.push(agg);
    await agg.start();

    let activeRecord: MockSessionRecord | undefined;
    const { runtime, records } = createMockRuntime({
      onStartTurn: (rec, _turn, _turnId) => {
        activeRecord = rec;
        rec.emit({ type: "message.updated", message: { id: "m1", role: "assistant", text: "Hello from T3!", streaming: false } });
        rec.emit({
          type: "provider_turn.updated",
          providerTurn: { turnTokenUsage: { usageStatus: "complete", inputTokens: 120, outputTokens: 30, cachedInputTokens: 20 } },
        });
        rec.emit({ type: "turn.terminal", status: "completed" });
      },
    });

    const items: CodexItem[] = [];
    let exitedEvent: any = null;
    const head = new T3AgyHead(
      {
        command: "/Users/x/.local/bin/agy",
        cwd,
        acpHome: home,
        transport: "acp",
        sessionId: "orig-session",
        resume: false,
        model: "gemini-4-neon-xhigh",
        effort: "xhigh",
        bypassPermissions: true,
        systemPrompt: "Botling coordinator rules",
        skillRoots: [skillRoot],
        externalMcpSpecs: [
          { source: "claude-user", name: "demo", config: { type: "http", url: upstreamUrl } },
        ],
      },
      { onItem: (i) => items.push(i), onExit: (e) => { exitedEvent = e; } },
      { ensureMcpAggregator: async () => agg, ensureT3Runtime: () => runtime, skipRuntimeVerification: true },
    );
    heads.push(head);
    head.start();

    await waitFor(() => items.some((i) => i.kind === "init"));
    expect(records).toHaveLength(1);
    const rec = records[0]!;

    // Profile hooks.json written 0o600 + writeAgySkills materialized.
    const hooksPath = join(home, "config", "hooks.json");
    expect(existsSync(hooksPath)).toBe(true);
    expect(statSync(hooksPath).mode & 0o777).toBe(0o600);
    const hooksObj = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(hooksObj["botling-policy"]?.PreToolUse?.[0]?.matcher).toBeTruthy();
    expect(existsSync(join(home, "config", "skills", "demo-skill", "SKILL.md"))).toBe(true);

    // Session open parameters: botling MCP server, no clientFileReads, client-side permissionDisposition.
    expect(rec.input.mcpSession.serverName).toBe("botling");
    expect(rec.input.systemPrompt).toBe("Botling coordinator rules");
    expect(rec.input.permissionDisposition({}, { toolCall: { name: "run_command", title: "echo" } })).toBe("deny");
    expect(rec.input.permissionDisposition({}, { toolCall: { name: "invoke_subagent", title: "sub" } })).toBe("deny");
    expect(rec.input.permissionDisposition({}, { toolCall: { name: "mcp_botling_app_handoff", title: "Run mcp_botling_app_handoff" } })).toBe("allow");

    // Real HTTP MCP invocation against UnifiedMcpAggregator (including proxied external tool!).
    const endpoint = rec.input.mcpSession.endpoint;
    const token = rec.input.mcpSession.authorizationHeader.replace(/^Bearer\s+/, "");
    const listRes = await rpcPost(endpoint, token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(listRes.status).toBe(200);
    const toolNames = (listRes.body.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(toolNames).toContain("app_handoff");
    expect(toolNames).toContain("ext_demo__ping");
    expect(toolNames).not.toContain("app_notify_owner");

    // With bypassPermissions: true (Full permission), calling the proxied external tool succeeds over HTTP.
    const callRes = await rpcPost(endpoint, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "ext_demo__ping", arguments: { msg: "botling4" } },
    });
    expect(callRes.status).toBe(200);
    expect(callRes.body.result.isError).not.toBe(true);
    expect(callRes.body.result.content[0].text).toBe("pong:botling4");

    // Epoch before turn vs after turn: turn completion MUST bump MCP session epoch!
    const mcpSession = head.mcpSession as RegisteredMcpSession;
    const epochBefore = mcpSession.epoch;
    head.send("Say hello", "u-1");
    await waitFor(() => items.some((i) => i.kind === "result"));
    expect(activeRecord?.turns[0]).toMatchObject({ model: "gemini-4-neon-xhigh", effort: "xhigh" });
    expect(items.some((i) => i.kind === "delta" && i.text === "Hello from T3!")).toBe(true);
    expect(items.some((i) => i.kind === "usage")).toBe(true);
    expect(mcpSession.epoch).toBeGreaterThan(epochBefore);

    // Switching to Orchestrator model succeeds with zero -32602 error.
    head.config.model = "gemini-pro-orchestrator-neon";
    const beforeCount = items.filter((i) => i.kind === "result").length;
    head.send("Orchestrator turn", "u-2");
    await waitFor(() => items.filter((i) => i.kind === "result").length > beforeCount);
    expect(activeRecord?.turns[1]).toMatchObject({ model: "gemini-pro-orchestrator-neon", effort: "xhigh" });

    // Terminate revokes MCP session (subsequent HTTP call gets 401) and closes T3 session.
    await head.terminate(100);
    expect(rec.closed).toBe(true);
    expect(mcpSession.revoked).toBe(true);
    const afterRevoke = await rpcPost(endpoint, token, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    expect(afterRevoke.status).toBe(401);
    expect(exitedEvent).toMatchObject({ expected: true });
  });

  it("cancels open approvals and bumps MCP epoch on interrupt, supports offerInsert on tool results, and enforces strict resume identity", async () => {
    const cwd = temp("t3-agy-int-cwd-");
    const home = temp("t3-agy-int-home-");
    const agg = new UnifiedMcpAggregator();
    aggregators.push(agg);
    await agg.start();

    const { runtime, records } = createMockRuntime();
    const items: CodexItem[] = [];
    const head = new T3AgyHead(
      {
        command: "/Users/x/.local/bin/agy",
        cwd,
        acpHome: home,
        transport: "acp",
        sessionId: "orig",
        resume: false,
        bypassPermissions: false,
        routines: () => ({ ok: true }),
      },
      { onItem: (i) => items.push(i), onExit: () => {} },
      { ensureMcpAggregator: async () => agg, ensureT3Runtime: () => runtime, skipRuntimeVerification: true },
    );
    heads.push(head);
    head.start();
    await waitFor(() => items.some((i) => i.kind === "init"));
    const rec = records[0]!;
    const mcpSession = head.mcpSession!;

    // Start a turn that stays open and opens an approval card + receives an offerInsert.
    head.send("Long turn", "u-long");
    await waitFor(() => rec.turns.length === 1);
    expect(head.offerInsert("ins-1", "please check tests too")).toBe(true);
    // Calling app_routines over HTTP picks up the offered insert text!
    const endpoint = rec.input.mcpSession.endpoint;
    const token = rec.input.mcpSession.authorizationHeader.replace(/^Bearer\s+/, "");
    const routineRes = await rpcPost(endpoint, token, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "app_routines", arguments: { operation: "list" } },
    });
    expect(routineRes.status).toBe(200);
    expect(routineRes.body.result.content.some((c: any) => String(c.text).includes("please check tests too"))).toBe(true);
    expect(items.some((i) => i.kind === "inserted" && i.id === "ins-1")).toBe(true);

    // Open an approval card, then interrupt -> permissionCancelled emitted & MCP epoch bumped.
    rec.emit({ type: "runtime_request.updated", runtimeRequest: { id: "perm-9", kind: "command", status: "pending" } });
    expect(items.some((i) => i.kind === "permission" && i.requestId === "t3:perm-9")).toBe(true);
    const epochBeforeInt = mcpSession.epoch;
    rec.emit({
      type: "provider_turn.updated",
      providerTurn: { id: "other-thread-turn", status: "running", providerThreadId: "other-thread", ordinal: 1 },
    });
    rec.emit({
      type: "provider_turn.updated",
      providerTurn: { id: "other-ordinal-turn", status: "running", providerThreadId: `pt-${rec.session.nativeThreadId}`, ordinal: 2 },
    });
    rec.emit({
      type: "provider_turn.updated",
      providerTurn: { id: "settled-turn", status: "completed", providerThreadId: `pt-${rec.session.nativeThreadId}`, ordinal: 1 },
    });
    head.interrupt();
    expect(items.some((i) => i.kind === "permissionCancelled" && i.requestId === "t3:perm-9")).toBe(true);
    expect(mcpSession.epoch).toBeGreaterThan(epochBeforeInt);
    expect(rec.interrupts).toEqual(["turn-1"]);

    // Strict resume mismatch must fail closed without emitting init.
    const { runtime: rtMismatch } = createMockRuntime({ nativeThreadId: "different-session-id" });
    const badItems: CodexItem[] = [];
    let badExit: any = null;
    const badHead = new T3AgyHead(
      { command: "/Users/x/.local/bin/agy", cwd, acpHome: home, transport: "acp", sessionId: "expected-session-id", resume: true },
      { onItem: (i) => badItems.push(i), onExit: (e) => { badExit = e; } },
      { ensureMcpAggregator: async () => agg, ensureT3Runtime: () => rtMismatch, skipRuntimeVerification: true },
    );
    heads.push(badHead);
    badHead.start();
    await waitFor(() => badExit !== null);
    expect(badItems.some((i) => i.kind === "init")).toBe(false);
    expect(badExit.stderr).toContain("identity");
  });
});

describe("T3AgyWorkerAdapter wired to UnifiedMcpAggregator", () => {
  it("enforces specLocked, persists per-handoff model/effort across follow-ups, handles approvals & app_notify_owner, and revokes on cleanup", async () => {
    const cwd = temp("t3-agy-worker-cwd-");
    const home = temp("t3-agy-worker-home-");
    mkdirSync(join(cwd, "spec"), { recursive: true });
    writeFileSync(join(cwd, "spec", "model.tla"), "---- MODULE model ----\n====\n");

    const agg = new UnifiedMcpAggregator();
    aggregators.push(agg);
    await agg.start();

    const { runtime, records } = createMockRuntime();
    const events: CodexItem[] = [];
    const reports: Array<{ id: string; text: string; run: number }> = [];
    const notes: string[] = [];

    const config: AgyConfig = {
      command: "/Users/x/.local/bin/agy",
      cwd,
      acpHome: home,
      transport: "acp",
      sessionId: "owner-session",
      resume: false,
      model: "gemini-4-neon-high",
      effort: "medium",
      bypassPermissions: true,
      specWriters: ["opus"],
      systemPrompt: "coordinator",
      workerInstructions: "worker instructions",
    };

    const adapter = new T3AgyWorkerAdapter(
      config,
      { ensureMcpAggregator: async () => agg, ensureT3Runtime: () => runtime, skipRuntimeVerification: true },
      { item: (i) => events.push(i), processStartTime: () => "start-1" },
    );
    const workers = new AgyWorkers(
      config,
      (i) => events.push(i),
      (id, text, run) => reports.push({ id, text, run }),
      () => { throw new Error("legacy factory must not be called"); },
      (opts) => new WorkerCore({ ...opts, note: (_n, text) => { notes.push(text); return true; } }),
      adapter,
    );
    managers.push(workers);

    // Rejects Claude engine and invalid effort.
    await expect(workers.tool("app_handoff", { instructions: "bad", engine: "claude" })).rejects.toThrow(/Claude is forbidden/i);
    await expect(workers.tool("app_handoff", { instructions: "bad", effort: "max" })).rejects.toThrow(/Unsupported Antigravity worker effort/i);

    // Handoff with explicit model + xhigh effort.
    const handed = await workers.tool("app_handoff", {
      instructions: "inspect repo",
      model: "gemini-pro-orchestrator-neon",
      effort: "xhigh",
    });
    await waitFor(() => records.length === 1 && records[0]!.turns.length === 1);
    const rec1 = records[0]!;
    expect(rec1.input.worker).toBe(true);
    expect(rec1.input.specLocked).toBe(true);
    expect(rec1.input.mcpSession.serverName).toBe("botling");
    expect(rec1.turns[0]).toMatchObject({ model: "gemini-pro-orchestrator-neon", effort: "xhigh" });

    // Worker profile hooks.json written 0o600.
    const workerHooks = join(home, "workers", handed.task_id, "config", "hooks.json");
    expect(statSync(workerHooks).mode & 0o777).toBe(0o600);

    // Worker MCP tools/list: has app_notify_owner & write_file, NEVER app_handoff!
    const ep1 = rec1.input.mcpSession.endpoint;
    const tok1 = rec1.input.mcpSession.authorizationHeader.replace(/^Bearer\s+/, "");
    const list1 = await rpcPost(ep1, tok1, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const wTools = (list1.body.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(wTools).toContain("app_notify_owner");
    expect(wTools).toContain("write_file");
    expect(wTools).not.toContain("app_handoff");

    // specLocked blocks write_file into spec/ at runtime with SPEC_DENIED (tools/list unchanged!).
    const specRes = await rpcPost(ep1, tok1, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "spec/model.tla", content: "hacked" } },
    });
    expect(specRes.status).toBe(200);
    expect(specRes.body.result.isError).toBe(true);
    expect(specRes.body.result.content[0].text).toBe(SPEC_DENIED);

    // app_notify_owner succeeds over HTTP MCP!
    const notifyRes = await rpcPost(ep1, tok1, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "app_notify_owner", arguments: { kind: "report", message: "milestone 1" } },
    });
    expect(notifyRes.status).toBe(200);
    expect(notifyRes.body.result.isError).not.toBe(true);
    expect(notes.some((n) => n.includes("milestone 1"))).toBe(true);

    // Approval card exact canonical input check: tampered input refused, exact input accepted.
    rec1.emit({
      type: "turn_item.updated",
      turnItem: { id: "ar-w1", type: "approval_request", requestId: "wreq-1", requestKind: "command", prompt: "echo ok", input: { command: "echo ok" } },
    });
    rec1.emit({ type: "runtime_request.updated", runtimeRequest: { id: "wreq-1", kind: "command", status: "pending" } });
    const cardId = `worker:${handed.task_id}:1:wreq-1`;
    expect(workers.answer(cardId, true, { command: "rm -rf /" })).toBe(false);
    expect(workers.answer(cardId, true, { command: "echo ok" })).toBe(true);
    expect(rec1.responses).toEqual([{ requestId: "wreq-1", decision: "accept" }]);

    // Complete run 1 -> session closed & MCP session revoked!
    rec1.emit({ type: "message.updated", message: { id: "wm1", role: "assistant", text: "Done run 1", streaming: false } });
    rec1.emit({ type: "turn.terminal", status: "completed" });
    await waitFor(() => reports.length === 1);
    expect(rec1.closed).toBe(true);
    const afterCleanup = await rpcPost(ep1, tok1, { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
    expect(afterCleanup.status).toBe(401);

    // Follow-up via app_send_message persists per-handoff model + effort override AND resumes conversation!
    workers.beginReport(handed.task_id, 1);
    await workers.tool("app_task_checkpoint", { task_id: handed.task_id, run: 1, outcome: "blocked", evidence: "need step 2" });
    await workers.tool("app_send_message", { task_id: handed.task_id, run: 1, message: "do step 2" });
    await waitFor(() => records.length === 2 && records[1]!.turns.length === 1);
    expect(records[1]!.input.resume).toBe(true);
    expect(records[1]!.input.initialNativeThreadId).toBe(rec1.session.nativeThreadId);
    expect(records[1]!.turns[0]).toMatchObject({ model: "gemini-pro-orchestrator-neon", effort: "xhigh" });
    expect(await workers.cancelTask(handed.task_id)).toBe(true);
    expect(records[1]!.interrupts).toEqual(["turn-2"]);
    expect(records[1]!.closed).toBe(true);
  });
});

describe("Feature flag routing (engineBackend.agy) and lazy CoreT3Services", () => {
  it("keeps legacy AgyAcpHead with zero aggregator/t3 startup by default, and routes to T3AgyHead when engineBackend.agy === 't3'", async () => {
    const dataDir = temp("t3-agy-flag-data-");
    const folder = temp("t3-agy-flag-proj-");
    const home = temp("t3-agy-flag-home-");
    const ledger = new ProcessLedger(join(dataDir, "children.json"));
    const services = new CoreT3Services({ ledger });
    t3ServicesList.push(services);
    expect(services.started).toBe(false);

    const legacyStartSpy = vi.spyOn(AgyAcpHead.prototype, "start").mockImplementation(function (this: AgyAcpHead) {
      this.running = true;
    });
    const t3StartSpy = vi.spyOn(T3AgyHead.prototype, "start").mockImplementation(function (this: T3AgyHead) {
      this.running = true;
    });

    let backend: "legacy" | "t3" = "legacy";
    const makeBot = (label: string) => {
      const storeDir = join(dataDir, `bot-store-${label}`);
      mkdirSync(storeDir, { recursive: true });
      writeFileSync(join(storeDir, "bot.json"), JSON.stringify({ engine: "agy", heads: { engines: ["agy"] } }));
      return new Bot({
        profile: {
          id: `bot-agy-flag-${label}`,
          name: "AgyBot",
          folder,
          storeDir,
          memoryPath: ".bot/memory.md",
          avatar: "triangle",
          role: "manager",
          tools: [],
          job: null,
          problem: null,
        },
        engine: "agy",
        headConfig: () => { throw new Error("unused"); },
        agyConfig: (_p, c) => ({ ...c, command: "/Users/x/.local/bin/agy", transport: "acp", acpHome: home }),
        prompts: () => ({
          system: "sys",
          codexWorkerSystem: "worker",
          headsRule: "",
          wake: "wake",
          tidy: "tidy",
          handoff: "handoff",
          resume: "resume",
        }),
        ledger,
        emit: () => {},
        log: () => {},
        approvalTimeoutMs: 60_000,
        idleMs: 60_000,
        interruptGraceMs: 500,
        deferStartup: true,
        launch: () => ({ subagentHourCache: false, engineBackends: { claude: "legacy", codex: "legacy", agy: backend } }),
        t3Services: () => services,
      });
    };

    // Default "legacy" -> instantiates AgyAcpHead, NEVER starts CoreT3Services!
    const botLegacy = makeBot("legacy");
    const headLegacy = botLegacy.ensureHead();
    expect(headLegacy).toBeInstanceOf(AgyAcpHead);
    expect(isAgyHead(headLegacy)).toBe(true);
    expect(legacyStartSpy).toHaveBeenCalledTimes(1);
    expect(t3StartSpy).toHaveBeenCalledTimes(0);
    expect(services.started).toBe(false);

    // Flip to "t3" -> instantiates T3AgyHead!
    backend = "t3";
    const botT3 = makeBot("t3");
    const headT3 = botT3.ensureHead();
    expect(headT3).toBeInstanceOf(T3AgyHead);
    expect(isAgyHead(headT3)).toBe(true);
    expect(t3StartSpy).toHaveBeenCalledTimes(1);
    expect(isAgyHead({})).toBe(false);

    // Lazy aggregator starts on demand and closes cleanly on CoreT3Services.close().
    const agg = await services.ensureMcpAggregator();
    expect(services.started).toBe(true);
    expect(agg.port).toBeGreaterThan(0);
    await services.close();
    await expect(services.ensureMcpAggregator()).rejects.toThrow(/closed/i);
  });
});
