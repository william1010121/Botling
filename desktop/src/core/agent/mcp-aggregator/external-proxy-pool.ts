// Pooled upstream MCP client manager for Botling 4 UnifiedMcpAggregator:
// manages both Botling plugin `.mcp.json` servers (`plugin_<plugin>_<server>`) and per-bot
// opted-in external MCP servers (`ext_<server>`), with fail-closed validation, SHA-256 hash
// verification, refcounted deduplication, crash isolation, ProcessLedger cleanup, and secret redaction.
import { createHash, randomUUID } from "node:crypto";
import {
  EXTERNAL_MCP_HASH,
  canonicalExternalMcpHash,
  isReservedMcpName,
  isSafeExternalMcpName,
  redactExternalMcpSummary,
} from "../external-mcp";
import type { ProcessLedger } from "../../process/ledger";
import type { ProcessTreeAdapter } from "../../process/tree";
import {
  PROTO_KEYS,
  asciiCompare,
  canonicalJson,
  canonicalizeSchema,
  collectSecretValues,
  deepFreeze,
  isPlainObject,
  redactSecrets,
  resolveRealCwd,
} from "./canonical";
import {
  McpProxyError,
  McpValidationError,
  type ExternalServerSourceKind,
  type ExternalServerSpec,
  type McpToolCallResult,
  type McpToolDefinition,
  type NormalizedServerSpec,
  type PooledServerLease,
  type PooledServerSummary,
  type UpstreamMcpServerConfig,
} from "./types";
import {
  createUpstreamMcpClient,
  type UpstreamClientOptions,
  type UpstreamMcpClient,
} from "./upstream-client";

export const PLUGIN_SERVER_NAME_RE = /^plugin_[A-Za-z0-9_-]{1,128}$/;
export const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const VALID_SOURCES: ReadonlySet<ExternalServerSourceKind> = new Set([
  "plugin",
  "claude-user",
  "codex-user",
  "project",
]);

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_TERMINATE_GRACE_MS = 1_500;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface ExternalMcpProxyPoolOptions {
  readonly ledger?: ProcessLedger;
  readonly processTree?: ProcessTreeAdapter;
  readonly idleTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly callTimeoutMs?: number;
  readonly terminateGraceMs?: number;
  readonly maxResponseBytes?: number;
  readonly clientFactory?: (spec: NormalizedServerSpec, options: UpstreamClientOptions) => UpstreamMcpClient;
}

interface PoolEntry {
  readonly normalized: NormalizedServerSpec;
  refCount: number;
  client: UpstreamMcpClient | null;
  initPromise: Promise<{ client: UpstreamMcpClient; tools: readonly McpToolDefinition[] }> | null;
  tools: readonly McpToolDefinition[] | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  crashed: boolean;
  crashedReason: string | null;
  closing: boolean;
}

interface LeaseRecord {
  readonly entry: PoolEntry;
  released: boolean;
}

function validateStringRecord(
  value: unknown,
  label: string,
  options: { headerMode?: boolean } = {},
): Record<string, string> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw new McpValidationError(`Invalid MCP ${label} object.`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!k || PROTO_KEYS.has(k) || k.includes("\0")) {
      throw new McpValidationError(`Invalid MCP ${label} key.`);
    }
    if (options.headerMode && !HEADER_NAME_RE.test(k)) {
      throw new McpValidationError(`Invalid MCP HTTP header name.`);
    }
    if (typeof v !== "string" || v.includes("\0")) {
      throw new McpValidationError(`Invalid MCP ${label} value.`);
    }
    if (options.headerMode && /[\r\n]/.test(v)) {
      throw new McpValidationError(`Invalid MCP HTTP header value.`);
    }
    out[k] = v;
  }
  return out;
}

function parseUpstreamConfig(rawConfig: Record<string, unknown>, cwd?: string): UpstreamMcpServerConfig {
  const rawType = typeof rawConfig.transport === "string"
    ? rawConfig.transport.trim().toLowerCase()
    : typeof rawConfig.type === "string"
      ? rawConfig.type.trim().toLowerCase()
      : "";
  const hasCommand = typeof rawConfig.command === "string" && rawConfig.command.trim() !== "";
  const hasUrl = typeof rawConfig.url === "string" && rawConfig.url.trim() !== "";

  const isHttp = rawType === "http" || rawType === "streamable-http" || (rawType === "" && !hasCommand && hasUrl);
  const isStdio = rawType === "stdio" || (rawType === "" && hasCommand);

  if (isHttp) {
    if (!hasUrl) throw new McpValidationError("HTTP MCP server requires a non-empty url.");
    const rawUrl = (rawConfig.url as string).trim();
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new McpValidationError("Invalid MCP server URL.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new McpValidationError("MCP HTTP server URL must use http: or https:.");
    }
    const headers = validateStringRecord(rawConfig.headers, "headers", { headerMode: true });
    const timeoutMs =
      typeof rawConfig.timeoutMs === "number" && Number.isFinite(rawConfig.timeoutMs) && rawConfig.timeoutMs > 0
        ? rawConfig.timeoutMs
        : undefined;
    return {
      transport: "http",
      url: rawUrl,
      headers,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }

  if (isStdio) {
    if (!hasCommand) throw new McpValidationError("Stdio MCP server requires a non-empty command.");
    const command = (rawConfig.command as string).trim();
    if (command.includes("\0")) throw new McpValidationError("Invalid stdio MCP command.");
    const rawArgs = rawConfig.args;
    const args: string[] = [];
    if (rawArgs !== undefined) {
      if (!Array.isArray(rawArgs) || !rawArgs.every((item): item is string => typeof item === "string" && !item.includes("\0"))) {
        throw new McpValidationError("Stdio MCP args must be an array of strings.");
      }
      args.push(...rawArgs);
    }
    const env = validateStringRecord(rawConfig.env, "env");
    const effectiveCwd = typeof rawConfig.cwd === "string" && rawConfig.cwd.trim() ? rawConfig.cwd.trim() : cwd;
    return {
      transport: "stdio",
      command,
      args,
      env,
      ...(effectiveCwd ? { cwd: resolveRealCwd(effectiveCwd) } : {}),
    };
  }

  throw new McpValidationError("Unsupported or incomplete MCP server configuration.");
}

/** Validates and normalizes an external or plugin MCP server spec fail-closed before pooling or spawning. */
export function normalizeExternalServerSpec(spec: ExternalServerSpec): NormalizedServerSpec {
  if (!VALID_SOURCES.has(spec.source)) {
    throw new McpValidationError(`Invalid external MCP source: ${String(spec.source)}.`);
  }
  const name = typeof spec.name === "string" ? spec.name : "";
  if (!name || PROTO_KEYS.has(name)) {
    throw new McpValidationError("Invalid MCP server name.");
  }

  let toolPrefix: string;
  if (spec.source === "plugin") {
    if (name === "botling" || !PLUGIN_SERVER_NAME_RE.test(name)) {
      throw new McpValidationError("Plugin MCP server name must start with \"plugin_\" and use safe characters.");
    }
    toolPrefix = name;
  } else {
    if (!isSafeExternalMcpName(name)) {
      throw new McpValidationError("Invalid external MCP server name.");
    }
    if (isReservedMcpName(name)) {
      throw new McpValidationError(`Reserved MCP server name is forbidden for external servers: ${name}.`);
    }
    toolPrefix = `ext_${name.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  }

  if (!isPlainObject(spec.config)) {
    throw new McpValidationError("MCP server config must be a plain object.");
  }
  const rawConfig = spec.config as Record<string, unknown>;
  const configHash = canonicalExternalMcpHash(rawConfig);
  if (spec.expectedConfigHash !== undefined) {
    if (typeof spec.expectedConfigHash !== "string" || !EXTERNAL_MCP_HASH.test(spec.expectedConfigHash)) {
      throw new McpValidationError("Invalid expectedConfigHash format.");
    }
    if (spec.expectedConfigHash !== configHash) {
      throw new McpValidationError("External MCP configuration hash mismatch (trust invalidated).");
    }
  }

  const parsedConfig = parseUpstreamConfig(rawConfig, spec.cwd);
  const realCwd = parsedConfig.transport === "stdio" ? (parsedConfig.cwd ?? "") : "";
  const poolKey = createHash("sha256")
    .update(canonicalJson({ source: spec.source, configHash, cwd: realCwd }))
    .digest("hex");

  const redacted = redactExternalMcpSummary(rawConfig);
  const secretValues = collectSecretValues(rawConfig);

  return {
    source: spec.source,
    serverName: name,
    toolPrefix,
    poolKey,
    configHash,
    config: parsedConfig,
    secretValues,
    summary: redacted.summary,
    envKeys: redacted.envKeys,
    headerKeys: redacted.headerKeys,
    allowInWorker: spec.allowInWorker === true,
  };
}

function validateUpstreamTools(rawTools: unknown[], serverName: string): readonly McpToolDefinition[] {
  const seen = new Set<string>();
  const validated: McpToolDefinition[] = [];
  for (const raw of rawTools) {
    if (!isPlainObject(raw)) {
      throw new McpValidationError(`Upstream MCP server "${serverName}" returned a malformed tool entry.`);
    }
    const name = raw.name;
    if (typeof name !== "string" || !TOOL_NAME_RE.test(name) || PROTO_KEYS.has(name)) {
      throw new McpValidationError(`Upstream MCP server "${serverName}" returned an invalid tool name.`);
    }
    if (seen.has(name)) {
      throw new McpValidationError(`Upstream MCP server "${serverName}" declared duplicate tool "${name}".`);
    }
    seen.add(name);
    const description = typeof raw.description === "string" ? raw.description : "";
    const rawSchema = raw.inputSchema === undefined ? { type: "object", properties: {} } : raw.inputSchema;
    if (!isPlainObject(rawSchema)) {
      throw new McpValidationError(`Upstream MCP server "${serverName}" returned invalid inputSchema for "${name}".`);
    }
    validated.push(
      deepFreeze({
        name,
        description,
        inputSchema: canonicalizeSchema(rawSchema),
      }),
    );
  }
  validated.sort((a, b) => asciiCompare(a.name, b.name));
  return Object.freeze(validated);
}

function redactResultIfError(result: McpToolCallResult, secretValues: readonly string[]): McpToolCallResult {
  if (!result.isError) return result;
  return {
    isError: true,
    content: result.content.map((item) => {
      if (isPlainObject(item) && item.type === "text" && typeof item.text === "string") {
        return { ...item, text: redactSecrets(item.text, secretValues) };
      }
      return item;
    }),
  };
}

export class ExternalMcpProxyPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly allEntries = new Set<PoolEntry>();
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly idleTimeoutMs: number;
  private readonly clientOptions: UpstreamClientOptions;
  private readonly clientFactory: (spec: NormalizedServerSpec, options: UpstreamClientOptions) => UpstreamMcpClient;
  private closed = false;
  private closingPromise: Promise<void> | null = null;

  constructor(options: ExternalMcpProxyPoolOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.clientOptions = {
      ledger: options.ledger,
      processTree: options.processTree,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      callTimeoutMs: options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
      terminateGraceMs: options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS,
      maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    };
    this.clientFactory = options.clientFactory ?? createUpstreamMcpClient;
  }

  async acquire(spec: ExternalServerSpec): Promise<PooledServerLease> {
    if (this.closed) {
      throw new McpProxyError(-32000, "External MCP proxy pool is closed.");
    }
    const normalized = normalizeExternalServerSpec(spec);

    let entry = this.entries.get(normalized.poolKey);
    if (entry && (entry.crashed || entry.closing)) {
      this.entries.delete(normalized.poolKey);
      entry = undefined;
    }
    if (!entry) {
      entry = {
        normalized,
        refCount: 0,
        client: null,
        initPromise: null,
        tools: null,
        idleTimer: null,
        crashed: false,
        crashedReason: null,
        closing: false,
      };
      this.entries.set(normalized.poolKey, entry);
      this.allEntries.add(entry);
    }

    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.refCount += 1;

    let initialized: { client: UpstreamMcpClient; tools: readonly McpToolDefinition[] };
    try {
      initialized = await this.ensureInitialized(entry);
      if (this.closed || entry.closing || entry.crashed) {
        throw new McpProxyError(-32000, entry.crashedReason ?? "Upstream MCP server closed during startup.");
      }
    } catch (err: unknown) {
      entry.refCount = Math.max(0, entry.refCount - 1);
      if (entry.refCount === 0) {
        await this.evictAndCloseEntry(entry);
      }
      if (err instanceof McpValidationError || err instanceof McpProxyError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new McpProxyError(-32000, redactSecrets(msg, normalized.secretValues));
    }

    const leaseId = randomUUID();
    const record: LeaseRecord = { entry, released: false };
    this.leases.set(leaseId, record);

    const lease: PooledServerLease = {
      leaseId,
      poolKey: normalized.poolKey,
      source: normalized.source,
      serverName: normalized.serverName,
      toolPrefix: normalized.toolPrefix,
      configHash: normalized.configHash,
      tools: initialized.tools,
      pid: initialized.client.pid,
      isReleased: () => record.released,
      release: async () => {
        await this.releaseLease(leaseId);
      },
    };
    return lease;
  }

  async callTool(
    lease: PooledServerLease,
    upstreamToolName: string,
    args: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<McpToolCallResult> {
    if (this.closed) {
      throw new McpProxyError(-32000, "External MCP proxy pool is closed.");
    }
    const record = this.leases.get(lease.leaseId);
    if (!record || record.released) {
      throw new McpProxyError(-32000, "External MCP server lease has been released.");
    }
    const entry = record.entry;
    if (entry.crashed || entry.closing || !entry.client || !entry.client.alive) {
      throw new McpProxyError(
        -32000,
        entry.crashedReason ?? "Upstream MCP server is unavailable (crashed or closed).",
      );
    }

    const client = entry.client;
    try {
      const result = await client.callTool(upstreamToolName, args, options);
      // CS-02: re-check pool & lease authority after awaiting upstream RPC.
      if (this.closed || record.released) {
        throw new McpProxyError(-32000, "External MCP server lease revoked during call.");
      }
      return redactResultIfError(result, entry.normalized.secretValues);
    } catch (err: unknown) {
      if (err instanceof McpProxyError) {
        throw new McpProxyError(err.code, redactSecrets(err.message, entry.normalized.secretValues));
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new McpProxyError(-32000, redactSecrets(msg, entry.normalized.secretValues));
    }
  }

  /** Renderer- and log-safe snapshot of pooled upstream servers (zero secret values). */
  listEntries(): PooledServerSummary[] {
    return [...this.allEntries]
      .map((entry) => ({
        poolKey: entry.normalized.poolKey,
        source: entry.normalized.source,
        serverName: entry.normalized.serverName,
        toolPrefix: entry.normalized.toolPrefix,
        transport: entry.normalized.config.transport,
        summary: entry.normalized.summary,
        envKeys: [...entry.normalized.envKeys],
        headerKeys: [...entry.normalized.headerKeys],
        refCount: entry.refCount,
        alive: Boolean(entry.client?.alive) && !entry.crashed && !entry.closing,
        crashed: entry.crashed,
        pid: entry.client?.pid ?? null,
      }))
      .sort((a, b) => asciiCompare(a.toolPrefix, b.toolPrefix) || asciiCompare(a.poolKey, b.poolKey));
  }

  async close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closed = true;
    for (const record of this.leases.values()) {
      record.released = true;
    }
    this.leases.clear();
    const toClose = [...this.allEntries];
    this.entries.clear();
    this.closingPromise = Promise.all(toClose.map((entry) => this.evictAndCloseEntry(entry))).then(() => undefined);
    return this.closingPromise;
  }

  private ensureInitialized(
    entry: PoolEntry,
  ): Promise<{ client: UpstreamMcpClient; tools: readonly McpToolDefinition[] }> {
    if (entry.client && entry.client.alive && entry.tools && !entry.crashed) {
      return Promise.resolve({ client: entry.client, tools: entry.tools });
    }
    if (entry.initPromise) return entry.initPromise;

    const promise = (async () => {
      const client = this.clientFactory(entry.normalized, this.clientOptions);
      entry.client = client;
      client.onUnexpectedExit((reason) => {
        entry.crashed = true;
        entry.crashedReason = redactSecrets(reason, entry.normalized.secretValues);
        entry.client = null;
        entry.initPromise = null;
        if (this.entries.get(entry.normalized.poolKey) === entry) {
          this.entries.delete(entry.normalized.poolKey);
        }
        if (entry.refCount === 0) {
          this.allEntries.delete(entry);
        }
      });

      try {
        await client.initialize();
        const rawTools = await client.listTools();
        const tools = validateUpstreamTools(rawTools, entry.normalized.serverName);
        entry.tools = tools;
        return { client, tools };
      } catch (err: unknown) {
        entry.initPromise = null;
        if (entry.client === client) entry.client = null;
        await client.close().catch(() => {});
        throw err;
      }
    })();

    entry.initPromise = promise;
    return promise;
  }

  private async releaseLease(leaseId: string): Promise<void> {
    const record = this.leases.get(leaseId);
    if (!record || record.released) return;
    record.released = true;
    this.leases.delete(leaseId);

    const entry = record.entry;
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount > 0) return;

    if (this.closed || entry.crashed || this.idleTimeoutMs <= 0) {
      await this.evictAndCloseEntry(entry);
      return;
    }

    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.refCount === 0) {
        void this.evictAndCloseEntry(entry);
      }
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private async evictAndCloseEntry(entry: PoolEntry): Promise<void> {
    entry.closing = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.entries.get(entry.normalized.poolKey) === entry) {
      this.entries.delete(entry.normalized.poolKey);
    }
    const client = entry.client;
    entry.client = null;
    entry.initPromise = null;
    if (client) {
      await client.close().catch(() => {});
    }
    this.allEntries.delete(entry);
  }
}
