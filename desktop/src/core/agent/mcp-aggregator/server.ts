// Unified Loopback HTTP MCP Aggregator (Botling 4 Phase 1B-2a).
// Single 127.0.0.1:0 HTTP JSON-RPC 2.0 server shared across engines, with:
// - Origin header 403 rejection, strict Content-Type (415), UTF-8 byte body cap (413),
//   constant-time Bearer token validation (401), epoch revocation & CS-02 mid-await re-checks
// - 4 KV Prompt Cache Hard Rules (deterministic ordering, canonical frozen schemas,
//   zero dynamic interpolation, byte-identical session-frozen tools/list with listChanged: false)
// - Session scopes ("head" | "worker" | "lean"), specLocked runtime guard, and single-use grants.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ProcessLedger } from "../../process/ledger";
import { SPEC_DENIED } from "../../spec-guard";
import {
  PROTO_KEYS,
  asciiCompare,
  canonicalJson,
  canonicalizeSchema,
  cleanSingleLine,
  deepFreeze,
  isPlainObject,
  redactSecrets,
} from "./canonical";
import {
  ExternalMcpProxyPool,
  TOOL_NAME_RE,
  normalizeExternalServerSpec,
  type ExternalMcpProxyPoolOptions,
} from "./external-proxy-pool";
import {
  COORDINATOR_ONLY_TOOLS,
  LEAN_DISALLOWED_TOOLS,
  WORKER_ONLY_TOOLS,
  evaluateSpecLocked,
  formatBuiltInResult,
  isJsonContentType,
  isToolAllowedInScope,
  mintSessionToken,
  normalizeFileArgs,
  sendJson,
  sendRpcError,
  violatesSpecGuard,
} from "./session-policy";
import {
  McpProxyError,
  McpValidationError,
  type BuiltInToolHandler,
  type ExternalServerSpec,
  type McpToolCallResult,
  type McpToolDefinition,
  type PooledServerLease,
  type RegisterSessionSpec,
  type RegisteredMcpSession,
  type SessionScope,
  type ToolApprovalCheck,
} from "./types";

export { COORDINATOR_ONLY_TOOLS, LEAN_DISALLOWED_TOOLS, WORKER_ONLY_TOOLS };
export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const MCP_PROTOCOL_VERSION = "2025-03-26";

const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const BEARER_HEADER_RE = /^Bearer\s+([A-Za-z0-9_-]{32,128})$/;
const VALID_SCOPES: ReadonlySet<SessionScope> = new Set(["head", "worker", "lean"]);

export interface UnifiedMcpAggregatorOptions {
  readonly pool?: ExternalMcpProxyPool;
  readonly ledger?: ProcessLedger;
  readonly maxBodyBytes?: number;
  readonly poolOptions?: ExternalMcpProxyPoolOptions;
}

type FrozenToolRoute =
  | { readonly source: "builtin"; readonly toolName: string }
  | { readonly source: "plugin" | "external"; readonly lease: PooledServerLease; readonly upstreamToolName: string };

interface ToolCallReply {
  readonly signal?: AbortSignal;
  result(result: McpToolCallResult): void;
  error(code: number, message: string): void;
  stale(status: number, message: string): void;
}

interface SessionState {
  readonly sessionId: string;
  readonly scope: SessionScope;
  readonly cwd?: string;
  readonly specLocked: boolean | (() => boolean);
  readonly onBuiltInToolCall?: BuiltInToolHandler;
  readonly requireApprovalFor?: RegisterSessionSpec["requireApprovalFor"];
  readonly checkApproval?: ToolApprovalCheck;
  readonly allowPathToken: boolean;
  readonly localOnly: boolean;
  readonly tools: readonly McpToolDefinition[];
  readonly frozenToolsJson: string;
  readonly toolMap: ReadonlyMap<string, FrozenToolRoute>;
  readonly leases: readonly PooledServerLease[];
  readonly grants: Map<string, number[]>;
  readonly inFlightControllers: Set<AbortController>;
  token: string;
  tokenBuf: Buffer;
  tokenDigest: Buffer;
  epoch: number;
  revoked: boolean;
}

export class UnifiedMcpAggregator {
  private readonly ownedPool: boolean;
  private readonly proxyPool: ExternalMcpProxyPool;
  private readonly maxBodyBytes: number;
  private readonly sessions = new Map<string, SessionState>();
  private readonly handles = new Map<string, RegisteredMcpSession>();
  private server: Server | null = null;
  private boundPort: number | null = null;
  private closed = false;
  private closingPromise: Promise<void> | null = null;

  constructor(options: UnifiedMcpAggregatorOptions = {}) {
    if (options.pool) {
      this.proxyPool = options.pool;
      this.ownedPool = false;
    } else {
      this.proxyPool = new ExternalMcpProxyPool({
        ...options.poolOptions,
        ...(options.ledger ? { ledger: options.ledger } : {}),
      });
      this.ownedPool = true;
    }
    const cap = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    if (!Number.isInteger(cap) || cap < 64) {
      throw new McpValidationError("maxBodyBytes must be an integer >= 64.");
    }
    this.maxBodyBytes = cap;
  }

  get pool(): ExternalMcpProxyPool {
    return this.proxyPool;
  }

  get port(): number | null {
    return this.boundPort;
  }

  get url(): string | null {
    return this.boundPort !== null ? `http://127.0.0.1:${this.boundPort}/mcp` : null;
  }

  async start(): Promise<{ host: "127.0.0.1"; port: number; url: string }> {
    if (this.closed) throw new Error("UnifiedMcpAggregator is closed.");
    if (this.server && this.boundPort !== null) {
      return { host: "127.0.0.1", port: this.boundPort, url: `http://127.0.0.1:${this.boundPort}/mcp` };
    }
    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch(() => {
        if (!res.writableEnded) sendJson(res, 500, { error: "Internal MCP aggregator error." });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("UnifiedMcpAggregator failed to bind loopback TCP port.");
    }
    this.server = server;
    this.boundPort = addr.port;
    return { host: "127.0.0.1", port: addr.port, url: `http://127.0.0.1:${addr.port}/mcp` };
  }

  async registerSession(spec: RegisterSessionSpec): Promise<RegisteredMcpSession> {
    if (this.closed || !this.server || this.boundPort === null) {
      throw new McpValidationError("UnifiedMcpAggregator must be started before registering sessions.");
    }
    if (!VALID_SCOPES.has(spec.scope)) {
      throw new McpValidationError(`Invalid session scope: ${String(spec.scope)}.`);
    }
    const sessionId = spec.sessionId ?? randomUUID();
    if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId) || PROTO_KEYS.has(sessionId)) {
      throw new McpValidationError("Invalid sessionId.");
    }
    if (this.sessions.has(sessionId)) {
      throw new McpValidationError(`Session "${sessionId}" is already registered.`);
    }

    // 1. Validate, scope-filter, canonicalize, and sort Botling built-in tools first.
    const toolMap = new Map<string, FrozenToolRoute>();
    const builtInFrozen: McpToolDefinition[] = [];
    for (const rawTool of spec.builtInTools ?? []) {
      if (!isPlainObject(rawTool) || typeof rawTool.name !== "string" || !TOOL_NAME_RE.test(rawTool.name) || PROTO_KEYS.has(rawTool.name)) {
        throw new McpValidationError("Invalid built-in tool definition.");
      }
      if (typeof rawTool.description !== "string" || !isPlainObject(rawTool.inputSchema)) {
        throw new McpValidationError(`Invalid built-in tool schema for "${rawTool.name}".`);
      }
      if (!isToolAllowedInScope(rawTool.name, spec.scope)) continue;
      if (toolMap.has(rawTool.name)) {
        throw new McpValidationError(`Duplicate built-in tool name "${rawTool.name}".`);
      }
      const frozen = deepFreeze({
        name: rawTool.name,
        description: rawTool.description,
        inputSchema: canonicalizeSchema(rawTool.inputSchema as Record<string, unknown>),
      });
      builtInFrozen.push(frozen);
      toolMap.set(frozen.name, { source: "builtin", toolName: frozen.name });
    }
    builtInFrozen.sort((a, b) => asciiCompare(a.name, b.name));

    // 2. Scope-filter and pre-validate external/plugin servers BEFORE spawning anything.
    const eligibleServers: ExternalServerSpec[] =
      spec.scope === "lean"
        ? []
        : spec.scope === "worker"
          ? (spec.externalServers ?? []).filter((s) => s.allowInWorker === true)
          : [...(spec.externalServers ?? [])];

    if (spec.nativeToolNames && (eligibleServers.length !== 1 || spec.builtInTools?.length)) {
      throw new McpValidationError("A native-name MCP view must serve exactly one upstream and no built-in tools.");
    }

    const seenPrefixes = new Set<string>();
    for (const srv of eligibleServers) {
      const normalized = normalizeExternalServerSpec(srv);
      if (seenPrefixes.has(normalized.toolPrefix)) {
        throw new McpValidationError(`Duplicate MCP server namespace prefix "${normalized.toolPrefix}".`);
      }
      seenPrefixes.add(normalized.toolPrefix);
    }

    // 3. Acquire leases and collect canonically sorted proxied tools (releasing partial leases on error).
    const leases: PooledServerLease[] = [];
    const proxiedFrozen: McpToolDefinition[] = [];
    try {
      for (const srv of eligibleServers) {
        const lease = await this.proxyPool.acquire(srv);
        leases.push(lease);
        for (const upstreamTool of lease.tools) {
          if (spec.nativeToolNames && !isToolAllowedInScope(upstreamTool.name, spec.scope)) continue;
          const fullName = spec.nativeToolNames ? upstreamTool.name : `${lease.toolPrefix}__${upstreamTool.name}`;
          if (toolMap.has(fullName)) {
            throw new McpValidationError(`Duplicate MCP tool name "${fullName}".`);
          }
          const frozen = deepFreeze({
            name: fullName,
            description: upstreamTool.description,
            inputSchema: canonicalizeSchema(upstreamTool.inputSchema as Record<string, unknown>),
          });
          proxiedFrozen.push(frozen);
          toolMap.set(fullName, {
            source: lease.source === "plugin" ? "plugin" : "external",
            lease,
            upstreamToolName: upstreamTool.name,
          });
        }
      }
      // CS-02: re-check aggregator open & sessionId unique after awaiting upstream startup.
      if (this.closed || this.boundPort === null || this.sessions.has(sessionId)) {
        throw new McpValidationError("Aggregator closed or sessionId collided during registration.");
      }
    } catch (err: unknown) {
      await Promise.all(leases.map((lease) => lease.release().catch(() => {})));
      throw err;
    }

    proxiedFrozen.sort((a, b) => asciiCompare(a.name, b.name));

    // 4. Freeze session snapshot ONCE for the entire session lifetime (KV Prompt Cache §4.3).
    const frozenTools: readonly McpToolDefinition[] = Object.freeze([...builtInFrozen, ...proxiedFrozen]);
    const frozenToolsJson = JSON.stringify({ tools: frozenTools });
    const minted = mintSessionToken();
    const state: SessionState = {
      sessionId,
      scope: spec.scope,
      cwd: spec.cwd,
      specLocked: spec.specLocked ?? false,
      onBuiltInToolCall: spec.onBuiltInToolCall,
      requireApprovalFor: spec.requireApprovalFor,
      checkApproval: spec.checkApproval,
      allowPathToken: spec.allowPathToken === true,
      localOnly: spec.localOnly === true,
      tools: frozenTools,
      frozenToolsJson,
      toolMap,
      leases,
      grants: new Map(),
      inFlightControllers: new Set(),
      token: minted.token,
      tokenBuf: minted.tokenBuf,
      tokenDigest: minted.tokenDigest,
      epoch: 1,
      revoked: false,
    };

    const baseUrl = `http://127.0.0.1:${this.boundPort}/mcp`;
    const handle: RegisteredMcpSession = {
      sessionId,
      scope: spec.scope,
      url: baseUrl,
      get token() { return state.token; },
      get epoch() { return state.epoch; },
      tools: frozenTools,
      frozenToolsJson,
      get revoked() { return state.revoked; },
      grantOnce: (toolName, args, ttlMs = 60_000) => {
        if (state.revoked || this.closed || !state.toolMap.has(toolName)) return;
        let normalizedArgs: Record<string, unknown>;
        try {
          normalizedArgs = normalizeFileArgs(toolName, args);
        } catch {
          return;
        }
        const key = `${toolName}:${canonicalJson(normalizedArgs)}`;
        const list = state.grants.get(key) ?? [];
        list.push(Date.now() + Math.max(1, ttlMs));
        state.grants.set(key, list);
      },
      bumpEpoch: (options) => this.bumpSessionEpoch(sessionId, options),
      revoke: () => this.revokeSession(sessionId),
      callTool: async (name, args, epoch, signal) => {
        if (!state.localOnly || signal.aborted) return undefined;
        const params = { name, arguments: args };
        const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }));
        if (bytes > this.maxBodyBytes) return undefined;
        let reply: McpToolCallResult | undefined;
        await this.handleToolsCall(state, epoch, params, {
          signal,
          result: result => { reply = result; },
          error() {},
          stale() {},
        });
        return reply;
      },
    };

    this.sessions.set(sessionId, state);
    this.handles.set(sessionId, handle);
    return handle;
  }

  getSession(sessionId: string): RegisteredMcpSession | undefined {
    return this.handles.get(sessionId);
  }

  bumpSessionEpoch(
    sessionId: string,
    options: { rotateToken?: boolean } = {},
  ): { epoch: number; token: string } {
    const state = this.sessions.get(sessionId);
    if (!state || state.revoked) {
      throw new McpValidationError(`Session "${sessionId}" is not active.`);
    }
    state.epoch += 1;
    state.grants.clear();
    if (options.rotateToken) {
      const minted = mintSessionToken();
      state.token = minted.token;
      state.tokenBuf = minted.tokenBuf;
      state.tokenDigest = minted.tokenDigest;
    }
    for (const controller of state.inFlightControllers) {
      controller.abort(new Error("epoch-bumped"));
    }
    return { epoch: state.epoch, token: state.token };
  }

  async revokeSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (!state.revoked) {
      state.revoked = true;
      state.epoch += 1;
      state.grants.clear();
      for (const controller of state.inFlightControllers) {
        controller.abort(new Error("session-revoked"));
      }
      state.inFlightControllers.clear();
    }
    this.sessions.delete(sessionId);
    this.handles.delete(sessionId);
    await Promise.all(state.leases.map((lease) => lease.release().catch(() => {})));
  }

  async close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closed = true;
    this.closingPromise = (async () => {
      const sessionIds = [...this.sessions.keys()];
      await Promise.all(sessionIds.map((id) => this.revokeSession(id)));
      const server = this.server;
      this.server = null;
      this.boundPort = null;
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      if (this.ownedPool) await this.proxyPool.close();
    })();
    return this.closingPromise;
  }

  private rejectIfStale(session: SessionState, requestEpoch: number, stale: ToolCallReply["stale"]): boolean {
    if (this.closed || session.revoked) {
      stale(401, "Session revoked.");
      return true;
    }
    if (session.epoch !== requestEpoch) {
      stale(403, "Session epoch expired.");
      return true;
    }
    return false;
  }

  private authenticateToken(candidate: string, requirePathTokenOptIn: boolean): SessionState | null {
    const providedBuf = Buffer.from(candidate, "utf8");
    const providedDigest = createHash("sha256").update(providedBuf).digest();
    let matched: SessionState | null = null;
    for (const session of this.sessions.values()) {
      const digestEqual = timingSafeEqual(providedDigest, session.tokenDigest);
      const exactEqual =
        providedBuf.byteLength === session.tokenBuf.byteLength &&
        timingSafeEqual(providedBuf, session.tokenBuf);
      if (digestEqual && exactEqual && !session.revoked && !session.localOnly && (!requirePathTokenOptIn || session.allowPathToken)) {
        matched = session;
      }
    }
    return matched;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.closed) {
      sendJson(res, 503, { error: "MCP aggregator closed." });
      return;
    }
    if (Object.hasOwn(req.headers, "origin")) {
      sendJson(res, 403, { error: "Origin header forbidden." });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method not allowed." }, { Allow: "POST" });
      return;
    }

    const rawUrl = req.url ?? "";
    let session: SessionState | null = null;
    if (rawUrl === "/mcp") {
      const auth = req.headers.authorization;
      const match = typeof auth === "string" ? BEARER_HEADER_RE.exec(auth.trim()) : null;
      if (!match?.[1]) {
        sendJson(res, 401, { error: "Missing or invalid Bearer token." });
        return;
      }
      session = this.authenticateToken(match[1], false);
      if (!session) {
        sendJson(res, 401, { error: "Unauthorized." });
        return;
      }
    } else if (rawUrl.startsWith("/mcp/") && rawUrl.length > 5 && !rawUrl.includes("?") && !rawUrl.slice(5).includes("/")) {
      session = this.authenticateToken(rawUrl.slice(5), true);
      if (!session) {
        sendJson(res, 404, { error: "Not found." });
        return;
      }
    } else {
      sendJson(res, 404, { error: "Not found." });
      return;
    }

    const epochHeader = req.headers["x-botling-epoch"];
    if (epochHeader !== undefined && (typeof epochHeader !== "string" || epochHeader.trim() !== String(session.epoch))) {
      sendJson(res, 403, { error: "Stale session epoch." });
      return;
    }

    const rawContentType = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined;
    if (!isJsonContentType(rawContentType)) {
      sendJson(res, 415, { error: "Content-Type must be application/json." });
      return;
    }

    const requestEpoch = session.epoch;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        totalBytes += buf.byteLength;
        if (totalBytes > this.maxBodyBytes) {
          sendJson(res, 413, { error: "Payload too large." }, { Connection: "close" });
          req.resume();
          return;
        }
        chunks.push(buf);
      }
    } catch {
      return;
    }

    // CS-02: re-check session authority & epoch after body read await.
    const stale = (status: number, message: string) => sendJson(res, status, { error: message });
    if (this.rejectIfStale(session, requestEpoch, stale)) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      sendRpcError(res, null, -32700, "Parse error.", 400);
      return;
    }
    if (!isPlainObject(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
      sendRpcError(res, isPlainObject(parsed) ? parsed.id : null, -32600, "Invalid JSON-RPC 2.0 request.", 400);
      return;
    }
    if (!Object.hasOwn(parsed, "id") || parsed.id === undefined) {
      res.writeHead(202).end();
      return;
    }

    const id = parsed.id;
    const method = parsed.method;
    if (method === "initialize") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "botling", version: "4.0.0" },
        },
      });
      return;
    }
    if (method === "ping") {
      sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${session.frozenToolsJson}}`);
      return;
    }
    if (method !== "tools/call") {
      sendRpcError(res, id, -32601, "Unsupported MCP method.");
      return;
    }
    await this.handleToolsCall(session, requestEpoch, parsed.params ?? {}, {
      stale,
      result: result => sendJson(res, 200, { jsonrpc: "2.0", id, result }),
      error: (code, message) => sendRpcError(res, id, code, message),
    });
  }

  private async handleToolsCall(
    session: SessionState,
    requestEpoch: number,
    params: unknown,
    reply: ToolCallReply,
  ): Promise<void> {
    const stale = () => reply.signal?.aborted || this.rejectIfStale(session, requestEpoch, reply.stale);
    if (stale()) return;
    if (!isPlainObject(params) || typeof params.name !== "string") {
      reply.error(-32602, "Invalid tools/call params.");
      return;
    }
    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      reply.error(-32602, "Tool arguments must be an object.");
      return;
    }

    const toolName = params.name;
    const route = session.toolMap.get(toolName);
    if (!route) {
      reply.error(-32602, "Tool not allowed in this session.");
      return;
    }

    let normalizedArgs: Record<string, unknown>;
    try {
      normalizedArgs = normalizeFileArgs(toolName, (params.arguments as Record<string, unknown> | undefined) ?? {});
    } catch (err: unknown) {
      reply.error(-32602, cleanSingleLine(err instanceof Error ? err.message : "Invalid tool arguments."));
      return;
    }

    if (evaluateSpecLocked(session.scope, session.specLocked) && violatesSpecGuard(toolName, normalizedArgs, session.cwd)) {
      reply.result({ isError: true, content: [{ type: "text", text: SPEC_DENIED }] });
      return;
    }

    const requiresGrant = this.needsApproval(session, toolName, route.source);
    const canonicalArgs = canonicalJson(normalizedArgs);
    const grantKey = `${toolName}:${canonicalArgs}`;

    if (requiresGrant || session.checkApproval) {
      const hasGrantBefore = this.hasActiveGrant(session, grantKey);
      if (session.checkApproval) {
        let decision: "allow" | "deny";
        try {
          const rawDecision = await session.checkApproval({
            sessionId: session.sessionId,
            scope: session.scope,
            epoch: requestEpoch,
            toolName,
            source: route.source,
            args: normalizedArgs,
            canonicalArgs,
            hasSingleUseGrant: hasGrantBefore,
            ...(reply.signal ? { signal: reply.signal } : {}),
          });
          decision = rawDecision === "allow" ? "allow" : "deny";
        } catch {
          decision = "deny";
        }
        // CS-02: re-check session active, epoch, and specLocked after approval await!
        if (stale()) return;
        if (evaluateSpecLocked(session.scope, session.specLocked) && violatesSpecGuard(toolName, normalizedArgs, session.cwd)) {
          reply.result({ isError: true, content: [{ type: "text", text: SPEC_DENIED }] });
          return;
        }
        if (decision !== "allow") {
          reply.error(-32003, "Tool call not approved.");
          return;
        }
        if (requiresGrant && hasGrantBefore) this.consumeGrant(session, grantKey);
      } else if (requiresGrant && !this.consumeGrant(session, grantKey)) {
        reply.error(-32003, "Tool call not approved.");
        return;
      }
    }

    const controller = new AbortController();
    const signal = reply.signal ? AbortSignal.any([reply.signal, controller.signal]) : controller.signal;
    session.inFlightControllers.add(controller);
    try {
      let result: McpToolCallResult;
      if (route.source === "builtin") {
        if (!session.onBuiltInToolCall) {
          reply.error(-32000, "No built-in tool handler configured.");
          return;
        }
        try {
          const raw = await session.onBuiltInToolCall(toolName, normalizedArgs, {
            sessionId: session.sessionId,
            scope: session.scope,
            epoch: requestEpoch,
            specLocked: evaluateSpecLocked(session.scope, session.specLocked),
            signal,
          });
          result = formatBuiltInResult(raw);
        } catch (err: unknown) {
          if (stale()) return;
          const msg = err instanceof Error ? err.message : String(err);
          result = { isError: true, content: [{ type: "text", text: redactSecrets(msg) }] };
        }
      } else {
        try {
          result = await this.proxyPool.callTool(route.lease, route.upstreamToolName, normalizedArgs, {
            signal,
          });
        } catch (err: unknown) {
          if (stale()) return;
          if (err instanceof McpProxyError) {
            reply.error(err.code, err.message);
            return;
          }
          reply.error(-32000, redactSecrets(err instanceof Error ? err.message : String(err)));
          return;
        }
      }

      if (stale()) return;
      reply.result(result);
    } finally {
      session.inFlightControllers.delete(controller);
    }
  }

  private needsApproval(
    session: SessionState,
    toolName: string,
    source: "builtin" | "plugin" | "external",
  ): boolean {
    const policy = session.requireApprovalFor;
    if (!policy) return false;
    if (typeof policy === "function") {
      try {
        return policy(toolName, source) === true;
      } catch {
        return true;
      }
    }
    return policy.has(toolName);
  }

  private hasActiveGrant(session: SessionState, grantKey: string): boolean {
    const now = Date.now();
    const list = session.grants.get(grantKey);
    if (!list) return false;
    const valid = list.filter((deadline) => deadline > now);
    if (valid.length === 0) {
      session.grants.delete(grantKey);
      return false;
    }
    session.grants.set(grantKey, valid);
    return true;
  }

  private consumeGrant(session: SessionState, grantKey: string): boolean {
    const now = Date.now();
    const list = session.grants.get(grantKey);
    if (!list) return false;
    const valid = list.filter((deadline) => deadline > now);
    if (valid.length === 0) {
      session.grants.delete(grantKey);
      return false;
    }
    valid.shift();
    if (valid.length === 0) session.grants.delete(grantKey);
    else session.grants.set(grantKey, valid);
    return true;
  }
}
