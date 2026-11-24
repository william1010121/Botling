// Upstream MCP JSON-RPC 2.0 clients for ExternalMcpProxyPool:
// 1. StdioUpstreamClient: newline-delimited JSON-RPC over stdin/stdout in an isolated process group
//    (processTreeAdapter + ProcessLedger + SIGTERM -> SIGKILL teardown).
// 2. HttpUpstreamClient: Streamable HTTP POST JSON-RPC with JSON + SSE responses, Mcp-Session-Id,
//    timeout/AbortSignal, byte cap, and strict secret redaction.
import { executableEnvironment } from "../../process/executable";
import type { ProcessLedger } from "../../process/ledger";
import { processTreeAdapter, type ManagedProcess, type ProcessTreeAdapter } from "../../process/tree";
import { isPlainObject, redactSecrets } from "./canonical";
import {
  McpProxyError,
  type HttpMcpServerConfig,
  type McpToolCallResult,
  type NormalizedServerSpec,
  type StdioMcpServerConfig,
} from "./types";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const SAFE_BASE_ENV_KEYS = ["HOME", "PATH", "USER", "TMPDIR", "LANG", "LC_ALL", "NODE_ENV"] as const;

export interface UpstreamClientOptions {
  readonly ledger?: ProcessLedger;
  readonly processTree?: ProcessTreeAdapter;
  readonly requestTimeoutMs: number;
  readonly callTimeoutMs: number;
  readonly terminateGraceMs: number;
  readonly maxResponseBytes: number;
}

export interface UpstreamMcpClient {
  readonly transport: "stdio" | "http";
  readonly pid: number | null;
  readonly alive: boolean;
  initialize(timeoutMs?: number): Promise<void>;
  listTools(timeoutMs?: number): Promise<unknown[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<McpToolCallResult>;
  close(): Promise<void>;
  onUnexpectedExit(listener: (reason: string) => void): () => void;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

function normalizeCallResult(raw: unknown): McpToolCallResult {
  if (isPlainObject(raw) && Array.isArray(raw.content)) {
    const content = raw.content.map((item) =>
      isPlainObject(item) ? item : { type: "text", text: String(item) },
    );
    return { content, isError: raw.isError === true };
  }
  const text = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
  return { content: [{ type: "text", text }], isError: false };
}

function buildStdioEnv(extraEnv: Readonly<Record<string, string>>): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string") inherited[key] = value;
  }
  const base = executableEnvironment(inherited);
  return { ...base, ...extraEnv };
}

function withAbortAndTimeout(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { controller: AbortController; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort(new Error("timeout"));
  }, timeoutMs);
  timer.unref?.();

  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason ?? new Error("aborted"));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  return {
    controller,
    timedOut: () => didTimeout,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    },
  };
}

export class StdioUpstreamClient implements UpstreamMcpClient {
  readonly transport = "stdio" as const;
  private readonly managed: ManagedProcess;
  private readonly secretValues: readonly string[];
  private readonly ledger?: ProcessLedger;
  private readonly options: UpstreamClientOptions;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly exitListeners = new Set<(reason: string) => void>();
  private nextId = 1;
  private buffer: Buffer = Buffer.alloc(0);
  private aliveState = true;
  private closed = false;
  private exited = false;
  private closingPromise: Promise<void> | null = null;

  constructor(
    config: StdioMcpServerConfig,
    secretValues: readonly string[],
    options: UpstreamClientOptions,
  ) {
    this.secretValues = secretValues;
    this.ledger = options.ledger;
    this.options = options;
    const adapter = options.processTree ?? processTreeAdapter();
    const env = buildStdioEnv(config.env);
    this.managed = adapter.spawn(config.command, [...config.args], {
      ...(config.cwd ? { cwd: config.cwd } : {}),
      env,
    });

    if (this.managed.pid > 0) {
      this.ledger?.record(this.managed.pid);
      this.managed.child.unref();
    } else {
      this.aliveState = false;
    }

    const child = this.managed.child;
    child.stdin.on("error", () => {});
    // Drain stderr continuously so a verbose upstream child never deadlocks on a full pipe (never surfaced raw: L-015).
    child.stderr.resume();
    child.stdout.on("data", (chunk: Buffer | string) => this.onStdoutChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8")));
    child.once("error", (err: Error) => {
      this.handleUnexpectedExit(`Upstream MCP stdio process error: ${err.message}`);
    });
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      this.handleUnexpectedExit(
        `Upstream MCP stdio server exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`,
      );
    });
  }

  get pid(): number | null {
    return this.managed.pid > 0 ? this.managed.pid : null;
  }

  get alive(): boolean {
    return this.aliveState && !this.closed;
  }

  onUnexpectedExit(listener: (reason: string) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  async initialize(timeoutMs = this.options.requestTimeoutMs): Promise<void> {
    await this.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "botling", version: "4.0.0" },
      },
      timeoutMs,
    );
    this.sendNotification("notifications/initialized");
  }

  async listTools(timeoutMs = this.options.requestTimeoutMs): Promise<unknown[]> {
    const result = await this.request("tools/list", {}, timeoutMs);
    if (!isPlainObject(result) || !Array.isArray(result.tools)) {
      throw new McpProxyError(-32000, "Upstream MCP server returned invalid tools/list response.");
    }
    return result.tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<McpToolCallResult> {
    const result = await this.request(
      "tools/call",
      { name, arguments: args },
      options.timeoutMs ?? this.options.callTimeoutMs,
      options.signal,
    );
    return normalizeCallResult(result);
  }

  async close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closed = true;
    this.aliveState = false;
    this.rejectAllPending("Upstream MCP client closed.");
    this.closingPromise = (async () => {
      try {
        this.managed.child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      await this.managed.terminate({ graceMs: this.options.terminateGraceMs }).catch(() => {});
      if (this.managed.pid > 0) {
        this.ledger?.forget(this.managed.pid);
      }
    })();
    return this.closingPromise;
  }

  private sendNotification(method: string, params?: Record<string, unknown>): void {
    if (!this.alive) return;
    const payload = params === undefined
      ? { jsonrpc: "2.0", method }
      : { jsonrpc: "2.0", method, params };
    try {
      this.managed.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Best-effort notification.
    }
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.alive) {
      return Promise.reject(new McpProxyError(-32000, "Upstream MCP server is not running."));
    }
    if (signal?.aborted) {
      return Promise.reject(new McpProxyError(-32000, "Upstream MCP tool call aborted."));
    }

    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanupAbort?.();
        reject(new McpProxyError(-32000, `Upstream MCP request timed out (${method}).`));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = (): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new McpProxyError(-32000, `Upstream MCP request aborted (${method}).`));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve,
        reject,
        timer,
        cleanupAbort: signal ? () => signal.removeEventListener("abort", onAbort) : undefined,
      });

      const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
      try {
        this.managed.child.stdin.write(line, (err) => {
          if (!err) return;
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
          reject(new McpProxyError(-32000, redactSecrets(`Upstream MCP write failed: ${err.message}`, this.secretValues)));
        });
      } catch (err: unknown) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
        }
        const message = err instanceof Error ? err.message : String(err);
        reject(new McpProxyError(-32000, redactSecrets(`Upstream MCP write failed: ${message}`, this.secretValues)));
      }
    });
  }

  private onStdoutChunk(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (this.buffer.byteLength > this.options.maxResponseBytes) {
      this.buffer = Buffer.alloc(0);
      this.handleUnexpectedExit("Upstream MCP stdout frame exceeded size limit.");
      void this.close();
      return;
    }

    let nl = this.buffer.indexOf(0x0a);
    while (nl !== -1) {
      const lineBuf = this.buffer.subarray(0, nl);
      this.buffer = this.buffer.subarray(nl + 1);
      this.handleLine(lineBuf.toString("utf8").replace(/\r$/, "").trim());
      nl = this.buffer.indexOf(0x0a);
    }
  }

  private handleLine(line: string): void {
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject(parsed) || typeof parsed.id !== "number") return;
    const entry = this.pending.get(parsed.id);
    if (!entry) return;
    this.pending.delete(parsed.id);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();

    if (isPlainObject(parsed.error)) {
      const code = typeof parsed.error.code === "number" ? parsed.error.code : -32000;
      const msg = typeof parsed.error.message === "string" ? parsed.error.message : "Upstream MCP error.";
      entry.reject(new McpProxyError(code, redactSecrets(msg, this.secretValues)));
      return;
    }
    entry.resolve(parsed.result);
  }

  private rejectAllPending(reason: string): void {
    const sanitized = redactSecrets(reason, this.secretValues);
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(new McpProxyError(-32000, sanitized));
    }
  }

  private handleUnexpectedExit(reason: string): void {
    if (this.exited) return;
    this.exited = true;
    this.aliveState = false;
    if (this.managed.pid > 0 && (this.managed.gone?.() ?? true)) {
      this.ledger?.forget(this.managed.pid);
    }
    if (this.closed) return;
    const sanitized = redactSecrets(reason, this.secretValues);
    this.rejectAllPending(sanitized);
    for (const listener of [...this.exitListeners]) {
      try {
        listener(sanitized);
      } catch {
        // Isolate listener failures.
      }
    }
  }
}

export class HttpUpstreamClient implements UpstreamMcpClient {
  readonly transport = "http" as const;
  readonly pid = null;
  private readonly fetchUrl: string;
  private readonly headers: Readonly<Record<string, string>>;
  private readonly secretValues: readonly string[];
  private readonly options: UpstreamClientOptions;
  private readonly activeControllers = new Set<AbortController>();
  private sessionId: string | null = null;
  private nextId = 1;
  private closed = false;

  constructor(
    config: HttpMcpServerConfig,
    secretValues: readonly string[],
    options: UpstreamClientOptions,
  ) {
    this.secretValues = secretValues;
    this.options = options;
    const parsed = new URL(config.url);
    const hasCustomAuth = Object.keys(config.headers).some((k) => k.toLowerCase() === "authorization");
    const hdrs: Record<string, string> = { ...config.headers };
    if ((parsed.username || parsed.password) && !hasCustomAuth) {
      let user = parsed.username;
      let pass = parsed.password;
      try {
        user = decodeURIComponent(user);
      } catch {
        // Keep raw username.
      }
      try {
        pass = decodeURIComponent(pass);
      } catch {
        // Keep raw password.
      }
      hdrs.Authorization = `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
    }
    parsed.username = "";
    parsed.password = "";
    this.fetchUrl = parsed.href;
    this.headers = hdrs;
  }

  get alive(): boolean {
    return !this.closed;
  }

  onUnexpectedExit(_listener: (reason: string) => void): () => void {
    return () => {};
  }

  async initialize(timeoutMs = this.options.requestTimeoutMs): Promise<void> {
    await this.postRpc(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "botling", version: "4.0.0" },
      },
      timeoutMs,
    );
    await this.postNotification("notifications/initialized", timeoutMs).catch(() => {});
  }

  async listTools(timeoutMs = this.options.requestTimeoutMs): Promise<unknown[]> {
    const result = await this.postRpc("tools/list", {}, timeoutMs);
    if (!isPlainObject(result) || !Array.isArray(result.tools)) {
      throw new McpProxyError(-32000, "Upstream MCP HTTP server returned invalid tools/list response.");
    }
    return result.tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<McpToolCallResult> {
    const result = await this.postRpc(
      "tools/call",
      { name, arguments: args },
      options.timeoutMs ?? this.options.callTimeoutMs,
      options.signal,
    );
    return normalizeCallResult(result);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.activeControllers) {
      controller.abort(new Error("closed"));
    }
    this.activeControllers.clear();
  }

  private buildHeaders(): Record<string, string> {
    return {
      ...this.headers,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
    };
  }

  private async postNotification(method: string, timeoutMs: number): Promise<void> {
    if (this.closed) return;
    const { controller, cleanup } = withAbortAndTimeout(timeoutMs);
    this.activeControllers.add(controller);
    try {
      await fetch(this.fetchUrl, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", method }),
        signal: controller.signal,
      });
    } finally {
      this.activeControllers.delete(controller);
      cleanup();
    }
  }

  private async postRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) throw new McpProxyError(-32000, "Upstream MCP HTTP client closed.");
    const id = this.nextId++;
    const { controller, timedOut, cleanup } = withAbortAndTimeout(timeoutMs, externalSignal);
    this.activeControllers.add(controller);
    try {
      const response = await fetch(this.fetchUrl, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      });

      const returnedSessionId = response.headers.get("mcp-session-id");
      if (returnedSessionId && returnedSessionId.trim()) {
        this.sessionId = returnedSessionId.trim();
      }

      if (!response.ok) {
        // Never echo upstream HTTP error bodies (may reflect credentials or sensitive internals: L-015).
        try {
          await response.body?.cancel();
        } catch {
          // Ignore cancel error.
        }
        throw new McpProxyError(-32000, `Upstream MCP HTTP error (status ${response.status}).`);
      }

      const text = await this.readBoundedText(response);
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      const frame = contentType.includes("text/event-stream")
        ? this.parseSseResponse(text, id)
        : this.parseJsonResponse(text);

      if (isPlainObject(frame.error)) {
        const code = typeof frame.error.code === "number" ? frame.error.code : -32000;
        const msg = typeof frame.error.message === "string" ? frame.error.message : "Upstream MCP HTTP error.";
        throw new McpProxyError(code, redactSecrets(msg, this.secretValues));
      }
      return frame.result;
    } catch (err: unknown) {
      if (err instanceof McpProxyError) throw err;
      if (timedOut()) {
        throw new McpProxyError(-32000, `Upstream MCP HTTP request timed out (${method}).`);
      }
      if (controller.signal.aborted) {
        throw new McpProxyError(-32000, `Upstream MCP HTTP request aborted (${method}).`);
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new McpProxyError(-32000, redactSecrets(`Upstream MCP HTTP transport error: ${message}`, this.secretValues));
    } finally {
      this.activeControllers.delete(controller);
      cleanup();
    }
  }

  private async readBoundedText(response: Response): Promise<string> {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > this.options.maxResponseBytes) {
        await reader.cancel().catch(() => {});
        throw new McpProxyError(-32000, "Upstream MCP HTTP response exceeded size limit.");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private parseJsonResponse(text: string): Record<string, unknown> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new McpProxyError(-32000, "Upstream MCP HTTP server returned invalid JSON.");
    }
    if (!isPlainObject(parsed)) {
      throw new McpProxyError(-32000, "Upstream MCP HTTP server returned non-object JSON-RPC payload.");
    }
    return parsed;
  }

  private parseSseResponse(text: string, expectedId: number): Record<string, unknown> {
    const dataLines: string[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
      if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trim());
      } else if (rawLine.trim() === "" && dataLines.length > 0) {
        const joined = dataLines.join("\n");
        dataLines.length = 0;
        const matched = this.tryParseSseEvent(joined, expectedId);
        if (matched) return matched;
      }
    }
    if (dataLines.length > 0) {
      const matched = this.tryParseSseEvent(dataLines.join("\n"), expectedId);
      if (matched) return matched;
    }
    throw new McpProxyError(-32000, "Upstream MCP SSE stream contained no matching JSON-RPC response.");
  }

  private tryParseSseEvent(payload: string, expectedId: number): Record<string, unknown> | null {
    try {
      const parsed: unknown = JSON.parse(payload);
      if (!isPlainObject(parsed)) return null;
      if (parsed.id === expectedId || Object.hasOwn(parsed, "result") || Object.hasOwn(parsed, "error")) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }
}

export function createUpstreamMcpClient(
  spec: NormalizedServerSpec,
  options: UpstreamClientOptions,
): UpstreamMcpClient {
  if (spec.config.transport === "stdio") {
    return new StdioUpstreamClient(spec.config, spec.secretValues, options);
  }
  return new HttpUpstreamClient(spec.config, spec.secretValues, options);
}
