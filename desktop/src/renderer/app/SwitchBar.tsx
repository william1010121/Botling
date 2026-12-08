import type { Client } from "../client";
import { TabBotMenu } from "./TabBotMenu";
import { EngineMark, engineNames } from "../pilot/composer";
import type { ComponentProps } from "react";
import type { BotView, SubagentRowView } from "../../contract";
import type { WebChrome } from "../app-shared";
import { Icon, isIconName } from "../icons";
import { alwaysShown, STORAGE_TAB, tabChild, tabKey, type MainTab } from "../main-tabs";
import { MoreTabs } from "../TabMore";
import { say, shortcutLabel } from "../shortcut-labels";
import { PINNED_KEYS } from "../app-shared";
import { SubBotNav } from "../SubBotNav";
import { movePinned, togglePinned } from "../sub-bot-nav";
import type { WorkspaceView } from "../store";
import { WorkersBadge, WorkersMenu } from "../Workers";

export interface SwitchBarProps {
  client: Client;
  fail: (error: unknown) => void;
  bot: BotView;
  view: WorkspaceView;
  web: WebChrome | undefined;
  seenFailed: ReadonlySet<string>;
  workersMenu: string | null;
  setWorkersMenu: (botId: string | null) => void;
  openSubagent: (botId: string, row: Pick<SubagentRowView, "id" | "subBot">) => void;
  nav: ComponentProps<typeof SubBotNav>["nav"];
  subBotsOpen: boolean;
  setSubBotsOpen: (open: boolean) => void;
  selectBot: (botId: string) => void;
  cameFrom: BotView | null;
  cameFlash: boolean;
  pinnedSubBots: ComponentProps<typeof SubBotNav>["pinned"];
  setPinnedSubBots: (change: (now: string[]) => string[]) => void;
  newSubBot: (projectId: string, name: string, purpose: string) => Promise<void>;
  setClosingSubBot: (bot: BotView) => void;
  tab: MainTab | null;
  boardTab: MainTab | null;
  storageOn: boolean;
  headerTabs: MainTab[];
  menuTabs: MainTab[];
  pinnedKeys: string[];
  setWhiteboardOn: (on: boolean) => void;
  chooseTab: (botId: string, next: MainTab | typeof STORAGE_TAB | null) => void;
  pinTab: (botId: string, next: MainTab, pinned: boolean) => void;
}

/** The Chat / tabs switch (1.x's BoardSwitch bar): its own centered bar above the messages, with the workers badge and the Sub bots button. */
export function SwitchBar({ client, fail, bot, view, web, seenFailed, workersMenu, setWorkersMenu, openSubagent,
  nav, subBotsOpen, setSubBotsOpen, selectBot, cameFrom, cameFlash, pinnedSubBots, setPinnedSubBots,
  newSubBot, setClosingSubBot, tab, boardTab, storageOn, headerTabs, menuTabs, pinnedKeys, setWhiteboardOn, chooseTab, pinTab }: SwitchBarProps) {
  return (
    <div className="board-switch-bar">
      <span className="workers-badge-slot">
        <WorkersBadge bot={bot} bots={view.bots} seen={seenFailed} on={workersMenu === bot.id} onClick={() => setWorkersMenu(workersMenu === bot.id ? null : bot.id)} />
        {workersMenu === bot.id && <WorkersMenu bot={bot} bots={view.bots} onClose={() => setWorkersMenu(null)} onOpen={(ownerId, row) => { setWorkersMenu(null); openSubagent(ownerId, row); }} />}
      </span>
      {/* Navigation v5: sub bots left of the switch; the workers' badge sits at the right. */}
      <div className="board-switch-left">
        <SubBotNav lang={view.settings?.effectiveLanguage} nav={nav} open={subBotsOpen} onOpenChange={setSubBotsOpen} onOpen={selectBot}
          flash={cameFlash} forward={cameFrom ? { name: cameFrom.name } : null}
          keys={{ menu: shortcutLabel("subBots"), back: shortcutLabel("roomBack"), forward: shortcutLabel("roomForward") }}
          pinned={pinnedSubBots} pinKeys={PINNED_KEYS.map((id) => shortcutLabel(id))}
          onPin={(botId) => setPinnedSubBots((now) => togglePinned(now, botId))} onMovePin={(botId, to) => setPinnedSubBots((now) => movePinned(now, botId, to))}
          canAdd={bot.role === "manager" && !bot.parent}
          onNew={(name, purpose) => newSubBot(bot.parent ?? bot.id, name, purpose)}
          onArchive={(botId) => { const target = view.bots.find((candidate) => candidate.id === botId); if (target) setClosingSubBot(target); }} />
      </div>
      <div className="board-switch" role="group" aria-label="Chat views">
        <button type="button" aria-pressed={!tab && !storageOn} onClick={() => { setWhiteboardOn(false); chooseTab(bot.id, null); }}><Icon name="bubble" size={13} />Chat</button>
        {headerTabs.map((candidate) => {
          const child = tabChild(view.bots, bot.id, candidate);
          const engine = child?.heads[0];
          return (
          <button key={tabKey(candidate)} type="button" className={`main-tab-switch${candidate === boardTab ? " whiteboard-switch" : ""}`} data-tab={tabKey(candidate)} aria-pressed={tab === candidate}
            onClick={() => { setWhiteboardOn(candidate === boardTab); chooseTab(bot.id, candidate); }}
            // A right-click pins or unpins a plugin's tab (Note and the Whiteboard are always there).
            onContextMenu={alwaysShown(candidate) ? undefined : (event) => { event.preventDefault(); pinTab(bot.id, candidate, !pinnedKeys.includes(tabKey(candidate))); }}>
            {candidate.icon && isIconName(candidate.icon) && <Icon name={candidate.icon} size={13} />}{candidate.title}
            {engine && <span title={engineNames[engine]}><EngineMark engine={engine} size={11} /></span>}
            {!alwaysShown(candidate) && pinnedKeys.includes(tabKey(candidate)) && <Icon name="pin" size={11} className="tab-pinned" />}
          </button>
        ); })}
        {!web && tab && tab.chat === "float" && bot.role !== "main" && !bot.maintainer && !bot.parent &&
          <TabBotMenu key={`${bot.id}/${tabKey(tab)}`} client={client} owner={bot} tab={tab} child={tabChild(view.bots, bot.id, tab)}
            chinese={view.settings?.effectiveLanguage === "zh-Hant"} fail={fail} />}
        {!web && <button type="button" className="main-tab-switch storage-switch" data-tab={STORAGE_TAB} aria-pressed={storageOn}
          onClick={() => { setWhiteboardOn(false); chooseTab(bot.id, STORAGE_TAB); }}><Icon name="tray" size={13} />{say(view.settings?.effectiveLanguage, "storage.tab")}</button>}
        {menuTabs.length > 0 && <MoreTabs tabs={menuTabs} pinned={pinnedKeys} botId={bot.id} lang={view.settings?.effectiveLanguage}
          onOpen={(next) => { setWhiteboardOn(false); chooseTab(bot.id, next); }} onPin={(next, pinned) => pinTab(bot.id, next, pinned)} />}
      </div>
    </div>
  );
}
