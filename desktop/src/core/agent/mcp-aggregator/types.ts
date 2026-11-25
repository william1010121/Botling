// Public & internal TypeScript contracts for Botling 4 UnifiedMcpAggregator and ExternalMcpProxyPool.
// Zero Effect or t3-providers imports allowed.

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface McpTextContent {
  readonly type: "text";
  readonly text: string;
}

export interface McpToolCallResult {
  readonly content: readonly (McpTextContent | Record<string, unknown>)[];
  readonly isError?: boolean;
}

export type SessionScope = "head" | "worker" | "lean";

export type ExternalServerSourceKind = "plugin" | "claude-user" | "codex-user" | "project";

export interface StdioMcpServerConfig {
  readonly transport: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

export interface HttpMcpServerConfig {
  readonly transport: "http";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export type UpstreamMcpServerConfig = StdioMcpServerConfig | HttpMcpServerConfig;

export interface ExternalServerSpec {
  /** Source kind: Botling plugin `.mcp.json` or per-bot opted-in external MCP. */
  readonly source: ExternalServerSourceKind;
  /** Plugin servers: `plugin_<plugin>_<server>`. External servers: safe name (rejects `"botling"`, `"plugin_*"`). */
  readonly name: string;
  /** Raw `.mcp.json` / `external-mcp.ts` server config OR structured `UpstreamMcpServerConfig`. */
  readonly config: UpstreamMcpServerConfig | Record<string, unknown>;
  /** Optional canonical SHA-256 hash verified fail-closed against `canonicalExternalMcpHash(config)`. */
  readonly expectedConfigHash?: string;
  /** Optional working directory for stdio server processes. */
  readonly cwd?: string;
  /** Whether `"worker"` sessions may expose tools from this server (default false: least privilege). */
  readonly allowInWorker?: boolean;
}

export interface NormalizedServerSpec {
  readonly source: ExternalServerSourceKind;
  readonly serverName: string;
  readonly toolPrefix: string;
  readonly poolKey: string;
  readonly configHash: string;
  readonly config: UpstreamMcpServerConfig;
  readonly secretValues: readonly string[];
  readonly summary: string;
  readonly envKeys: readonly string[];
  readonly headerKeys: readonly string[];
  readonly allowInWorker: boolean;
}

export interface PooledServerSummary {
  readonly poolKey: string;
  readonly source: ExternalServerSourceKind;
  readonly serverName: string;
  readonly toolPrefix: string;
  readonly transport: "stdio" | "http";
  readonly summary: string;
  readonly envKeys: readonly string[];
  readonly headerKeys: readonly string[];
  readonly refCount: number;
  readonly alive: boolean;
  readonly crashed: boolean;
  readonly pid: number | null;
}

export interface PooledServerLease {
  readonly leaseId: string;
  readonly poolKey: string;
  readonly source: ExternalServerSourceKind;
  readonly serverName: string;
  readonly toolPrefix: string;
  readonly configHash: string;
  readonly tools: readonly McpToolDefinition[];
  readonly pid: number | null;
  isReleased(): boolean;
  release(): Promise<void>;
}

export interface BuiltInToolCallContext {
  readonly sessionId: string;
  readonly scope: SessionScope;
  readonly epoch: number;
  readonly specLocked: boolean;
  readonly signal: AbortSignal;
}

export type BuiltInToolHandler = (
  toolName: string,
  args: Record<string, unknown>,
  ctx: BuiltInToolCallContext,
) => Promise<McpToolCallResult | unknown>;

export interface ToolApprovalRequest {
  readonly sessionId: string;
  readonly scope: SessionScope;
  readonly epoch: number;
  readonly toolName: string;
  readonly source: "builtin" | "plugin" | "external";
  readonly args: Readonly<Record<string, unknown>>;
  readonly canonicalArgs: string;
  readonly hasSingleUseGrant: boolean;
  readonly signal?: AbortSignal;
}

export type ToolApprovalCheck = (
  req: ToolApprovalRequest,
) => "allow" | "deny" | Promise<"allow" | "deny">;

export interface RegisterSessionSpec {
  readonly sessionId?: string;
  readonly scope: SessionScope;
  readonly cwd?: string;
  readonly specLocked?: boolean | (() => boolean);
  readonly builtInTools?: readonly McpToolDefinition[];
  readonly onBuiltInToolCall?: BuiltInToolHandler;
  readonly externalServers?: readonly ExternalServerSpec[];
  /** Expose exactly one upstream's native tool names in its own authenticated view. */
  readonly nativeToolNames?: true;
  readonly requireApprovalFor?:
    | ReadonlySet<string>
    | ((toolName: string, source: "builtin" | "plugin" | "external") => boolean);
  readonly checkApproval?: ToolApprovalCheck;
  readonly allowPathToken?: boolean;
  /** A host-invoked view has no HTTP capability in either URL or headers. */
  readonly localOnly?: boolean;
}

export interface RegisteredMcpSession {
  readonly sessionId: string;
  readonly scope: SessionScope;
  readonly url: string;
  readonly token: string;
  readonly epoch: number;
  readonly tools: readonly McpToolDefinition[];
  readonly frozenToolsJson: string;
  readonly revoked: boolean;
  grantOnce(toolName: string, args: Record<string, unknown>, ttlMs?: number): void;
  callTool(toolName: string, args: Record<string, unknown>, epoch: number, signal: AbortSignal): Promise<McpToolCallResult | undefined>;
  bumpEpoch(options?: { rotateToken?: boolean }): { epoch: number; token: string };
  revoke(): Promise<void>;
}

/** Fail-closed configuration, namespace, collision, or schema validation error. */
export class McpValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpValidationError";
  }
}

/** Clean JSON-RPC-safe upstream transport, crash, or timeout error (always secret-redacted). */
export class McpProxyError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "McpProxyError";
    this.code = code;
  }
}
