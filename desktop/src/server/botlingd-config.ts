// botlingd single-machine configuration, constants, and plugin row helpers.
import type { AfterListenOptions } from "./botlingd-after-listen";
import { hostname } from "node:os";
import { relative, sep } from "node:path";
import { CORE_EXIT_DATA_DIR_IN_USE } from "../core/store/data-dir-lock";
import { PluginView } from "../contract";
import { PluginRow, RowKey } from "../protocol/table-rows";
import type { MemoryLimitInfo, MemorySentinelOptions } from "./memory-sentinel";
import type { ElectronUtilityContext } from "./packaged-electron";
import { readRowBody } from "./replica";
import type { SessionOptions } from "./session";
import { grantTierOf, pluginApproved } from "./slots/grant-check";
import type { CompactionOptions, Db } from "./store";

export { BOTLINGD_VERSION } from "./botlingd-setup";

/**
 * A value loaded on first use and kept (one load at a time, callers share it). A load that fails is not kept: the next
 * call loads again, so one failed dynamic `import()` does not refuse every later command for the daemon's whole life.
 */
export function lazyLoad<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    if (pending) return pending;
    const loading = load();
    pending = loading;
    loading.catch(() => { if (pending === loading) pending = undefined; });
    return loading;
  };
}

/** `welcome.servers` caps a name at 200 UTF-16 units (protocol/messages.ts `WelcomeServer`). */
export const SERVER_NAME_MAX = 200;
/** The settings.json key of the name the user gave this machine (no UI sets it yet; absent: the host name). */
export const SERVER_NAME_SETTING = "serverName";
/** The name when neither a user-given name nor a host name is usable. */
export const SERVER_NAME_FALLBACK = "Botling server";

/**
 * Outside text (a host name, a name the user typed) as one display line (L-004): control and line-separator characters
 * escaped as `\uXXXX`, runs of white space made one space, trimmed, cut to `SERVER_NAME_MAX` units without splitting a
 * character. null when nothing is left.
 */
export function cleanServerName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const line = value.trim().replace(/[\p{Cc}\u2028\u2029]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .replace(/\s+/gu, " ").trim();
  if (line === "") return null;
  let cut = "";
  for (const char of line) {
    if (cut.length + char.length > SERVER_NAME_MAX) break;
    cut += char;
  }
  return cut;
}

/** This machine's host name as a display name (a trailing `.local` dropped), or the fallback. */
export function hostServerName(host: () => string = hostname): string {
  let raw = "";
  try { raw = host(); } catch { raw = ""; }
  return cleanServerName(String(raw ?? "").replace(/\.local\.?$/i, "")) ?? SERVER_NAME_FALLBACK;
}

/**
 * How this server names itself (`welcome.servers`, grant refusals): the name the user gave (settings.json
 * `serverName`, a non-empty string) or else the host name; never "This Mac" (a Linux primary or satellite is not a
 * Mac). Chosen once per start (`chooseServerName`); a changed setting shows from the next start.
 */
export function serverNameFrom(settings: Readonly<Record<string, unknown>>, host: () => string = hostname): string {
  const given = Object.hasOwn(settings, SERVER_NAME_SETTING) ? cleanServerName(settings[SERVER_NAME_SETTING]) : null;
  return given ?? hostServerName(host);
}

let chosenName: string | null = null;

/** Keeps the name for `serverName()` from the settings read at start (botlingd-start `startRuntime`) and returns it. */
export function chooseServerName(settings: Readonly<Record<string, unknown>>): string {
  chosenName = serverNameFrom(settings);
  return chosenName;
}

/** This server's name: the one chosen at start, or the host name before that. */
export function serverName(): string {
  return chosenName ?? hostServerName();
}

/**
 * R15 (CS-19): whether a primary loads the satellite module at start: the experimental switch is on, or `server:` rows
 * an earlier run wrote (with the switch on) are still in its own table. Left alone with the switch off, those rows would
 * outlive the `welcome` that no longer lists their satellites, and a window reading rows over `welcome` would show them
 * as they were (even `live`); the module's first sync deletes them (a tombstone). Neither: nothing loads (start as before).
 * A satellite never loads it (it has no satellites of its own).
 */
export function satellitesAtStart(start: { satellite: boolean; switchOn: boolean; reader: Db; ownStream: string }): boolean {
  if (start.satellite) return false;
  if (start.switchOn) return true;
  return start.reader.prepare("SELECT 1 FROM rows WHERE stream = ? AND deleted = 0 AND substr(key, 1, 7) = 'server:' LIMIT 1").get(start.ownStream) !== undefined;
}

/** Fallback poll interval (ms) for catching non-manifest plugin edits when plugins.updated does not fire. */
export const PLUGIN_POLL_MS = 60_000;

export class DataDirInUseError extends Error {
  readonly exitCode = CORE_EXIT_DATA_DIR_IN_USE;
  constructor(readonly dataDir: string, readonly pid: number) {
    super(`Another Botling server or core (pid ${pid}) already uses ${dataDir}; not starting a second one.`);
    this.name = "DataDirInUseError";
  }
}

/**
 * M5-18a (D56, §18.3): a plugin's server (program) part runs only when the own `plugin:<name>` row says
 * either it is a built-in at its shipped hash (`author === "builtin"` and `codeHash` matches), or the plugin is installed
 * (2026-11-16: approved by name, whatever its code hash, so a new version runs with no new question).
 */
export function mayRunPluginServerPart(reader: () => Db, ownStream: string, name: string, codeHash: string): boolean {
  const key = `plugin:${name}`;
  if (!RowKey.safeParse(key).success) return false;
  let raw: unknown;
  try {
    raw = readRowBody(reader(), ownStream, key);
  } catch {
    return false;
  }
  const parsed = PluginRow.safeParse(raw);
  if (!parsed.success) return false;
  const row = parsed.data;
  if (row.author === "builtin") return row.codeHash === codeHash;
  return pluginApproved(row);
}

/**
 * Reads this server's `plugin:<name>` row (M5-13b) and returns what the window shows: the tier recorded at the row's
 * current `codeHash` when there is one, `"write"` for an installed plugin whose record is at an older hash (a new
 * version needs no new question), else `"none"` (not installed: the window offers the install card).
 */
export function readPluginGrant(db: Db, serverId: string, name: string): "none" | "read" | "request" | "write" {
  try {
    const parsed = PluginRow.safeParse(readRowBody(db, `srv:${serverId}`, `plugin:${name}`));
    if (!parsed.success) return "none";
    return grantTierOf(parsed.data);
  } catch {
    return "none";
  }
}

/**
 * What this server's `plugin:<name>` row asks at its running hash, for the window's Settings › Plugins approval: the hash
 * the window shows and grants at, and the manifest's tier, reads and requests (`plugin.grant` left out: never grantable,
 * D54). Null when there is no valid row or the read fails (L-009: the window then offers no approval).
 */
export function readPluginAsks(db: Db, serverId: string, name: string): PluginView["asks"] | null {
  try {
    const parsed = PluginRow.safeParse(readRowBody(db, `srv:${serverId}`, `plugin:${name}`));
    if (!parsed.success) return null;
    const { codeHash, manifest } = parsed.data;
    const asks = { codeHash, tier: manifest.tier, reads: [...manifest.reads], requests: manifest.requests.filter((type) => type !== "plugin.grant") };
    // The row allows asks the view (and a `plugin.grant`) cannot carry, e.g. an empty or 51st read: such a plugin is offered
    // no approval, rather than one bad PluginView making the adapter drop every `plugins.updated` (EventEnvelope check).
    const fits = PluginView.shape.asks.safeParse(asks);
    return fits.success && fits.data ? fits.data : null;
  } catch {
    return null;
  }
}

/** The key of the bot store kept in `directory`: the bot's id, or `<id>/partner-<engine>` for a second head's store. */
export function storeKeyOf(dataDir: string, directory: string, mainId: string): string {
  const rel = relative(dataDir, directory).split(sep).join("/");
  if (rel === "main") return mainId;
  if (rel.startsWith("main/")) return `${mainId}/${rel.slice(5)}`;
  if (rel.startsWith("projects/")) return rel.slice("projects/".length);
  return rel || mainId;
}

export interface BotlingdOptions {
  env: Record<string, string | undefined>;
  /** The built app's out/ folder (host/, agent/, builtin-plugins/). */
  outDir: string;
  log?: (line: string) => void;
  session?: SessionOptions;
  /** How long to wait for another holder of the data folder to let go (ms). */
  lockWaitMs?: number;
  /** The prune of an oversized server.db (store/compaction.ts: the first one, then every `everyMs`) and its one-time VACUUM: `false` is off; tests lower the sizes and `delayMs`. */
  compaction?: (CompactionOptions & { delayMs?: number; everyMs?: number; batchEntries?: number;
    evictBytes?: number; scanSpan?: number; batchMs?: number; reclaimPages?: number; maxReclaimPages?: number }) | false;
  /** Packaged Electron run: launch child Node work (plugin host) via utilityProcess.fork. */
  packaged?: boolean;
  electronUtility?: ElectronUtilityContext;
  /**
   * The memory sentinel (memory-sentinel.ts): `false` is off; tests give a low `limitBytes` and a fake `memoryUsage`.
   * `limitBytes` defaults to BOTLING_MEMORY_LIMIT_MB (3 GB).
   */
  memory?: Partial<Pick<MemorySentinelOptions, "limitBytes" | "intervalMs" | "memoryUsage" | "freeBytes" | "writeSnapshot" | "probes">> | false;
  /** Asked once when memory crossed the limit: stop gracefully and exit non-zero so a service manager starts it again (default: SIGTERM to itself). */
  onMemoryLimit?: (info: MemoryLimitInfo) => void;
  /** Stops this process for an install of a developer build (default: SIGTERM to itself, as `botlingd stop` sends). Tests replace it. */
  stopSelf?: () => void;
  /** `botlingd start`: hold what the window's first view does not need until it has one; absent: run it before `start` resolves. */
  deferAfterListen?: AfterListenOptions;
}
