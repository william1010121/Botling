// Botling 3 per-bot external MCP opt-in: read-only discovery from ~/.claude.json and <cwd>/.mcp.json,
// canonical SHA-256 hashing for fail-closed trust, strict secret redaction for UI/RPC, collision guards,
// settings.json `botExternalMcp` persistence, launch injection filter, and pluginStamp generation.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  ContractError,
  type ExternalMcpServerView,
  type ExternalMcpSource,
  type ExternalMcpTransport,
  type ExternalMcpView,
} from "../../contract";
import type { RawSettings } from "../settings";

/** settings.json key holding per-bot opted-in external MCP records keyed by bot id. */
export const EXTERNAL_MCP_SETTING = "botExternalMcp";
/** Maximum external MCP servers one bot may enable. */
export const EXTERNAL_MCP_MAX = 16;
/** Valid external MCP server name (safe identifier, no paths/spaces/control chars). */
export const EXTERNAL_MCP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Canonical SHA-256 hex digest. */
export const EXTERNAL_MCP_HASH = /^[0-9a-f]{64}$/;

const BOT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const SUMMARY_MAX = 160;
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"]);

const SECRET_FLAG_RE = /^--?.*(?:key|token|secret|pass|password|auth|bearer|credential|cookie|header)$/i;
const SECRET_EQ_RE = /^(--?[^=\s]*(?:key|token|secret|pass|password|auth|bearer|credential|cookie|header)[^=\s]*=).*/i;
const SECRET_VALUE_RE = /^(?:sk-|ghp_|gho_|github_pat_|xoxb-|xoxp-|AIza|Bearer\s|Basic\s)/i;
const AUTH_SCHEME_RE = /\b(?:Bearer|Basic)\s+\S+/i;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

export interface ExternalMcpBot { id?: string | null; folder?: string | null }
export interface SavedExternalMcp { name: string; source: ExternalMcpSource; configHash: string }
export interface DiscoveredExternalMcp {
  name: string;
  source: ExternalMcpSource;
  config: Record<string, unknown>;
  configHash: string;
  transport: ExternalMcpTransport;
  summary: string;
  envKeys: string[];
  headerKeys: string[];
}
export interface ActiveExternalMcp {
  name: string;
  source: ExternalMcpSource;
  configHash: string;
  config: Record<string, unknown>;
}
export interface ExternalMcpLookupOptions {
  pluginMcp?: Record<string, unknown> | null;
  env?: NodeJS.ProcessEnv;
  home?: string;
  claudeJsonFile?: string;
  projectMcpFile?: string;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Single-line control-character-free text (L-004). */
const clean = (text: string): string =>
  text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();

export function isSafeExternalMcpName(name: string): boolean {
  return typeof name === "string" && EXTERNAL_MCP_NAME.test(name) && !PROTO_KEYS.has(name);
}

/** Reserved server names that external MCPs may never claim or shadow. */
export function isReservedMcpName(name: string): boolean {
  return name === "botling" || name.startsWith("plugin_");
}

/** Where Claude Code keeps its user-level `.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` or `~/.claude.json`). */
export function claudeUserConfigFile(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const given = env.CLAUDE_CONFIG_DIR?.trim();
  if (given) {
    const dir = given.startsWith("~/") ? join(home, given.slice(2)) : resolve(given);
    return join(dir, ".claude.json");
  }
  return join(home, ".claude.json");
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? "null" : canonicalStringify(item))).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((key) => obj[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(obj[key])}`).join(",")}}`;
}

/** Deterministic SHA-256 over canonical sorted-key JSON of a server's raw config. */
export function canonicalExternalMcpHash(config: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalStringify(config)).digest("hex");
}

function redactUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    return clean(`${parsed.protocol}//${parsed.host}${parsed.pathname}`).slice(0, SUMMARY_MAX);
  } catch {
    return "(invalid URL)";
  }
}

function redactArgs(args: unknown): string[] {
  if (!Array.isArray(args)) return [];
  const out: string[] = [];
  let redactNext = false;
  for (const item of args) {
    if (typeof item !== "string") continue;
    const text = clean(item);
    if (!text) continue;
    if (redactNext) {
      out.push("<redacted>");
      redactNext = false;
      continue;
    }
    const eq = SECRET_EQ_RE.exec(text);
    if (eq) {
      out.push(`${eq[1]}<redacted>`);
      continue;
    }
    if (text === "-H" || SECRET_FLAG_RE.test(text)) {
      out.push(text);
      redactNext = true;
      continue;
    }
    if (SECRET_VALUE_RE.test(text) || AUTH_SCHEME_RE.test(text)) {
      out.push("<redacted>");
      continue;
    }
    if (URL_SCHEME_RE.test(text)) {
      out.push(redactUrl(text));
      continue;
    }
    out.push(text);
  }
  return out;
}

function safeKeyList(obj: unknown): string[] {
  if (!isPlainObject(obj)) return [];
  return Object.keys(obj)
    .map((key) => clean(key))
    .filter((key) => key.length > 0 && key.length <= 100)
    .sort()
    .slice(0, 100);
}

/** Produces UI-safe metadata only: transport, redacted summary, sorted envKeys and headerKeys (never values). */
export function redactExternalMcpSummary(config: Record<string, unknown>): {
  transport: ExternalMcpTransport;
  summary: string;
  envKeys: string[];
  headerKeys: string[];
} {
  const type = typeof config.type === "string" ? config.type.trim().toLowerCase() : "";
  const hasUrl = typeof config.url === "string" && config.url.trim() !== "";
  const hasCommand = typeof config.command === "string" && config.command.trim() !== "";
  let transport: ExternalMcpTransport = "other";
  if (type === "sse") transport = "sse";
  else if (type === "http" || type === "streamable-http" || (!hasCommand && hasUrl)) transport = "http";
  else if (type === "stdio" || hasCommand) transport = "stdio";

  let summary = "";
  if (hasUrl && !hasCommand) {
    summary = redactUrl(config.url as string);
  } else if (hasCommand) {
    const parts = [clean(config.command as string), ...redactArgs(config.args)];
    summary = parts.filter(Boolean).join(" ").slice(0, SUMMARY_MAX);
  } else if (hasUrl) {
    summary = redactUrl(config.url as string);
  }

  return {
    transport,
    summary,
    envKeys: safeKeyList(config.env),
    headerKeys: safeKeyList(config.headers),
  };
}

/** Fail-closed JSON object reader (max 2 MiB, never throws, never leaks file content: L-009, L-015). */
function readJsonObject(file: string | null | undefined): Record<string, unknown> | null {
  if (!file) return null;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readSourceServers(file: string | null | undefined, source: ExternalMcpSource): DiscoveredExternalMcp[] {
  const parsed = readJsonObject(file);
  if (!parsed || !Object.hasOwn(parsed, "mcpServers")) return [];
  const servers = parsed.mcpServers;
  if (!isPlainObject(servers)) return [];
  const out: DiscoveredExternalMcp[] = [];
  for (const [name, def] of Object.entries(servers)) {
    if (!isSafeExternalMcpName(name) || !isPlainObject(def)) continue;
    const hasCommand = typeof def.command === "string" && def.command.trim() !== "";
    const hasUrl = typeof def.url === "string" && def.url.trim() !== "";
    if (!hasCommand && !hasUrl) continue;
    const configHash = canonicalExternalMcpHash(def);
    const meta = redactExternalMcpSummary(def);
    out.push({ name, source, config: def, configHash, ...meta });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Read-only discovery of external MCP servers from ~/.claude.json (`claude-user`) and `<cwd>/.mcp.json` (`project`). */
export function discoverExternalMcp(options: {
  cwd?: string | null;
  env?: NodeJS.ProcessEnv;
  home?: string;
  claudeJsonFile?: string;
  projectMcpFile?: string;
} = {}): DiscoveredExternalMcp[] {
  const userFile = options.claudeJsonFile ?? claudeUserConfigFile(options.env, options.home);
  const projectFile = options.projectMcpFile ?? (options.cwd ? join(options.cwd, ".mcp.json") : null);
  return [
    ...readSourceServers(userFile, "claude-user"),
    ...readSourceServers(projectFile, "project"),
  ];
}

const isValidBotId = (botId: string | null | undefined): botId is string =>
  typeof botId === "string" && BOT_ID.test(botId) && !PROTO_KEYS.has(botId);

const isSource = (value: unknown): value is ExternalMcpSource => value === "claude-user" || value === "project";

/** Reads a bot's saved opt-in external MCP records from settings.json `botExternalMcp` (CS-01 safe). */
export function readBotExternalMcp(
  raw: Record<string, unknown> | undefined,
  botId: string | null | undefined,
  max = EXTERNAL_MCP_MAX,
): SavedExternalMcp[] {
  if (!isValidBotId(botId) || !raw || !Object.hasOwn(raw, EXTERNAL_MCP_SETTING)) return [];
  const table = raw[EXTERNAL_MCP_SETTING];
  if (!isPlainObject(table) || !Object.hasOwn(table, botId)) return [];
  const list = table[botId];
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: SavedExternalMcp[] = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const name = item.name;
    const source = item.source;
    const configHash = item.configHash;
    if (typeof name !== "string" || !isSafeExternalMcpName(name) || isReservedMcpName(name)) continue;
    if (!isSource(source)) continue;
    if (typeof configHash !== "string" || !EXTERNAL_MCP_HASH.test(configHash)) continue;
    const key = `${source}:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, source, configHash });
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Pure update of settings.json `botExternalMcp` for one bot. Returns `raw` unchanged on a no-op.
 * Refuses invalid ids/names, prototype keys, reserved names, duplicate active names across sources, and cap overflow.
 */
export function setBotExternalMcp(
  raw: RawSettings,
  botId: string,
  entry: { name: string; source: ExternalMcpSource; configHash?: string },
  on: boolean,
  max = EXTERNAL_MCP_MAX,
): RawSettings {
  if (!isValidBotId(botId)) throw new ContractError("bad_request", "Not a bot id.");
  if (!isSafeExternalMcpName(entry.name)) throw new ContractError("bad_request", "Invalid external MCP server name.");
  if (!isSource(entry.source)) throw new ContractError("bad_request", "Invalid external MCP source.");

  const table = Object.hasOwn(raw, EXTERNAL_MCP_SETTING) && isPlainObject(raw[EXTERNAL_MCP_SETTING])
    ? raw[EXTERNAL_MCP_SETTING] as Record<string, unknown>
    : {};
  const current = readBotExternalMcp(raw, botId, max);
  let nextList: SavedExternalMcp[];

  if (on) {
    if (isReservedMcpName(entry.name)) {
      throw new ContractError("conflict", `“${entry.name}” is a reserved MCP server name.`);
    }
    if (!entry.configHash || !EXTERNAL_MCP_HASH.test(entry.configHash)) {
      throw new ContractError("bad_request", "Missing or invalid server configuration hash.");
    }
    const sameNameOtherSource = current.find((item) => item.name === entry.name && item.source !== entry.source);
    if (sameNameOtherSource) {
      throw new ContractError("conflict", `Disable the other “${entry.name}” entry (${sameNameOtherSource.source}) before enabling this one.`);
    }
    const existingIndex = current.findIndex((item) => item.name === entry.name && item.source === entry.source);
    if (existingIndex >= 0) {
      if (current[existingIndex]!.configHash === entry.configHash) return raw;
      nextList = current.map((item, idx) => (idx === existingIndex ? { name: entry.name, source: entry.source, configHash: entry.configHash! } : item));
    } else {
      if (current.length >= max) throw new ContractError("conflict", `A bot can enable at most ${max} external MCP servers.`);
      nextList = [...current, { name: entry.name, source: entry.source, configHash: entry.configHash }];
    }
  } else {
    nextList = current.filter((item) => !(item.name === entry.name && item.source === entry.source));
    if (nextList.length === current.length) return raw;
  }

  const entries = Object.entries(table).filter(([key]) => key !== botId);
  if (nextList.length > 0) entries.push([botId, nextList]);
  const { [EXTERNAL_MCP_SETTING]: _old, ...rest } = raw;
  return entries.length > 0 ? { ...rest, [EXTERNAL_MCP_SETTING]: Object.fromEntries(entries) } : rest;
}

/** Defense-in-depth filter right before `--mcp-config` serialization in `headArguments`. */
export function safeExternalMcpForLaunch(
  externalMcp: Record<string, unknown> | null | undefined,
  pluginMcp?: Record<string, unknown> | null,
  appServer?: string | null,
): Record<string, unknown> {
  if (!isPlainObject(externalMcp)) return {};
  const out: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(externalMcp)) {
    if (!isSafeExternalMcpName(name) || isReservedMcpName(name)) continue;
    if (appServer && name === appServer) continue;
    if (pluginMcp && isPlainObject(pluginMcp) && Object.hasOwn(pluginMcp, name)) continue;
    if (!isPlainObject(def)) continue;
    out[name] = def;
  }
  return out;
}

/**
 * Resolves the bot's currently active, hash-verified, non-conflicting external MCP servers for launch.
 * Fail-closed: missing, hash-changed, reserved, plugin-colliding, or duplicate-name entries are omitted.
 */
export function resolveActiveExternalMcp(
  raw: Record<string, unknown> | undefined,
  bot: ExternalMcpBot,
  options: ExternalMcpLookupOptions = {},
): { active: ActiveExternalMcp[]; servers: Record<string, unknown> } {
  const saved = readBotExternalMcp(raw, bot.id);
  if (!saved.length) return { active: [], servers: {} };
  const discovered = discoverExternalMcp({
    cwd: bot.folder,
    ...(options.env ? { env: options.env } : {}),
    ...(options.home ? { home: options.home } : {}),
    ...(options.claudeJsonFile ? { claudeJsonFile: options.claudeJsonFile } : {}),
    ...(options.projectMcpFile ? { projectMcpFile: options.projectMcpFile } : {}),
  });
  const byKey = new Map<string, DiscoveredExternalMcp>();
  for (const item of discovered) byKey.set(`${item.source}:${item.name}`, item);

  const pluginMcp = options.pluginMcp ?? null;
  const matched: ActiveExternalMcp[] = [];
  const nameCounts = new Map<string, number>();
  for (const entry of saved) {
    if (isReservedMcpName(entry.name)) continue;
    if (pluginMcp && Object.hasOwn(pluginMcp, entry.name)) continue;
    const live = byKey.get(`${entry.source}:${entry.name}`);
    if (!live || live.configHash !== entry.configHash) continue;
    matched.push({ name: entry.name, source: entry.source, configHash: live.configHash, config: live.config });
    nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  }
  // Fail closed on duplicate active names from hand-edited settings.
  const active = matched
    .filter((item) => nameCounts.get(item.name) === 1)
    .sort((a, b) => `${a.source}:${a.name}`.localeCompare(`${b.source}:${b.name}`));
  const servers = Object.fromEntries(active.map((item) => [item.name, item.config]));
  return { active, servers };
}

/** Stamp entries included in a bot's `pluginStamp` so toggling or re-trusting restarts its Claude head on next turn. */
export function externalMcpStamp(
  raw: Record<string, unknown> | undefined,
  bot: ExternalMcpBot,
  options: ExternalMcpLookupOptions = {},
): string[] {
  return resolveActiveExternalMcp(raw, bot, options).active.map(
    (entry) => `external-mcp:${entry.source}:${entry.name}=${entry.configHash}`,
  );
}

/** Builds the renderer-safe `ExternalMcpView` for one bot (zero secrets leave core). */
export function buildExternalMcpView(
  raw: Record<string, unknown> | undefined,
  bot: { id: string; folder?: string | null },
  options: ExternalMcpLookupOptions = {},
): ExternalMcpView {
  const saved = readBotExternalMcp(raw, bot.id);
  const savedByKey = new Map<string, SavedExternalMcp>();
  for (const entry of saved) savedByKey.set(`${entry.source}:${entry.name}`, entry);

  const discovered = discoverExternalMcp({
    cwd: bot.folder,
    ...(options.env ? { env: options.env } : {}),
    ...(options.home ? { home: options.home } : {}),
    ...(options.claudeJsonFile ? { claudeJsonFile: options.claudeJsonFile } : {}),
    ...(options.projectMcpFile ? { projectMcpFile: options.projectMcpFile } : {}),
  });
  const pluginMcp = options.pluginMcp ?? null;
  const seenKeys = new Set<string>();
  const servers: ExternalMcpServerView[] = [];

  for (const live of discovered) {
    const key = `${live.source}:${live.name}`;
    seenKeys.add(key);
    const opted = savedByKey.get(key);
    let conflict: string | undefined;
    if (isReservedMcpName(live.name)) {
      conflict = "Reserved name (conflicts with Botling built-in or plugin MCP servers).";
    } else if (pluginMcp && Object.hasOwn(pluginMcp, live.name)) {
      conflict = "Conflicts with an enabled plugin MCP server.";
    } else if (!opted && saved.some((other) => other.name === live.name && other.source !== live.source)) {
      conflict = "Another source with the same name is already enabled on this bot.";
    }
    const enabled = Boolean(opted);
    const trustState = !opted || conflict
      ? "disabled"
      : opted.configHash === live.configHash
        ? "active"
        : "changed";
    servers.push({
      name: live.name,
      source: live.source,
      transport: live.transport,
      summary: live.summary,
      envKeys: live.envKeys,
      headerKeys: live.headerKeys,
      enabled,
      trustState,
      configHash: live.configHash,
      ...(conflict ? { conflict } : {}),
    });
  }

  for (const entry of saved) {
    const key = `${entry.source}:${entry.name}`;
    if (seenKeys.has(key)) continue;
    servers.push({
      name: entry.name,
      source: entry.source,
      transport: "other",
      summary: "",
      envKeys: [],
      headerKeys: [],
      enabled: true,
      trustState: "missing",
      configHash: null,
    });
  }

  return { botId: bot.id, max: EXTERNAL_MCP_MAX, servers };
}
