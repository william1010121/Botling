// Public entry point for Botling 4 UnifiedMcpAggregator and ExternalMcpProxyPool.
// Zero Effect or t3-providers imports (checked by `npm run check:t3-boundary`).
export {
  PROTO_KEYS,
  asciiCompare,
  canonicalJson,
  canonicalizeSchema,
  cleanSingleLine,
  collectSecretValues,
  deepFreeze,
  isPlainObject,
  redactSecrets,
  resolveRealCwd,
} from "./canonical";
export {
  ExternalMcpProxyPool,
  PLUGIN_SERVER_NAME_RE,
  TOOL_NAME_RE,
  normalizeExternalServerSpec,
  type ExternalMcpProxyPoolOptions,
} from "./external-proxy-pool";
export {
  COORDINATOR_ONLY_TOOLS,
  DEFAULT_MAX_BODY_BYTES,
  LEAN_DISALLOWED_TOOLS,
  MCP_PROTOCOL_VERSION,
  UnifiedMcpAggregator,
  WORKER_ONLY_TOOLS,
  type UnifiedMcpAggregatorOptions,
} from "./server";
export {
  McpProxyError,
  McpValidationError,
  type BuiltInToolCallContext,
  type BuiltInToolHandler,
  type ExternalServerSourceKind,
  type ExternalServerSpec,
  type HttpMcpServerConfig,
  type McpTextContent,
  type McpToolCallResult,
  type McpToolDefinition,
  type NormalizedServerSpec,
  type PooledServerLease,
  type PooledServerSummary,
  type RegisterSessionSpec,
  type RegisteredMcpSession,
  type SessionScope,
  type StdioMcpServerConfig,
  type ToolApprovalCheck,
  type ToolApprovalRequest,
  type UpstreamMcpServerConfig,
} from "./types";
export {
  HttpUpstreamClient,
  StdioUpstreamClient,
  createUpstreamMcpClient,
  type UpstreamClientOptions,
  type UpstreamMcpClient,
} from "./upstream-client";
