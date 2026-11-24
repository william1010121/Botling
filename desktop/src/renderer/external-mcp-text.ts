// Localized strings for BotPanelSettings → External MCP (English and Traditional Chinese).
import type { ExternalMcpSource } from "../contract";

export interface ExternalMcpWords {
  title: string;
  note: string;
  count: (active: number, max: number) => string;
  refresh: string;
  none: string;
  full: string;
  sourceLabel: Record<ExternalMcpSource, string>;
  changedTag: string;
  changedHint: string;
  retrust: string;
  missingTag: string;
  missingHint: string;
  envPrefix: string;
  headersPrefix: string;
  toggle: (name: string, source: ExternalMcpSource) => string;
}

const en: ExternalMcpWords = {
  title: "External MCP",
  note: "Opt-in servers from ~/.claude.json and this project’s .mcp.json (Claude heads & local Claude workers in Botling 3; unified 3-engine proxy in Botling 4). Changes apply on the bot’s next message.",
  count: (active, max) => `${active} / ${max}`,
  refresh: "Refresh external MCP servers",
  none: "No external MCP servers found in ~/.claude.json or .mcp.json.",
  full: "This bot has reached its external MCP limit.",
  sourceLabel: { "claude-user": "~/.claude.json", project: ".mcp.json" },
  changedTag: "Changed",
  changedHint: "Configuration changed on disk — paused until you re-trust it.",
  retrust: "Re-trust",
  missingTag: "Missing",
  missingHint: "Not currently found on disk — toggle off to remove.",
  envPrefix: "env",
  headersPrefix: "headers",
  toggle: (name, source) => `Enable external MCP ${name} (${source}) for this bot`,
};

const zh: ExternalMcpWords = {
  title: "外部 MCP",
  note: "僅對此機器人啟用 ~/.claude.json 或專案 .mcp.json 的外部 MCP（Botling 3 適用於 Claude；Botling 4 將升級三引擎共用代理）。變更會於下一則訊息自動套用。",
  count: (active, max) => `${active} / ${max}`,
  refresh: "重新整理外部 MCP 清單",
  none: "在 ~/.claude.json 或 .mcp.json 找不到外部 MCP 伺服器。",
  full: "此機器人的外部 MCP 數量已達上限。",
  sourceLabel: { "claude-user": "~/.claude.json", project: ".mcp.json" },
  changedTag: "設定已變更",
  changedHint: "磁碟上的設定已變動，已暫停載入；請確認後重新信任。",
  retrust: "重新信任",
  missingTag: "找不到",
  missingHint: "目前在磁碟上找不到此設定，可關閉開關移除。",
  envPrefix: "env",
  headersPrefix: "headers",
  toggle: (name, source) => `對此機器人啟用外部 MCP ${name}（${source}）`,
};

export const externalMcpWords = (lang: string | null): ExternalMcpWords => (lang === "zh-Hant" ? zh : en);
