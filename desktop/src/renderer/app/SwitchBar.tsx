import type { Client } from "../client";
import { TabBotMenu } from "./TabBotMenu";
import { useEffect, useRef } from "react";
import { isMaintainer, type BotView, type SubagentRowView } from "../../contract";
import { CHAT_TAB, type TabLayout } from "../../contract/tab-layout";
import type { WebChrome } from "../app-shared";
import { DISPATCH_TAB, STORAGE_TAB, tabChild, tabKey, type MainTab, type NativeTab } from "../main-tabs";
import { BotTabBar } from "./BotTabBar";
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
  tab: MainTab | null;
  boardTab: MainTab | null;
  dispatchOn: boolean;
  /** Whether the Resource dispatch tab is offered here (the desktop shell's resources bridge). */
  dispatchOffered: boolean;
  storageOn: boolean;
  tabs: MainTab[];
  tabLayout: TabLayout;
  setWhiteboardOn: (on: boolean) => void;
  chooseTab: (botId: string, next: MainTab | NativeTab | null) => void;
}

/** The Chat / tabs switch (1.x's BoardSwitch bar): its own centered bar above the messages, with the workers badge. */
export function SwitchBar({
  client, fail, bot, view, web, seenFailed, workersMenu, setWorkersMenu, openSubagent, tab, boardTab, dispatchOn, dispatchOffered, storageOn, tabs, tabLayout,
  setWhiteboardOn, chooseTab,
}: SwitchBarProps) {
  // Resource dispatch is a tab.
  const current = dispatchOn ? DISPATCH_TAB : storageOn ? STORAGE_TAB : tab ? tabKey(tab) : CHAT_TAB;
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
      {/* The left slot keeps the switch centred; the workers' badge sits at the right. */}
      <div className="board-switch-left" />
      <BotTabBar key={bot.id} lang={view.settings?.effectiveLanguage} tabs={tabs} layout={tabLayout} desktop={!web}
        current={current} history={recent} boardTab={boardTab} dispatch={dispatchOffered} customizable={!web && !bot.tab && !isMaintainer(bot)}
        onChoose={(next) => { setWhiteboardOn(!!next && next === boardTab); chooseTab(bot.id, next); }}
        onEdit={async (catalog, edit) => {
          try {
            await client.request({ type: "settings.set", change: { key: "tabLayout", value: { botId: bot.id, catalog, ...edit } } });
          } catch (error) { fail(error); }
        }}
        tabEngine={(candidate) => tabChild(view.bots, bot.id, candidate)?.heads[0]}
        tabBotMenu={!web && tab && tab.chat === "float" && bot.role !== "main" && !bot.maintainer && !bot.parent &&
          <TabBotMenu key={tabKey(tab)} client={client} owner={bot} tab={tab} child={tabChild(view.bots, bot.id, tab)}
            chinese={view.settings?.effectiveLanguage === "zh-Hant"} fail={fail} />} />
    </div>
  );
}
