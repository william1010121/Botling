import type { ReactNode } from "react";
import type { BotView } from "../../contract";
import type { Client } from "../client";
import { closeDialogProps } from "../discuss";
import { menuItems } from "../plugin-commands";
import { AgentMenu, BotMenu, CloseSubBotDialog, RemoveDialog, SubBotMenu, type AgentTargets } from "../Rail";
import { SettingsSheet } from "../Settings";
import type { WorkspaceView } from "../store";
import type { useRailDialogs, useSettingsSheet } from "./use-page-dialogs";
import type { useSubagentActions } from "./use-bot-actions";

export interface AppDialogsProps {
  client: Client;
  view: WorkspaceView;
  bot: BotView | null;
  dialogs: ReturnType<typeof useRailDialogs>;
  settings: ReturnType<typeof useSettingsSheet>;
  subagent: Pick<ReturnType<typeof useSubagentActions>, "moveSubagent" | "messageSubagent" | "stopSubagent">;
  pinned: string[];
  togglePin: (botId: string) => void;
  runCommand: (id: string, args?: string[]) => void;
  closeSubBot: (target: BotView, deleteFiles?: boolean) => void;
  removeBot: (target: BotView) => void;
  fail: (failure: unknown) => void;
  setError: (message: string | null) => void;
  /** The approval sheet a card's command waits behind (ApprovalSheet.tsx). */
  approvalSheet: ReactNode;
  /** The Settings sheet's "Open" on a bot: that bot's settings panel. */
  onOpenBot: (botId: string) => void;
}

/** The menus, dialogs and sheets drawn over the page: a bot's, a worker's and a sub bot's "⋯" menus, the close and remove dialogs, the approval sheet and Settings. */
export function AppDialogs({ client, view, bot, dialogs, settings, subagent, pinned, togglePin, runCommand, closeSubBot, removeBot, fail, setError, approvalSheet, onOpenBot }: AppDialogsProps) {
  const { menu, setMenu, agentMenu, setAgentMenu, subBotMenu, setSubBotMenu, closingSubBot, setClosingSubBot, removing, setRemoving, setPicking } = dialogs;
  return (
    <>
      {menu && <BotMenu bot={menu.bot} at={{ x: menu.x, y: menu.y }} onClose={() => setMenu(null)}
        onRemove={() => { setRemoving(menu.bot); setMenu(null); }}
        pinned={pinned.includes(menu.bot.id)} onTogglePin={() => { togglePin(menu.bot.id); setMenu(null); }}
        lang={view.settings?.effectiveLanguage ?? null} onRestart={() => { const target = menu.bot; setMenu(null); setError(null); void client.request({ type: "bot.restart",
          botId: target.id }).catch(fail); }}
        commands={menuItems(view.plugins, "bot/context")} onCommand={(id) => { const target = menu.bot; setMenu(null); runCommand(id, [target.id]); }} />}
      {agentMenu && <AgentMenu row={agentMenu.row} at={{ x: agentMenu.x, y: agentMenu.y }} onClose={() => setAgentMenu(null)}
        load={() => client.request({ type: "agent.targets", botId: agentMenu.botId, subagentId: agentMenu.row.id }) as Promise<AgentTargets>}
        onMove={(to) => subagent.moveSubagent(agentMenu.botId, agentMenu.row, to)}
        onMessage={(text) => subagent.messageSubagent(agentMenu.botId, agentMenu.row, text)}
        onStop={() => subagent.stopSubagent(agentMenu.botId, agentMenu.row)}
        onSelectSeveral={() => { setPicking({ botId: agentMenu.botId, ids: [agentMenu.row.id] }); setAgentMenu(null); }} />}
      {subBotMenu && (() => { const target = view.bots.find((candidate) => candidate.id === subBotMenu.botId); return target ? <SubBotMenu name={target.name} at={{ x: subBotMenu.x,
        y: subBotMenu.y }} onClose={() => setSubBotMenu(null)}
        onCloseSubBot={() => { setClosingSubBot(target); setSubBotMenu(null); }} /> : null; })()}
      {closingSubBot && <CloseSubBotDialog {...closeDialogProps(closingSubBot, view.settings?.effectiveLanguage, () => setClosingSubBot(null), (deleteFiles) => closeSubBot(closingSubBot,
        deleteFiles))} />}
      {removing && <RemoveDialog bot={removing} onCancel={() => setRemoving(null)} onRemove={() => removeBot(removing)} />}
      {approvalSheet}
      {settings.settingsOpen && <SettingsSheet client={client} settings={view.settings} bot={bot} bots={view.bots} plugins={view.plugins} initialSection={settings.settingsSection}
        onClose={() => settings.setSettingsOpen(false)}
        onOpenBot={onOpenBot} />}
    </>
  );
}
