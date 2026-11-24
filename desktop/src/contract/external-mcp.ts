// Botling 3 per-bot external MCP opt-in: wire shapes for `externalMcp.view` and `externalMcp.setBot`.
// Only safe metadata crosses the server -> renderer boundary: env/header values and URL credentials never leave core.
import { z } from "zod";
import { BotId } from "./views";

/** Safe MCP server key (no slashes, spaces, or control characters). */
export const ExternalMcpName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
export const ExternalMcpHash = z.string().regex(/^[0-9a-f]{64}$/);
export const ExternalMcpSource = z.enum(["claude-user", "project"]);
export type ExternalMcpSource = z.infer<typeof ExternalMcpSource>;
export const ExternalMcpTransport = z.enum(["stdio", "http", "sse", "other"]);
export type ExternalMcpTransport = z.infer<typeof ExternalMcpTransport>;
export const ExternalMcpTrustState = z.enum(["active", "changed", "missing", "disabled"]);
export type ExternalMcpTrustState = z.infer<typeof ExternalMcpTrustState>;

export const ExternalMcpServerView = z.strictObject({
  name: ExternalMcpName,
  source: ExternalMcpSource,
  transport: ExternalMcpTransport,
  /** Redacted single-line summary (command + safe args or URL origin/path without credentials/query). */
  summary: z.string().max(200),
  /** Sorted environment variable key names only (values are never exposed). */
  envKeys: z.array(z.string().max(100)).max(100),
  /** Sorted HTTP header key names only (values are never exposed). */
  headerKeys: z.array(z.string().max(100)).max(100),
  enabled: z.boolean(),
  trustState: ExternalMcpTrustState,
  /** Live canonical SHA-256 hash when present on disk (null when missing). */
  configHash: ExternalMcpHash.nullable(),
  /** Set when reserved ("botling", "plugin_*"), colliding with a plugin MCP, or duplicate name is active. */
  conflict: z.string().max(200).optional(),
});
export type ExternalMcpServerView = z.infer<typeof ExternalMcpServerView>;

export const ExternalMcpView = z.strictObject({
  botId: BotId,
  max: z.number().int().positive(),
  servers: z.array(ExternalMcpServerView).max(200),
});
export type ExternalMcpView = z.infer<typeof ExternalMcpView>;
