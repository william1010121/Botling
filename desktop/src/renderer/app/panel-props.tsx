import type { BotView, ResultView, SubagentRowView, WaitingItemView } from "../../contract";
import { status, statusText } from "../../contract/bot-status";
import type { Client } from "../client";
import { rightPanelSectionsFor } from "../main-tabs";
import { SlotFrame, type BuiltinRunner } from "../Plugins";
import { BotSettings, type SettingsSection } from "../Settings";
import type { WorkspaceView } from "../store";

/** What the bot's panel (the pinned right column and the bot card's popover, which hold the same contents) reads from the page. */
export interface BotPanelInput {
  client: Client;
  view: WorkspaceView;
  bot: BotView;
  results: ResultView[];
  watching: string | null;
  botSettings: boolean;
  setBotSettings: (open: boolean) => void;
  fail: (failure: unknown) => void;
  runBuiltin: BuiltinRunner;
  selectBot: (botId: string) => void;
  openResult: (result: ResultView) => void;
  openSubagent: (botId: string, row: Pick<SubagentRowView, "id" | "subBot">) => void;
  settleSubagent: (botId: string, row: SubagentRowView, settled: boolean) => void;
  openAgentMenu: (botId: string, row: SubagentRowView, at: { x: number; y: number }) => void;
  openBotSettings: () => void;
  openSettings: (section?: SettingsSection) => void;
}

/** The props the right column (`TaskDetails`) and the bot card (`BotCardButton`) share. */
export function botPanelProps(p: BotPanelInput) {
  const { client, view, bot, fail } = p;
  return {
    bot, bots: view.bots, waiting: view.waiting, look: view.settings?.botLook ?? "original" as const,
    status: { key: status(bot), text: statusText(bot) },
    results: p.results, watching: p.watching,
    onSelect: p.selectBot,
    onIgnore: (item: WaitingItemView) => void client.request(item.messageId ? { type: "chat.ignoreQuestion", botId: item.botId, messageId: item.messageId } : { type: "waiting.ignore",
      botId: item.botId, text: item.text }).catch(fail),
    onOpenResult: p.openResult,
    onOpenSubagent: (row: Pick<SubagentRowView, "id" | "subBot">) => p.openSubagent(bot.id, row),
    onUnsettle: (row: SubagentRowView) => p.settleSubagent(bot.id, row, false),
    onAgentMenu: (row: SubagentRowView, at: { x: number; y: number }) => p.openAgentMenu(bot.id, row, at),
    onSettings: p.openBotSettings,
    showingSettings: p.botSettings,
    settingsPage: p.botSettings ? <BotSettings client={client} bot={bot} settings={view.settings} onOpenAppSettings={() => p.openSettings("models")}
      onOpenSkills={() => p.openSettings("skills")} /> : undefined,
    onCloseSettings: () => p.setBotSettings(false),
    pluginSections: rightPanelSectionsFor(view.plugins, bot).map((block) => <SlotFrame key={`${bot.id}/${block.plugin}/${block.id}`} client={client} plugin={block.plugin} view={block.id}
      title={block.title} fontSize={13} botId={bot.id} onBuiltin={p.runBuiltin} />),
  };
}
