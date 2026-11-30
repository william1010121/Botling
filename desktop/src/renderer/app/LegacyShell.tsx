import type { ReactNode } from "react";
import type { BotView } from "../../contract";
import type { Client } from "../client";
import type { WebChrome } from "../app-shared";
import type { useApprovalSheet } from "../ApprovalSheet";
import { BrowserPane } from "../BrowserPane";
import { ColumnDivider } from "../ColumnDivider";
import type { useFloatMemory } from "../FloatingChat";
import { Icon, isIconName } from "../icons";
import { PanelFrame, type BuiltinRunner } from "../Plugins";
import { browserPlugins } from "../browser-slot";
import { browserTabActions, browserTabAddress } from "../plugin-commands";
import { RegionSlot } from "../shell/regions";
import type { WorkspaceStore, WorkspaceView } from "../store";
import type { Takeover } from "./SideRegion";
import type { useBrowserPane } from "./use-browser-pane";

export interface LegacyShellProps {
  client: Client;
  store: WorkspaceStore;
  view: WorkspaceView;
  web: WebChrome | undefined;
  bot: BotView | null;
  /** The left column: the sidebar plugin's contribution to `app/rail` (SidebarRail.tsx), drawn here, inside the page's own layout. */
  rail: ReactNode;
  railCollapsed: boolean;
  rightFolded: boolean;
  takeover: Takeover | null;
  pane: ReturnType<typeof useBrowserPane>;
  floatMemory: ReturnType<typeof useFloatMemory>;
  runBuiltin: BuiltinRunner;
  ask: ReturnType<typeof useApprovalSheet>["ask"];
  fail: (failure: unknown) => void;
  /** The menus, dialogs and sheets drawn over the page, after the right panel. */
  children: ReactNode;
}

/** The page as the shell frame draws it: its layout (rail, chat column, browser pane, right panel), with a `<RegionSlot>` where each region sits. */
export function LegacyShell({ client, store, view, web, bot, rail, railCollapsed, rightFolded, takeover, pane, floatMemory, runBuiltin, ask, fail, children }: LegacyShellProps) {
  const { browserState, paneOpen, browserFull, miniChat, setMiniChat, browserDocked, browserFloat, stripLine } = pane;
  return (
    <div className={`shell${paneOpen ? " browser-on" : ""}${browserFull ? " browser-full" : ""}${browserDocked ? " browser-mini" : ""}${browserFloat ? " browser-float" : ""}`}
      data-ready={view.ready ? "1" : "0"}>
      {/* A panel a plugin's program part opened (`ui.openView`). */}
      {!web && view.pluginPanel && (
        <PanelFrame key={`${view.pluginPanel.plugin}/${view.pluginPanel.panel}`} client={client} plugin={view.pluginPanel.plugin} panel={view.pluginPanel.panel}
          title={view.pluginPanel.title} onClose={() => store.closePluginPanel()} onBuiltin={runBuiltin} components={view.components} bots={view.bots} ask={ask} />
      )}
      {rail}
      {!railCollapsed && <ColumnDivider column="rail" />}
      {/* The chat column: botling.chat's contribution to `app/main` (shell/regions.tsx), handed in as `regions.main`. */}
      <RegionSlot region="main" />
      {paneOpen && bot && !browserFull && <ColumnDivider column="browser" />}
      {paneOpen && bot && (
        <BrowserPane bot={bot} state={browserState ?? { botId: bot.id, tabs: [], active: null }} full={browserFull} look={view.settings?.botLook ?? "original"}
          miniChat={miniChat} onMiniChat={setMiniChat} line={stripLine} layoutKey={`${railCollapsed}/${rightFolded}/${!!takeover}/${floatMemory.browser.docked}`}
          onAskTool={async (text) => { await client.request({ type: "chat.send", botId: bot.id, text }); }}
          tabActions={browserTabActions(browserPlugins(view.plugins),
            browserTabAddress(browserState?.tabs.find((candidate) => candidate.id === browserState.active) ?? browserState?.tabs[0]), view.settings?.effectiveLanguage)
            .map((action) => ({ ...action, icon: action.icon && isIconName(action.icon) ? <Icon name={action.icon} size={15} /> : undefined }))}
          onTabAction={(command, tab) => { void client.request({ type: "plugins.tabCommand", id: command, botId: bot.id, tabId: tab.id, url: browserTabAddress(tab) ?? tab.url }).catch(fail); }} />
      )}
      {/* The right panel (or a takeover in its place): the column of botling.bot-panel's `app/side` (shell/regions.tsx), handed in as `regions.side`. */}
      <RegionSlot region="side" />
      {children}
    </div>
  );
}
