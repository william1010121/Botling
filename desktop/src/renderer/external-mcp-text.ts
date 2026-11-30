// Localized strings for BotPanelSettings → External MCP (English and Traditional Chinese).
import type { ExternalMcpSource } from "../contract";
import { tIn, type Lang } from "../../../Web/src/i18n";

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

// The words are in the one dictionary (Web/src/locales, area `shell`, keys `shell.externalMcp.<name>`); this file only gives them their shape.
const words = (l: Lang): ExternalMcpWords => ({
  title: tIn(l, "shell.externalMcp.title"),
  note: tIn(l, "shell.externalMcp.note"),
  count: (active: number, max: number) => tIn(l, "shell.externalMcp.count", { active, max }),
  refresh: tIn(l, "shell.externalMcp.refresh"),
  none: tIn(l, "shell.externalMcp.none"),
  full: tIn(l, "shell.externalMcp.full"),
  sourceLabel: {
    "claude-user": tIn(l, "shell.externalMcp.sourceLabel.claude-user"),
    project: tIn(l, "shell.externalMcp.sourceLabel.project"),
  },
  changedTag: tIn(l, "shell.externalMcp.changedTag"),
  changedHint: tIn(l, "shell.externalMcp.changedHint"),
  retrust: tIn(l, "shell.externalMcp.retrust"),
  missingTag: tIn(l, "shell.externalMcp.missingTag"),
  missingHint: tIn(l, "shell.externalMcp.missingHint"),
  envPrefix: tIn(l, "shell.externalMcp.envPrefix"),
  headersPrefix: tIn(l, "shell.externalMcp.headersPrefix"),
  toggle: (name: string, source: ExternalMcpSource) => tIn(l, "shell.externalMcp.toggle", { name, source }),
});
const byLang: Partial<Record<Lang, ReturnType<typeof words>>> = {};
export const externalMcpWords = (lang: string | null): ExternalMcpWords => { const l: Lang = lang === "zh-Hant" ? "zh-Hant" : "en"; return (byLang[l] ??= words(l)); };
