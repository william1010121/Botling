// Per-bot External MCP service (parallel to skills-service.ts): no Core dependency, pure DI over settings.json.
// Enforces fail-closed settings reads for writes, live re-discovery & TOCTOU hash verification on enable (CS-02),
// and triggers bot.reloadPlugins() when a bot's opt-in set changes.
import { readFileSync } from "node:fs";
import { ContractError, type ExternalMcpSource, type ExternalMcpView } from "../contract";
import {
  buildExternalMcpView,
  discoverExternalMcp,
  isReservedMcpName,
  setBotExternalMcp,
} from "./agent/external-mcp";
import { writeSettings, type RawSettings } from "./settings";

export interface ExternalMcpBotRow { id: string; folder: string }

export interface ExternalMcpServiceOptions {
  settingsFile: string;
  bots: () => readonly ExternalMcpBotRow[];
  pluginMcp?: () => Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  home?: string;
  changed?: (botId: string) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export class ExternalMcpService {
  constructor(private readonly options: ExternalMcpServiceOptions) {}

  /** Strict settings read for writes (fail closed on unreadable/corrupt file: L-009, L-015). */
  private raw(): RawSettings {
    let text: string;
    try { text = readFileSync(this.options.settingsFile, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new ContractError("conflict", "settings.json cannot be read, so external MCP settings cannot be changed now.");
    }
    let value: unknown;
    try { value = JSON.parse(text); } catch { value = null; }
    if (!isRecord(value)) throw new ContractError("conflict", "settings.json cannot be read, so external MCP settings cannot be changed now.");
    return value;
  }

  private lookupOptions() {
    return {
      pluginMcp: this.options.pluginMcp?.() ?? {},
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.home ? { home: this.options.home } : {}),
    };
  }

  private botOrThrow(botId: string): ExternalMcpBotRow {
    const bot = this.options.bots().find((one) => one.id === botId);
    if (!bot) throw new ContractError("not_found", "No such bot.");
    return bot;
  }

  view(botId: string): ExternalMcpView {
    const bot = this.botOrThrow(botId);
    let raw: RawSettings;
    try { raw = this.raw(); } catch { raw = {}; }
    return buildExternalMcpView(raw, bot, this.lookupOptions());
  }

  setBot(
    botId: string,
    name: string,
    source: ExternalMcpSource,
    on: boolean,
    expectedHash?: string,
  ): ExternalMcpView {
    const bot = this.botOrThrow(botId);
    const raw = this.raw();
    const lookup = this.lookupOptions();

    let next: RawSettings;
    if (on) {
      if (isReservedMcpName(name)) {
        throw new ContractError("conflict", `“${name}” is a reserved MCP server name.`);
      }
      if (Object.hasOwn(lookup.pluginMcp, name)) {
        throw new ContractError("conflict", `“${name}” conflicts with an enabled plugin MCP server.`);
      }
      // CS-02: re-discover live on disk right at approval time and verify hash matches what the user reviewed.
      const discovered = discoverExternalMcp({
        cwd: bot.folder,
        ...(this.options.env ? { env: this.options.env } : {}),
        ...(this.options.home ? { home: this.options.home } : {}),
      });
      const live = discovered.find((entry) => entry.name === name && entry.source === source);
      if (!live) throw new ContractError("not_found", `No external MCP server named “${name}” was found.`);
      if (expectedHash !== undefined && expectedHash !== live.configHash) {
        throw new ContractError("conflict", "Server configuration changed on disk. Refresh and review before enabling.");
      }
      next = setBotExternalMcp(raw, bot.id, { name, source, configHash: live.configHash }, true);
    } else {
      next = setBotExternalMcp(raw, bot.id, { name, source }, false);
    }

    if (next !== raw) {
      writeSettings(this.options.settingsFile, next);
      this.options.changed?.(bot.id);
    }
    return this.view(bot.id);
  }
}
