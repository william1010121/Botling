// Botling 4 Phase 1B-2a: ExternalMcpProxyPool stdio & Streamable HTTP clients,
// refcounted deduplication, crash isolation, ProcessLedger & process-group teardown,
// hash/namespace validation, and secret redaction.
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalExternalMcpHash } from "../../src/core/agent/external-mcp";
import {
  ExternalMcpProxyPool,
  McpProxyError,
  McpValidationError,
  UnifiedMcpAggregator,
  normalizeExternalServerSpec,
} from "../../src/core/agent/mcp-aggregator";
import { ProcessLedger } from "../../src/core/process/ledger";
import { alive, tempDir, until } from "../helpers";

function writeRichMockStdioServer(dir: string): string {
  const scriptPath = join(dir, "rich-mock-stdio-mcp.mjs");
  writeFileSync(
    scriptPath,
    `import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

let callCount = 0;
let grandchildPid = null;

const tools = [
  {
    name: "echo",
    description: "Echo arguments and server identity.",
    inputSchema: { type: "object", properties: { msg: { type: "string" } }, additionalProperties: false },
  },
  {
    name: "slow_gate",
    description: "Wait for a gate file so tests can deterministically kill mid-call.",
    inputSchema: {
      type: "object",
      properties: { startedFile: { type: "string" }, gateFile: { type: "string" } },
      required: ["startedFile", "gateFile"],
      additionalProperties: false,
    },
  },
  {
    name: "spawn_grandchild",
    description: "Spawn a non-detached grandchild in this process group that ignores SIGTERM.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "leak_secret",
    description: "Deliberately emit configured secret env to stderr and error result.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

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
        serverInfo: { name: "rich-mock-stdio", version: "1.0.0" },
      },
    }) + "\\n");
    return;
  }
  if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools } }) + "\\n");
    return;
  }
  if (req.method === "tools/call") {
    callCount += 1;
    const name = req.params?.name;
    const args = req.params?.arguments ?? {};
    if (name === "echo") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          isError: false,
          content: [{ type: "text", text: JSON.stringify({ pid: process.pid, callCount, args }) }],
        },
      }) + "\\n");
      return;
    }
    if (name === "spawn_grandchild") {
      const gc = spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"],
        { stdio: "ignore" },
      );
      grandchildPid = gc.pid ?? null;
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          isError: false,
          content: [{ type: "text", text: JSON.stringify({ pid: process.pid, grandchildPid }) }],
        },
      }) + "\\n");
      return;
    }
    if (name === "slow_gate") {
      writeFileSync(String(args.startedFile), String(process.pid));
      const timer = setInterval(() => {
        if (existsSync(String(args.gateFile))) {
          clearInterval(timer);
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { isError: false, content: [{ type: "text", text: "gate-opened" }] },
          }) + "\\n");
        }
      }, 15);
      return;
    }
    if (name === "leak_secret") {
      const secret = process.env.SECRET_API_KEY || "";
      process.stderr.write("stderr-secret-leak:" + secret + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          isError: true,
          content: [{ type: "text", text: "upstream error with " + secret + " and Bearer hdr-inline-999" }],
        },
      }) + "\\n");
      return;
    }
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

describe("ExternalMcpProxyPool stdio lifecycle, sharing, crash isolation, and zero-orphan teardown", () => {
  it("runs initialize -> tools/list -> tools/call, shares one process across concurrent sessions (including symlinked cwd), records ProcessLedger, and kills process group (SIGTERM -> SIGKILL) with zero orphans", async () => {
    const dir = tempDir("proxy-pool-stdio");
    const realWork = join(dir, "real-cwd");
    const linkWork = join(dir, "link-cwd");
    mkdirSync(realWork, { recursive: true });
    symlinkSync(realWork, linkWork);

    const script = writeRichMockStdioServer(dir);
    const ledgerFile = join(dir, "process-ledger.json");
    const ledger = new ProcessLedger(ledgerFile);
    const pool = new ExternalMcpProxyPool({
      ledger,
      idleTimeoutMs: 60_000,
      terminateGraceMs: 150,
    });
    cleanups.push(() => pool.close());

    const rawConfig = { command: process.execPath, args: [script] };
    const hash = canonicalExternalMcpHash(rawConfig);

    // Concurrent acquisitions with real vs symlinked cwd share ONE single-flight child process!
    const [lease1, lease2] = await Promise.all([
      pool.acquire({ source: "project", name: "shared", config: rawConfig, expectedConfigHash: hash, cwd: realWork }),
      pool.acquire({ source: "project", name: "shared", config: rawConfig, expectedConfigHash: hash, cwd: linkWork }),
    ]);

    expect(lease1.toolPrefix).toBe("ext_shared");
    expect(lease1.pid).toBeGreaterThan(0);
    expect(lease2.pid).toBe(lease1.pid);
    expect(lease1.tools.map((t) => t.name)).toEqual(["echo", "leak_secret", "slow_gate", "spawn_grandchild"]);

    const childPid = lease1.pid!;
    expect(alive(childPid)).toBe(true);

    // ProcessLedger on disk must contain the spawned child PID.
    const recorded = JSON.parse(readFileSync(ledgerFile, "utf8")) as Array<{ pgid: number }>;
    expect(recorded.some((e) => e.pgid === childPid)).toBe(true);

    // Both leases invoke the same pooled process (incrementing callCount).
    const res1 = await pool.callTool(lease1, "echo", { msg: "one" });
    const res2 = await pool.callTool(lease2, "echo", { msg: "two" });
    const parsed1 = JSON.parse((res1.content[0] as { text: string }).text) as { pid: number; callCount: number };
    const parsed2 = JSON.parse((res2.content[0] as { text: string }).text) as { pid: number; callCount: number };
    expect(parsed1.pid).toBe(childPid);
    expect(parsed2.pid).toBe(childPid);
    expect(parsed2.callCount).toBe(parsed1.callCount + 1);

    // Spawn a SIGTERM-ignoring grandchild inside the child's process group.
    const gcRes = await pool.callTool(lease1, "spawn_grandchild", {});
    const { grandchildPid } = JSON.parse((gcRes.content[0] as { text: string }).text) as {
      pid: number;
      grandchildPid: number;
    };
    expect(grandchildPid).toBeGreaterThan(0);
    expect(alive(grandchildPid)).toBe(true);

    // Releasing lease1 twice (idempotency L-007) must keep refCount === 1 and keep child alive for lease2!
    await lease1.release();
    await lease1.release();
    expect(pool.listEntries()[0]?.refCount).toBe(1);
    expect(alive(childPid)).toBe(true);
    await expect(pool.callTool(lease1, "echo", { msg: "after-release" })).rejects.toThrow(McpProxyError);
    const stillWorks = await pool.callTool(lease2, "echo", { msg: "still-alive" });
    expect(stillWorks.isError).toBe(false);

    // Closing the pool kills the entire process group (SIGTERM -> SIGKILL) and forgets from ProcessLedger!
    await pool.close();
    await until(() => !alive(childPid) && !alive(grandchildPid), { timeout: 5_000, what: "child and grandchild exit" });
    expect(alive(childPid)).toBe(false);
    expect(alive(grandchildPid)).toBe(false);
    const ledgerAfter = JSON.parse(readFileSync(ledgerFile, "utf8")) as Array<{ pgid: number }>;
    expect(ledgerAfter.some((e) => e.pgid === childPid)).toBe(false);
  });

  it("shuts down unreferenced idle upstream processes automatically after idleTimeoutMs", async () => {
    const dir = tempDir("proxy-pool-idle");
    const script = writeRichMockStdioServer(dir);
    const pool = new ExternalMcpProxyPool({ idleTimeoutMs: 40, terminateGraceMs: 150 });
    cleanups.push(() => pool.close());

    const lease = await pool.acquire({
      source: "plugin",
      name: "plugin_demo_idle",
      config: { command: process.execPath, args: [script] },
    });
    const pid = lease.pid!;
    expect(alive(pid)).toBe(true);

    await lease.release();
    await until(() => !alive(pid) && pool.listEntries().length === 0, {
      timeout: 5_000,
      what: "idle process cleanup",
    });
    expect(alive(pid)).toBe(false);
  });

  it("isolates upstream stdio crashes: in-flight call surfaces clean JSON-RPC error while aggregator, built-ins, and sibling servers keep working", async () => {
    const dir = tempDir("proxy-pool-crash");
    const script = writeRichMockStdioServer(dir);
    const startedFile = join(dir, "slow-started.txt");
    const gateFile = join(dir, "slow-gate.txt");

    const pool = new ExternalMcpProxyPool({ idleTimeoutMs: 5_000, terminateGraceMs: 150 });
    const aggregator = new UnifiedMcpAggregator({ pool });
    cleanups.push(() => aggregator.close());
    cleanups.push(() => pool.close());
    await aggregator.start();

    const session = await aggregator.registerSession({
      scope: "head",
      builtInTools: [{ name: "healthy_builtin", description: "Always works", inputSchema: { type: "object", properties: {} } }],
      externalServers: [
        { source: "claude-user", name: "doomed", config: { command: process.execPath, args: [script, "--doomed"] } },
        { source: "claude-user", name: "survivor", config: { command: process.execPath, args: [script, "--survivor"] } },
      ],
      onBuiltInToolCall: async () => "builtin-ok",
    });

    const doomedEntry = pool.listEntries().find((e) => e.serverName === "doomed")!;
    expect(doomedEntry.pid).toBeGreaterThan(0);

    // Start slow tool call on doomed server and wait deterministically for startedFile marker (CS-08).
    const post = async (id: number, name: string, args: Record<string, unknown>) => {
      const res = await fetch(session.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      });
      return { status: res.status, json: (await res.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } } };
    };

    const inFlight = post(1, "ext_doomed__slow_gate", { startedFile, gateFile });
    await until(() => existsSync(startedFile), { timeout: 5_000, what: "doomed server slow_gate started" });

    // Hard-kill the doomed server mid-call!
    process.kill(doomedEntry.pid!, "SIGKILL");

    const crashedRes = await inFlight;
    expect(crashedRes.status).toBe(200);
    expect(crashedRes.json.error?.code).toBe(-32000);
    expect(crashedRes.json.error?.message).toMatch(/exited|disconnected|upstream/i);

    // Subsequent call to crashed server also fails cleanly with JSON-RPC error.
    const afterCrashRes = await post(2, "ext_doomed__echo", { msg: "dead" });
    expect(afterCrashRes.status).toBe(200);
    expect(afterCrashRes.json.error?.code).toBe(-32000);

    // Built-in tools and sibling survivor server are 100% unaffected!
    const builtinRes = await post(3, "healthy_builtin", {});
    expect(builtinRes.status).toBe(200);
    expect(builtinRes.json.result?.isError).toBe(false);
    expect((builtinRes.json.result?.content as Array<{ text: string }>)[0]!.text).toBe("builtin-ok");

    const survivorRes = await post(4, "ext_survivor__echo", { msg: "still-running" });
    expect(survivorRes.status).toBe(200);
    expect(survivorRes.json.result?.isError).toBe(false);
    expect((survivorRes.json.result?.content as Array<{ text: string }>)[0]!.text).toContain("still-running");
  });
});

describe("ExternalMcpProxyPool Streamable HTTP transport, validation, and strict secret redaction", () => {
  it("supports Streamable HTTP (JSON + SSE + Mcp-Session-Id + timeout) and never leaks env/header/URL secrets", async () => {
    const dir = tempDir("proxy-pool-http-secret");
    const script = writeRichMockStdioServer(dir);

    const envSecret = "sk-probe-env-secret-987654";
    const cliSecret = "cli-secret-probe-555555";
    const hdrSecret = "hdr-probe-secret-432100";
    const apiKeySecret = "xkey-probe-secret-876500";
    const urlPassSecret = "urlpass-secret-999111";
    const querySecret = "qsecret-probe-777222";

    let receivedSessionId: string | undefined;
    let receivedAuthHeader: string | undefined;
    let mode: "json" | "sse" | "error" | "slow" = "json";

    const httpServer: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: unknown; method: string; params?: Record<string, unknown> };
      receivedAuthHeader = req.headers.authorization;
      receivedSessionId = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;

      if (body.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (body.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "upstream-sess-42" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock-http", version: "1.0" } },
        }));
        return;
      }
      if (body.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [{ name: "remote_op", description: "Remote HTTP tool", inputSchema: { type: "object", properties: { q: { type: "string" } } } }],
          },
        }));
        return;
      }
      if (body.method === "tools/call") {
        if (mode === "slow") {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "late" }] } }));
            }
          }, 5_000).unref();
          return;
        }
        if (mode === "error") {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(`upstream failed Authorization: Bearer ${hdrSecret} X-Api-Key=${apiKeySecret} query=${querySecret}`);
          return;
        }
        if (mode === "sse") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError: false, content: [{ type: "text", text: "sse-ok" }] } })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { isError: false, content: [{ type: "text", text: JSON.stringify({ q: (body.params?.arguments as Record<string, unknown>)?.q }) }] },
        }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    cleanups.push(async () => {
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    const pool = new ExternalMcpProxyPool({
      idleTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      callTimeoutMs: 250,
      terminateGraceMs: 150,
    });
    cleanups.push(() => pool.close());

    const stdioLease = await pool.acquire({
      source: "claude-user",
      name: "secret_stdio",
      config: {
        command: process.execPath,
        args: [script, `--token=${cliSecret}`],
        env: { SECRET_API_KEY: envSecret },
      },
    });
    const httpLease = await pool.acquire({
      source: "project",
      name: "secret_http",
      config: {
        type: "http",
        url: `http://alice:${urlPassSecret}@127.0.0.1:${addr.port}/mcp?api_key=${querySecret}`,
        headers: {
          Authorization: `Bearer ${hdrSecret}`,
          "X-Api-Key": apiKeySecret,
        },
      },
    });

    // Pool summaries show only key names, NEVER secret values!
    const summaryJson = JSON.stringify(pool.listEntries());
    expect(summaryJson).toContain("SECRET_API_KEY");
    expect(summaryJson).toContain("Authorization");
    expect(summaryJson).toContain("X-Api-Key");
    for (const secret of [envSecret, cliSecret, hdrSecret, apiKeySecret, urlPassSecret, querySecret]) {
      expect(summaryJson, secret).not.toContain(secret);
    }

    // Streamable HTTP JSON call + Mcp-Session-Id propagation.
    const jsonRes = await pool.callTool(httpLease, "remote_op", { q: "hello" });
    expect(receivedAuthHeader).toBe(`Bearer ${hdrSecret}`);
    expect(receivedSessionId).toBe("upstream-sess-42");
    expect(JSON.parse((jsonRes.content[0] as { text: string }).text)).toEqual({ q: "hello" });

    // Streamable HTTP SSE response mode.
    mode = "sse";
    const sseRes = await pool.callTool(httpLease, "remote_op", { q: "stream" });
    expect((sseRes.content[0] as { text: string }).text).toBe("sse-ok");

    // Streamable HTTP 500 error never leaks header/URL/query secrets.
    mode = "error";
    let httpErrMsg = "";
    try {
      await pool.callTool(httpLease, "remote_op", { q: "fail" });
    } catch (err: unknown) {
      httpErrMsg = err instanceof Error ? err.message : String(err);
    }
    expect(httpErrMsg).toMatch(/500|HTTP/i);
    for (const secret of [hdrSecret, apiKeySecret, urlPassSecret, querySecret]) {
      expect(httpErrMsg, secret).not.toContain(secret);
    }

    // Streamable HTTP timeout fails cleanly and redacts secrets.
    mode = "slow";
    let timeoutErrMsg = "";
    try {
      await pool.callTool(httpLease, "remote_op", { q: "timeout" }, { timeoutMs: 120 });
    } catch (err: unknown) {
      timeoutErrMsg = err instanceof Error ? err.message : String(err);
    }
    expect(timeoutErrMsg).toMatch(/timed out|aborted/i);
    for (const secret of [hdrSecret, apiKeySecret, urlPassSecret, querySecret]) {
      expect(timeoutErrMsg, secret).not.toContain(secret);
    }

    // Stdio server deliberate secret leak in isError result & stderr is completely scrubbed (L-015).
    const leakedRes = await pool.callTool(stdioLease, "leak_secret", {});
    expect(leakedRes.isError).toBe(true);
    const leakedText = JSON.stringify(leakedRes);
    expect(leakedText).not.toContain(envSecret);
    expect(leakedText).not.toContain("hdr-inline-999");
    expect(leakedText).toContain("<redacted>");
  });

  it("validates namespaces, SHA-256 config hash trust, prototype keys, and URL schemes fail-closed", () => {
    const validStdio = { command: process.execPath, args: ["srv.mjs"] };
    const hash = canonicalExternalMcpHash(validStdio);

    expect(normalizeExternalServerSpec({ source: "plugin", name: "plugin_alpha_srv", config: validStdio }).toolPrefix).toBe(
      "plugin_alpha_srv",
    );
    expect(
      normalizeExternalServerSpec({ source: "project", name: "docs", config: validStdio, expectedConfigHash: hash }).toolPrefix,
    ).toBe("ext_docs");

    // Hash mismatch (tampered .mcp.json) -> rejected fail-closed!
    expect(() =>
      normalizeExternalServerSpec({
        source: "project",
        name: "docs",
        config: { command: process.execPath, args: ["tampered.mjs"] },
        expectedConfigHash: hash,
      }),
    ).toThrow(McpValidationError);

    // Reserved names, unsafe names, prototype keys, wrong plugin prefix -> rejected fail-closed!
    for (const bad of [
      { source: "claude-user" as const, name: "botling", config: validStdio },
      { source: "claude-user" as const, name: "plugin_fake", config: validStdio },
      { source: "project" as const, name: "constructor", config: validStdio },
      { source: "project" as const, name: "__proto__", config: validStdio },
      { source: "project" as const, name: "toString", config: validStdio },
      { source: "project" as const, name: "../escape", config: validStdio },
      { source: "plugin" as const, name: "botling", config: validStdio },
      { source: "plugin" as const, name: "not_prefixed", config: validStdio },
      { source: "claude-user" as const, name: "bad_scheme", config: { type: "http", url: "file:///etc/passwd" } },
      { source: "claude-user" as const, name: "bad_hdr", config: { type: "http", url: "https://example.com/mcp", headers: { "X-Bad": "a\r\nb" } } },
    ]) {
      expect(() => normalizeExternalServerSpec(bad), `${bad.source}:${bad.name}`).toThrow(McpValidationError);
    }
  });
});
