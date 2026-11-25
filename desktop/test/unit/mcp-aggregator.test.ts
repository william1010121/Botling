// Botling 4 Phase 1B-2a: UnifiedMcpAggregator HTTP security, epoch revocation,
// KV prompt-cache freezing, scope/specLocked enforcement, single-use approvals,
// and built-in vs proxied routing.
import { request as httpRequest } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appTools, workerAppTools } from "../../src/core/app-tools/registry";
import { canonicalExternalMcpHash } from "../../src/core/agent/external-mcp";
import {
  ExternalMcpProxyPool,
  McpValidationError,
  UnifiedMcpAggregator,
  type McpToolDefinition,
} from "../../src/core/agent/mcp-aggregator";
import { SPEC_DENIED } from "../../src/core/spec-guard";
import { tempDir, until } from "../helpers";

interface RawHttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

interface JsonRpcResponse {
  jsonrpc: string;
  id: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function sendRaw(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {},
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const bodyBuf =
      options.body === undefined
        ? undefined
        : Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body, "utf8");
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (bodyBuf !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
      headers["Content-Length"] = String(bodyBuf.byteLength);
    }
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: options.method ?? "POST",
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (bodyBuf !== undefined) req.write(bodyBuf);
    req.end();
  });
}

async function rpcCall(
  url: string,
  token: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; text: string; json: JsonRpcResponse | null }> {
  const res = await sendRaw(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  let json: JsonRpcResponse | null = null;
  if (res.text.trim()) {
    try {
      json = JSON.parse(res.text) as JsonRpcResponse;
    } catch {
      json = null;
    }
  }
  return { status: res.status, text: res.text, json };
}

function writeMockStdioServer(dir: string): string {
  const scriptPath = join(dir, "mock-stdio-mcp.mjs");
  writeFileSync(
    scriptPath,
    `import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

let callCount = 0;
const toolsFile = process.env.MOCK_TOOLS_FILE || "";
const defaultTools = [
  {
    name: "zeta_echo",
    description: "Echo payload from mock stdio server.",
    inputSchema: {
      required: ["msg"],
      properties: { z: { type: "string" }, a: { type: "string" }, msg: { type: "string" } },
      type: "object",
      additionalProperties: false,
    },
  },
  {
    name: "alpha_ping",
    description: "Ping mock stdio server.",
    inputSchema: {
      properties: { b: { type: "number" }, a: { type: "string" } },
      type: "object",
      additionalProperties: false,
    },
  },
];

function currentTools() {
  if (toolsFile) {
    return JSON.parse(readFileSync(toolsFile, "utf8"));
  }
  return defaultTools;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-stdio", version: "1.0.0" },
      },
    }) + "\\n");
    return;
  }
  if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { tools: currentTools() },
    }) + "\\n");
    return;
  }
  if (req.method === "tools/call") {
    callCount += 1;
    const name = req.params?.name;
    const args = req.params?.arguments ?? {};
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        isError: false,
        content: [{ type: "text", text: JSON.stringify({ tool: name, args, pid: process.pid, callCount }) }],
      },
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0",
    id: req.id,
    error: { code: -32601, message: "Unknown method" },
  }) + "\\n");
});
`,
  );
  return scriptPath;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

describe("UnifiedMcpAggregator HTTP security & authentication", () => {
  it("keeps local-only views off HTTP and rechecks a native cancellation after approval", async () => {
    const aggregator = new UnifiedMcpAggregator({ maxBodyBytes: 256 });
    cleanups.push(() => aggregator.close());
    await aggregator.start();
    let approve!: (decision: "allow") => void;
    let approvalStarted!: () => void;
    const requested = new Promise<void>(resolve => { approvalStarted = resolve; });
    const decision = new Promise<"allow">(resolve => { approve = resolve; });
    const approvedSignal = new AbortController();
    const calls: string[] = [];
    const session = await aggregator.registerSession({
      scope: "worker", localOnly: true, allowPathToken: true,
      builtInTools: [
        { name: "app_notify_owner", description: "Owner only.", inputSchema: { type: "object" } },
        { name: "app_handoff", description: "Coordinator only.", inputSchema: { type: "object" } },
      ],
      checkApproval: ({ signal }) => {
        if (signal !== approvedSignal.signal) return "allow";
        approvalStarted();
        return decision;
      },
      onBuiltInToolCall: async name => { calls.push(name); return "delivered"; },
    });
    const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await rpcCall(session.url, session.token, rpc)).status).toBe(401);
    expect((await rpcCall(`${session.url}/${session.token}`, session.token, rpc)).status).toBe(404);
    const epoch = session.epoch;
    const pending = session.callTool("app_notify_owner", {}, epoch, approvedSignal.signal);
    await requested;
    approvedSignal.abort();
    approve("allow");
    await expect(pending).resolves.toBeUndefined();
    expect(calls).toEqual([]);
    const next = new AbortController().signal;
    await expect(session.callTool("app_handoff", {}, epoch, next)).resolves.toBeUndefined();
    await expect(session.callTool("app_notify_owner", { text: "字".repeat(100) }, epoch, next)).resolves.toBeUndefined();
    session.bumpEpoch();
    await expect(session.callTool("app_notify_owner", {}, epoch, next)).resolves.toBeUndefined();
    await expect(session.callTool("app_notify_owner", {}, session.epoch, next)).resolves.toEqual({
      content: [{ type: "text", text: "delivered" }],
      isError: false,
    });
    await session.revoke();
    await expect(session.callTool("app_notify_owner", {}, session.epoch, next)).resolves.toBeUndefined();
    expect(calls).toEqual(["app_notify_owner"]);
  });

  it("keeps native names limited to a single authorized upstream with no built-in tools", async () => {
    const aggregator = new UnifiedMcpAggregator();
    cleanups.push(() => aggregator.close());
    await aggregator.start();
    const server = { source: "project", name: "example", config: { command: "fixture" } } as const;
    const native = { scope: "head", nativeToolNames: true } as const;
    const error = "A native-name MCP view must serve exactly one upstream and no built-in tools.";
    await expect(aggregator.registerSession(native)).rejects.toThrow(error);
    await expect(aggregator.registerSession({ ...native, externalServers: [server, { ...server, name: "another" }] })).rejects.toThrow(error);
    await expect(aggregator.registerSession({
      ...native, externalServers: [server],
      builtInTools: [{ name: "echo_tool", description: "Echo", inputSchema: { type: "object" } }],
    })).rejects.toThrow(error);
    await expect(aggregator.registerSession({ ...native, scope: "worker", externalServers: [server] })).rejects.toThrow(error);
  });

  it("binds strictly to 127.0.0.1, rejects Origin headers (403), bad method (405), bad path (404), bad auth (401), bad content-type (415), and bad JSON (400)", async () => {
    const aggregator = new UnifiedMcpAggregator();
    cleanups.push(() => aggregator.close());

    const started = await aggregator.start();
    expect(started.host).toBe("127.0.0.1");
    expect(started.port).toBeGreaterThan(0);
    expect(started.url).toBe(`http://127.0.0.1:${started.port}/mcp`);

    const session = await aggregator.registerSession({
      scope: "head",
      builtInTools: [
        { name: "echo_tool", description: "Echo", inputSchema: { type: "object", properties: { msg: { type: "string" } } } },
      ],
      onBuiltInToolCall: async (_name, args) => ({ ok: true, args }),
    });
    expect(session.url).toBe(started.url);
    expect(session.token.length).toBeGreaterThanOrEqual(32);
    expect(session.epoch).toBe(1);

    const pingPayload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

    // Any Origin header (even localhost or empty string) must be rejected with HTTP 403.
    for (const origin of ["https://evil.example", "http://127.0.0.1:3000", ""]) {
      const res = await sendRaw(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
          Origin: origin,
        },
        body: pingPayload,
      });
      expect(res.status, `origin=${JSON.stringify(origin)}`).toBe(403);
    }

    // OPTIONS with Origin also gets 403; GET/OPTIONS without Origin get 405.
    const optWithOrigin = await sendRaw(session.url, { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
    expect(optWithOrigin.status).toBe(403);
    const getRes = await sendRaw(session.url, { method: "GET", headers: { Authorization: `Bearer ${session.token}` } });
    expect(getRes.status).toBe(405);

    // Wrong path -> 404.
    const wrongPath = await sendRaw(`http://127.0.0.1:${started.port}/other`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
      body: pingPayload,
    });
    expect(wrongPath.status).toBe(404);

    // Missing / malformed / wrong Bearer token -> 401.
    for (const auth of [undefined, "", "Basic abcdef", "Bearer short", `Bearer ${"a".repeat(session.token.length)}`]) {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (auth !== undefined) headers.Authorization = auth;
      const res = await sendRaw(session.url, { method: "POST", headers, body: pingPayload });
      expect(res.status, `auth=${String(auth)}`).toBe(401);
    }

    // Unauthenticated notification is also rejected with 401.
    const unauthNotif = await sendRaw(session.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(unauthNotif.status).toBe(401);

    // Missing or non-JSON Content-Type -> 415.
    for (const ct of [undefined, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
      const headers: Record<string, string> = { Authorization: `Bearer ${session.token}` };
      if (ct !== undefined) headers["Content-Type"] = ct;
      const res = await sendRaw(session.url, { method: "POST", headers, body: pingPayload });
      expect(res.status, `content-type=${String(ct)}`).toBe(415);
    }

    // Valid charset Content-Type works.
    const okPing = await sendRaw(session.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json; charset=utf-8" },
      body: pingPayload,
    });
    expect(okPing.status).toBe(200);
    expect(JSON.parse(okPing.text)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });

    // Authenticated notification returns 202 with empty body.
    const okNotif = await rpcCall(session.url, session.token, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(okNotif.status).toBe(202);
    expect(okNotif.text).toBe("");

    // Malformed JSON and invalid JSON-RPC envelope -> 400.
    const badJson = await sendRaw(session.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
      body: "{bad-json",
    });
    expect(badJson.status).toBe(400);
    const badEnvelope = await rpcCall(session.url, session.token, { jsonrpc: "1.0", id: 1, method: "ping" });
    expect(badEnvelope.status).toBe(400);

    // Unsupported MCP method -> JSON-RPC -32601.
    const badMethod = await rpcCall(session.url, session.token, { jsonrpc: "2.0", id: 2, method: "resources/list" });
    expect(badMethod.status).toBe(200);
    expect(badMethod.json?.error?.code).toBe(-32601);
  });

  it("enforces UTF-8 byte body size limit including multi-byte CJK payloads (L-005)", async () => {
    const maxBodyBytes = 256;
    const aggregator = new UnifiedMcpAggregator({ maxBodyBytes });
    cleanups.push(() => aggregator.close());
    await aggregator.start();

    const session = await aggregator.registerSession({
      scope: "head",
      builtInTools: [{ name: "echo_tool", description: "Echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }],
      onBuiltInToolCall: async (_name, args) => args,
    });

    // Build payload whose UTF-8 byte length is EXACTLY maxBodyBytes -> must succeed.
    const prefix = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo_tool","arguments":{"text":"';
    const suffix = '"}}}';
    const exactFill = maxBodyBytes - Buffer.byteLength(prefix + suffix, "utf8");
    const exactBody = `${prefix}${"a".repeat(exactFill)}${suffix}`;
    expect(Buffer.byteLength(exactBody, "utf8")).toBe(maxBodyBytes);
    const exactRes = await sendRaw(session.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
      body: exactBody,
    });
    expect(exactRes.status).toBe(200);

    // Build CJK payload where JS string .length < maxBodyBytes, but UTF-8 byteLength > maxBodyBytes -> must return 413!
    const cjkBody = `${prefix}${"中".repeat(60)}${suffix}`;
    expect(cjkBody.length).toBeLessThan(maxBodyBytes);
    expect(Buffer.byteLength(cjkBody, "utf8")).toBeGreaterThan(maxBodyBytes);
    const cjkRes = await sendRaw(session.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
      body: cjkBody,
    });
    expect(cjkRes.status).toBe(413);
  });

  it("immediately rejects revoked sessions, stale epochs, and mid-await revocation/epoch-bump races (CS-02)", async () => {
    const aggregator = new UnifiedMcpAggregator();
    cleanups.push(() => aggregator.close());
    await aggregator.start();

    let releaseApproval: ((decision: "allow" | "deny") => void) | null = null;
    let approvalEntered = false;
    let handlerCalls = 0;

    const session = await aggregator.registerSession({
      scope: "head",
      builtInTools: [{ name: "guarded_tool", description: "Guarded", inputSchema: { type: "object", properties: {} } }],
      checkApproval: () =>
        new Promise((resolve) => {
          approvalEntered = true;
          releaseApproval = resolve;
        }),
      onBuiltInToolCall: async () => {
        handlerCalls += 1;
        return "executed";
      },
    });

    // Start in-flight call that blocks inside checkApproval await.
    const inFlightBump = rpcCall(session.url, session.token, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "guarded_tool", arguments: {} },
    });
    await until(() => approvalEntered, { what: "approval entry" });

    // Bump epoch while call is suspended on await -> must reject with HTTP 403 and NEVER execute handler!
    const oldToken = session.token;
    const bumped = session.bumpEpoch({ rotateToken: true });
    expect(bumped.epoch).toBe(2);
    expect(bumped.token).not.toBe(oldToken);
    releaseApproval!("allow");

    const bumpRes = await inFlightBump;
    expect(bumpRes.status).toBe(403);
    expect(handlerCalls).toBe(0);

    // Old rotated token is immediately rejected with HTTP 401.
    const oldTokenRes = await rpcCall(session.url, oldToken, { jsonrpc: "2.0", id: 11, method: "ping" });
    expect(oldTokenRes.status).toBe(401);

    // Stale X-Botling-Epoch header with new token is rejected with HTTP 403.
    const staleEpochRes = await rpcCall(
      session.url,
      bumped.token,
      { jsonrpc: "2.0", id: 12, method: "ping" },
      { "X-Botling-Epoch": "1" },
    );
    expect(staleEpochRes.status).toBe(403);

    // Current epoch works.
    const validEpochRes = await rpcCall(
      session.url,
      bumped.token,
      { jsonrpc: "2.0", id: 13, method: "ping" },
      { "X-Botling-Epoch": "2" },
    );
    expect(validEpochRes.status).toBe(200);

    // Now test full session revocation during an in-flight approval await -> HTTP 401 and handler never runs!
    approvalEntered = false;
    releaseApproval = null;
    const inFlightRevoke = rpcCall(session.url, bumped.token, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "guarded_tool", arguments: {} },
    });
    await until(() => approvalEntered, { what: "second approval entry" });
    await session.revoke();
    expect(session.revoked).toBe(true);
    releaseApproval!("allow");

    const revokeRes = await inFlightRevoke;
    expect(revokeRes.status).toBe(401);
    expect(handlerCalls).toBe(0);

    // Future requests after revoke return HTTP 401.
    const afterRevoke = await rpcCall(session.url, bumped.token, { jsonrpc: "2.0", id: 15, method: "ping" });
    expect(afterRevoke.status).toBe(401);
  });
});

describe("UnifiedMcpAggregator KV Prompt Cache rules & session-frozen tools/list", () => {
  it("enforces deterministic ordering, canonical frozen schemas, listChanged=false, and byte-identical session-frozen tools/list after pool updates", async () => {
    const dir = tempDir("mcp-agg-cache");
    const mockScript = writeMockStdioServer(dir);
    const toolsFileA = join(dir, "tools-a.json");
    writeFileSync(
      toolsFileA,
      JSON.stringify([
        {
          name: "z_tool",
          description: "Z tool",
          inputSchema: { required: ["b"], properties: { z: { type: "string" }, b: { type: "number" } }, type: "object" },
        },
        {
          name: "a_tool",
          description: "A tool",
          inputSchema: { properties: { y: { type: "boolean" }, a: { type: "string" } }, type: "object" },
        },
      ]),
    );

    const pool = new ExternalMcpProxyPool({ idleTimeoutMs: 5_000, terminateGraceMs: 200 });
    const aggregator = new UnifiedMcpAggregator({ pool });
    cleanups.push(() => aggregator.close());
    cleanups.push(() => pool.close());
    await aggregator.start();

    const extConfig = { command: process.execPath, args: [mockScript], env: { MOCK_TOOLS_FILE: toolsFileA } };
    const pluginConfig = { command: process.execPath, args: [mockScript, "--plugin"] };

    const builtIns: McpToolDefinition[] = [
      {
        name: "z_builtin",
        description: "Built-in Z",
        inputSchema: { required: ["k"], properties: { z: { type: "string" }, k: { type: "string" } }, type: "object", additionalProperties: false },
      },
      {
        name: "a_builtin",
        description: "Built-in A",
        inputSchema: { properties: { d: { type: "string" }, c: { type: "string" } }, type: "object", additionalProperties: false },
      },
    ];

    const sessionA = await aggregator.registerSession({
      scope: "head",
      builtInTools: builtIns,
      externalServers: [
        { source: "plugin", name: "plugin_demo_srv", config: pluginConfig },
        { source: "claude-user", name: "beta", config: extConfig, expectedConfigHash: canonicalExternalMcpHash(extConfig) },
      ],
      onBuiltInToolCall: async (name, args) => ({ builtin: name, args }),
    });

    // initialize advertises protocol 2025-03-26 and listChanged: false.
    const initRes = await rpcCall(sessionA.url, sessionA.token, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(initRes.status).toBe(200);
    expect(initRes.json?.result).toEqual({
      protocolVersion: "2025-03-26",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "botling", version: "4.0.0" },
    });

    const list1 = await rpcCall(sessionA.url, sessionA.token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list1.status).toBe(200);
    const tools1 = (list1.json?.result?.tools as McpToolDefinition[]) ?? [];

    // Deterministic order: built-ins sorted canonically FIRST, then proxied tools sorted canonically by full name.
    expect(tools1.map((t) => t.name)).toEqual([
      "a_builtin",
      "z_builtin",
      "ext_beta__a_tool",
      "ext_beta__z_tool",
      "plugin_demo_srv__alpha_ping",
      "plugin_demo_srv__zeta_echo",
    ]);

    // Canonical deep-sorted schema keys and recursively frozen in memory.
    expect(Object.isFrozen(sessionA.tools)).toBe(true);
    expect(Object.isFrozen(sessionA.tools[0])).toBe(true);
    expect(Object.isFrozen(sessionA.tools[0]!.inputSchema)).toBe(true);
    expect(Object.keys(tools1[1]!.inputSchema)).toEqual(["additionalProperties", "properties", "required", "type"]);
    expect(Object.keys(tools1[1]!.inputSchema.properties as Record<string, unknown>)).toEqual(["k", "z"]);
    expect(Object.keys(tools1[3]!.inputSchema.properties as Record<string, unknown>)).toEqual(["b", "z"]);

    // Mutate tools on disk and register a NEW session B with an additional external server in the same pool.
    writeFileSync(
      toolsFileA,
      JSON.stringify([
        { name: "brand_new_tool", description: "New", inputSchema: { type: "object", properties: {} } },
      ]),
    );
    const extraConfig = { command: process.execPath, args: [mockScript, "--extra"], env: { MOCK_TOOLS_FILE: toolsFileA } };
    const sessionB = await aggregator.registerSession({
      scope: "head",
      builtInTools: builtIns,
      externalServers: [
        { source: "claude-user", name: "gamma", config: extraConfig, expectedConfigHash: canonicalExternalMcpHash(extraConfig) },
      ],
      onBuiltInToolCall: async (name, args) => ({ builtin: name, args }),
    });

    // Session B sees the newly added server/tool.
    const listB = await rpcCall(sessionB.url, sessionB.token, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(((listB.json?.result?.tools as McpToolDefinition[]) ?? []).map((t) => t.name)).toEqual([
      "a_builtin",
      "z_builtin",
      "ext_gamma__brand_new_tool",
    ]);

    // Session A's tools/list MUST remain byte-identical to its initial frozen snapshot!
    const list2 = await rpcCall(sessionA.url, sessionA.token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list2.text).toBe(list1.text);

    // Session A cannot call Session B's newly added tool (fail-closed against session A's frozen allowlist).
    const crossCall = await rpcCall(sessionA.url, sessionA.token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "ext_gamma__brand_new_tool", arguments: {} },
    });
    expect(crossCall.json?.error?.code).toBe(-32602);

    // Session A routes built-in and proxied tools cleanly.
    const builtinCall = await rpcCall(sessionA.url, sessionA.token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "a_builtin", arguments: { c: "hello" } },
    });
    expect(builtinCall.status).toBe(200);
    expect(builtinCall.json?.result?.isError).toBe(false);
    const builtinContent = (builtinCall.json?.result?.content as Array<{ text: string }>)[0]!.text;
    expect(JSON.parse(builtinContent)).toEqual({ builtin: "a_builtin", args: { c: "hello" } });

    const proxyCall = await rpcCall(sessionA.url, sessionA.token, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "plugin_demo_srv__zeta_echo", arguments: { msg: "from-agg" } },
    });
    expect(proxyCall.status).toBe(200);
    expect(proxyCall.json?.result?.isError).toBe(false);
    const proxyContent = (proxyCall.json?.result?.content as Array<{ text: string }>)[0]!.text;
    expect(JSON.parse(proxyContent)).toMatchObject({ tool: "zeta_echo", args: { msg: "from-agg" } });
  });
});

describe("UnifiedMcpAggregator scopes, specLocked, approvals, CS-01, and namespace collisions", () => {
  it("enforces head/worker/lean scopes, specLocked without altering tools/list, single-use grants, and CS-01 prototype-key safety", async () => {
    const dir = tempDir("mcp-agg-scopes");
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "spec", "models"), { recursive: true });
    const mockScript = writeMockStdioServer(dir);
    const extCfg = { command: process.execPath, args: [mockScript] };

    const aggregator = new UnifiedMcpAggregator({ poolOptions: { idleTimeoutMs: 50, terminateGraceMs: 200 } });
    cleanups.push(() => aggregator.close());
    await aggregator.start();

    let locked = false;
    let executedWrites = 0;

    // Worker scope: omits coordinator-only app tools and omits external servers without allowInWorker: true.
    const workerSession = await aggregator.registerSession({
      scope: "worker",
      cwd: repo,
      specLocked: () => locked,
      builtInTools: [
        ...workerAppTools("agy"),
        appTools("agy").find((t) => t.name === "app_handoff")!,
        appTools("agy").find((t) => t.name === "app_note_edit")!,
        { name: "write_file", description: "Write", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } },
        { name: "run_command", description: "Run", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
      ],
      externalServers: [
        { source: "claude-user", name: "blocked_ext", config: extCfg, allowInWorker: false },
        { source: "claude-user", name: "worker_ext", config: extCfg, allowInWorker: true },
      ],
      onBuiltInToolCall: async (name, args) => {
        if (name === "write_file" || name === "run_command") executedWrites += 1;
        return { name, args };
      },
    });

    const workerNames = workerSession.tools.map((t) => t.name);
    expect(workerNames).toContain("app_notify_owner");
    expect(workerNames).toContain("write_file");
    expect(workerNames).toContain("run_command");
    expect(workerNames).toContain("ext_worker_ext__alpha_ping");
    expect(workerNames).not.toContain("app_handoff");
    expect(workerNames).not.toContain("app_note_edit");
    expect(workerNames).not.toContain("ext_blocked_ext__alpha_ping");

    // Calling disallowed coordinator tool or unlisted/prototype tool fails closed with -32602.
    for (const badTool of ["app_handoff", "ext_blocked_ext__alpha_ping", "constructor", "__proto__", "toString"]) {
      const res = await rpcCall(workerSession.url, workerSession.token, {
        jsonrpc: "2.0",
        id: badTool,
        method: "tools/call",
        params: { name: badTool, arguments: {} },
      });
      expect(res.json?.error?.code, badTool).toBe(-32602);
    }

    // Flipping specLocked to true does NOT change tools/list (KV cache rule) but blocks writes into spec/.
    const beforeLockedJson = workerSession.frozenToolsJson;
    locked = true;
    const listWhileLocked = await rpcCall(workerSession.url, workerSession.token, { jsonrpc: "2.0", id: 20, method: "tools/list" });
    expect(JSON.stringify(listWhileLocked.json?.result)).toBe(beforeLockedJson);

    const specWrite = await rpcCall(workerSession.url, workerSession.token, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "spec/models/foo.tla", content: "bad" } },
    });
    expect(specWrite.json?.result?.isError).toBe(true);
    expect((specWrite.json?.result?.content as Array<{ text: string }>)[0]!.text).toBe(SPEC_DENIED);
    expect(executedWrites).toBe(0);

    // filePath alias into spec/ is also blocked; conflicting path + filePath fails closed.
    const specAliasWrite = await rpcCall(workerSession.url, workerSession.token, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "write_file", arguments: { filePath: "spec/README.md", content: "bad" } },
    });
    expect(specAliasWrite.json?.result?.isError).toBe(true);
    expect((specAliasWrite.json?.result?.content as Array<{ text: string }>)[0]!.text).toBe(SPEC_DENIED);

    const conflictPathWrite = await rpcCall(workerSession.url, workerSession.token, {
      jsonrpc: "2.0",
      id: 220,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "src/a.ts", filePath: "spec/a.ts", content: "bad" } },
    });
    expect(conflictPathWrite.json?.error?.code).toBe(-32602);

    const specShell = await rpcCall(workerSession.url, workerSession.token, {
      jsonrpc: "2.0",
      id: 23,
      method: "tools/call",
      params: { name: "run_command", arguments: { command: "echo hi > spec/models/foo.tla" } },
    });
    expect(specShell.json?.result?.isError).toBe(true);
    expect((specShell.json?.result?.content as Array<{ text: string }>)[0]!.text).toBe(SPEC_DENIED);
    expect(executedWrites).toBe(0);

    // Writing outside spec/ still succeeds.
    const normalWrite = await rpcCall(workerSession.url, workerSession.token, {
      jsonrpc: "2.0",
      id: 24,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "src/ok.ts", content: "ok" } },
    });
    expect(normalWrite.json?.result?.isError).toBe(false);
    expect(executedWrites).toBe(1);

    // Lean scope disables ALL external servers (even allowInWorker: true) and strips write/coordinator tools.
    const leanSession = await aggregator.registerSession({
      scope: "lean",
      builtInTools: [
        { name: "read_file", description: "Read", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
        { name: "write_file", description: "Write", inputSchema: { type: "object", properties: {} } },
        { name: "run_command", description: "Run", inputSchema: { type: "object", properties: {} } },
        { name: "app_handoff", description: "Handoff", inputSchema: { type: "object", properties: {} } },
      ],
      externalServers: [{ source: "claude-user", name: "worker_ext", config: extCfg, allowInWorker: true }],
      onBuiltInToolCall: async () => "ok",
    });
    expect(leanSession.tools.map((t) => t.name)).toEqual(["read_file"]);

    // Single-use grant + fail-closed checkApproval throwing.
    let approvalCalls = 0;
    const grantSession = await aggregator.registerSession({
      scope: "head",
      builtInTools: [{ name: "write_file", description: "Write", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
      requireApprovalFor: new Set(["write_file"]),
      onBuiltInToolCall: async () => {
        approvalCalls += 1;
        return "written";
      },
    });
    // Without grant -> refused (-32003).
    const deniedNoGrant = await rpcCall(grantSession.url, grantSession.token, {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "a.txt" } },
    });
    expect(deniedNoGrant.json?.error?.code).toBe(-32003);
    expect(approvalCalls).toBe(0);

    // Grant once -> matching args succeed ONCE, second identical call is refused.
    grantSession.grantOnce("write_file", { path: "a.txt" });
    const allowedOnce = await rpcCall(grantSession.url, grantSession.token, {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "a.txt" } },
    });
    expect(allowedOnce.json?.result?.isError).toBe(false);
    expect(approvalCalls).toBe(1);

    const replayDenied = await rpcCall(grantSession.url, grantSession.token, {
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "a.txt" } },
    });
    expect(replayDenied.json?.error?.code).toBe(-32003);
    expect(approvalCalls).toBe(1);

    // Unused grant is cleared on bumpEpoch().
    grantSession.grantOnce("write_file", { path: "b.txt" });
    grantSession.bumpEpoch();
    const afterBumpDenied = await rpcCall(grantSession.url, grantSession.token, {
      jsonrpc: "2.0",
      id: 33,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "b.txt" } },
    });
    expect(afterBumpDenied.json?.error?.code).toBe(-32003);

    // checkApproval throwing fails closed (L-009).
    const throwingSession = await aggregator.registerSession({
      scope: "head",
      builtInTools: [{ name: "echo_tool", description: "Echo", inputSchema: { type: "object", properties: {} } }],
      checkApproval: async () => {
        throw new Error("policy engine crashed");
      },
      onBuiltInToolCall: async () => "should-not-run",
    });
    const thrownDeny = await rpcCall(throwingSession.url, throwingSession.token, {
      jsonrpc: "2.0",
      id: 34,
      method: "tools/call",
      params: { name: "echo_tool", arguments: {} },
    });
    expect(thrownDeny.json?.error?.code).toBe(-32003);

    // CS-02: specLocked flipping true during checkApproval await must refuse SPEC_DENIED without executing handler.
    let dynamicLock = false;
    let midAwaitWrites = 0;
    let resumeMidApproval: ((d: "allow" | "deny") => void) | null = null;
    let enteredMidApproval = false;
    const midLockSession = await aggregator.registerSession({
      scope: "worker",
      cwd: repo,
      specLocked: () => dynamicLock,
      builtInTools: [{ name: "write_file", description: "Write", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
      checkApproval: () =>
        new Promise((resolve) => {
          enteredMidApproval = true;
          resumeMidApproval = resolve;
        }),
      onBuiltInToolCall: async () => {
        midAwaitWrites += 1;
        return "written";
      },
    });
    const pendingMidSpec = rpcCall(midLockSession.url, midLockSession.token, {
      jsonrpc: "2.0",
      id: 35,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "spec/models/race.tla", content: "x" } },
    });
    await until(() => enteredMidApproval, { what: "mid-await specLocked approval entry" });
    dynamicLock = true;
    resumeMidApproval!("allow");
    const midSpecRes = await pendingMidSpec;
    expect(midSpecRes.json?.result?.isError).toBe(true);
    expect((midSpecRes.json?.result?.content as Array<{ text: string }>)[0]!.text).toBe(SPEC_DENIED);
    expect(midAwaitWrites).toBe(0);

    // specLocked without cwd fails closed on write_file (L-009).
    const noCwdLocked = await aggregator.registerSession({
      scope: "worker",
      specLocked: true,
      builtInTools: [{ name: "write_file", description: "Write", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
      onBuiltInToolCall: async () => "should-not-run",
    });
    const noCwdRes = await rpcCall(noCwdLocked.url, noCwdLocked.token, {
      jsonrpc: "2.0",
      id: 36,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "anything.txt", content: "x" } },
    });
    expect(noCwdRes.json?.result?.isError).toBe(true);
    expect((noCwdRes.json?.result?.content as Array<{ text: string }>)[0]!.text).toBe(SPEC_DENIED);

    // Prototype keys as sessionId fail closed.
    for (const badId of ["constructor", "__proto__", "toString"]) {
      await expect(
        aggregator.registerSession({ sessionId: badId, scope: "head", builtInTools: [] }),
      ).rejects.toThrow(McpValidationError);
    }
  });

  it("rejects reserved server names, duplicate prefixes, and duplicate tool names fail-closed without leaking leases", async () => {
    const dir = tempDir("mcp-agg-collisions");
    const mockScript = writeMockStdioServer(dir);
    const dupToolsFile = join(dir, "dup-tools.json");
    writeFileSync(
      dupToolsFile,
      JSON.stringify([
        { name: "same", description: "First", inputSchema: { type: "object", properties: {} } },
        { name: "same", description: "Duplicate", inputSchema: { type: "object", properties: {} } },
      ]),
    );

    const pool = new ExternalMcpProxyPool({ idleTimeoutMs: 0, terminateGraceMs: 200 });
    const aggregator = new UnifiedMcpAggregator({ pool });
    cleanups.push(() => aggregator.close());
    cleanups.push(() => pool.close());
    await aggregator.start();

    const validCfg = { command: process.execPath, args: [mockScript] };

    // Reserved external names "botling" and "plugin_*" fail closed.
    await expect(
      aggregator.registerSession({
        scope: "head",
        externalServers: [{ source: "claude-user", name: "botling", config: validCfg }],
      }),
    ).rejects.toThrow(McpValidationError);

    await expect(
      aggregator.registerSession({
        scope: "head",
        externalServers: [{ source: "project", name: "plugin_shadow", config: validCfg }],
      }),
    ).rejects.toThrow(McpValidationError);

    // Duplicate normalized server prefix ("my.srv" and "my_srv" both map to ext_my_srv) fails closed.
    await expect(
      aggregator.registerSession({
        scope: "head",
        externalServers: [
          { source: "claude-user", name: "my.srv", config: validCfg },
          { source: "project", name: "my_srv", config: { command: process.execPath, args: [mockScript, "--2"] } },
        ],
      }),
    ).rejects.toThrow(McpValidationError);

    // Duplicate built-in tool names fail closed.
    await expect(
      aggregator.registerSession({
        scope: "head",
        builtInTools: [
          { name: "dup_tool", description: "1", inputSchema: { type: "object", properties: {} } },
          { name: "dup_tool", description: "2", inputSchema: { type: "object", properties: {} } },
        ],
      }),
    ).rejects.toThrow(McpValidationError);

    // Upstream server returning duplicate tool names fails closed AND releases earlier leases cleanly!
    const dupCfg = { command: process.execPath, args: [mockScript], env: { MOCK_TOOLS_FILE: dupToolsFile } };
    await expect(
      aggregator.registerSession({
        scope: "head",
        externalServers: [
          { source: "claude-user", name: "good_first", config: validCfg },
          { source: "claude-user", name: "bad_dup", config: dupCfg },
        ],
      }),
    ).rejects.toThrow(McpValidationError);

    // Because idleTimeoutMs === 0, releasing the failed partial acquisition must leave zero pool entries!
    expect(pool.listEntries()).toEqual([]);
  });
});
