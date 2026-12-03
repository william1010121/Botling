import type { Client } from "../client";
import { TabBotMenu } from "./TabBotMenu";
import { useEffect, useRef, type ComponentProps } from "react";
import { isMaintainer, type BotView, type SubagentRowView } from "../../contract";
import { CHAT_TAB, type TabLayout } from "../../contract/tab-layout";
import type { WebChrome } from "../app-shared";
import { STORAGE_TAB, tabChild, tabKey, type MainTab } from "../main-tabs";
import { shortcutLabel } from "../shortcut-labels";
import { BotTabBar } from "./BotTabBar";
import { PINNED_KEYS } from "../app-shared";
import { SubBotNav } from "../SubBotNav";
import { movePinned, togglePinned } from "../sub-bot-nav";
import type { WorkspaceView } from "../store";
import { Icon } from "../icons";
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
  dispatchOn?: boolean;
  storageOn: boolean;
  /** The worker overview page is in the chat's place: no tab is pressed. */
  overviewOn?: boolean;
  tabs: MainTab[];
  tabLayout: TabLayout;
  setWhiteboardOn: (on: boolean) => void;
  chooseTab: (botId: string, next: MainTab | typeof STORAGE_TAB | null) => void;
}

/** The Chat / tabs switch (1.x's BoardSwitch bar): its own centered bar above the messages, with the workers badge and the Sub bots button. */
export function SwitchBar({ client, fail, bot, view, web, seenFailed, workersMenu, setWorkersMenu, openSubagent,
  nav, subBotsOpen, setSubBotsOpen, selectBot, cameFrom, cameFlash, pinnedSubBots, setPinnedSubBots,
  newSubBot, setClosingSubBot, tab, boardTab, dispatchOn, overviewOn, storageOn, tabs, tabLayout, setWhiteboardOn, chooseTab }: SwitchBarProps) {
  const dispatchTitle = view.settings?.effectiveLanguage === "zh-Hant" ? "資源調度" : "Resource dispatch";
  const current = dispatchOn || overviewOn ? "" : storageOn ? STORAGE_TAB : tab ? tabKey(tab) : CHAT_TAB;
  const history = useRef(new Map<string, string[]>());
  const recent = history.current.get(bot.id) ?? [];
  useEffect(() => {
    if (current) history.current.set(bot.id, [current, ...recent.filter((key) => key !== current)].slice(0, 6));
  }, [bot.id, current]);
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
      <BotTabBar key={bot.id} lang={view.settings?.effectiveLanguage} tabs={tabs} layout={tabLayout} desktop={!web}
        current={current} history={recent} boardTab={boardTab} customizable={!web && !bot.tab && !isMaintainer(bot)}
        onChoose={(next) => { setWhiteboardOn(!!next && next === boardTab); chooseTab(bot.id, next); }}
        onEdit={async (catalog, edit) => {
          try {
            await client.request({ type: "settings.set", change: { key: "tabLayout", value: { botId: bot.id, catalog, ...edit } } });
          } catch (error) { fail(error); }
        }}
        tabEngine={(candidate) => tabChild(view.bots, bot.id, candidate)?.heads[0]}
        tabBotMenu={dispatchOn ? <button type="button" className="main-tab-switch" data-tab="botling/dispatch" aria-pressed="true"
          aria-label={dispatchTitle} title={dispatchTitle} onClick={() => document.querySelector<HTMLInputElement>(".dispatch-filters input")?.focus()}>
          <Icon name="chip" /></button> : !web && tab && tab.chat === "float" && bot.role !== "main" && !bot.maintainer && !bot.parent &&
          <TabBotMenu key={tabKey(tab)} client={client} owner={bot} tab={tab} child={tabChild(view.bots, bot.id, tab)}
            chinese={view.settings?.effectiveLanguage === "zh-Hant"} fail={fail} />} />
    </div>
  );
}
