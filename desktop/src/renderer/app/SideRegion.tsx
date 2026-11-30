import type { PluginsView } from "../../contract";
import { chromeWords } from "../chrome-text";
import { TakeoverPage } from "../TakeoverPage";
import { TaskDetails } from "../TaskDetails";
import type { useApprovalSheet } from "../ApprovalSheet";
import { botPanelProps, type BotPanelInput } from "./panel-props";

export type Takeover = NonNullable<PluginsView["takeover"]>;
export type TakeoverEntry = NonNullable<PluginsView["takeovers"]>[number];

export interface SideRegionProps extends BotPanelInput {
  takeover: Takeover | null;
  takeoverView: TakeoverEntry | null;
  rightPinned: boolean;
  rightFolded: boolean;
  pinPanel: (pin: boolean) => void;
  toggleRightHere: () => void;
  ask: ReturnType<typeof useApprovalSheet>["ask"];
}

/** The right panel (or a takeover in its place): the column of botling.bot-panel's `app/side` (shell/regions.tsx), handed in as `regions.side`. */
export function SideRegion({ takeover, takeoverView, rightPinned, rightFolded, pinPanel, toggleRightHere, ask, ...input }: SideRegionProps) {
  const { client, view, bot, fail } = input;
  return (
    <>
    {takeover && takeoverView && (
      <TakeoverPage key={`${takeover.plugin}/${takeover.view}/${bot.id}`} client={client} plugin={takeover.plugin} view={takeover.view} title={takeoverView.title} wide={takeover.wide} botId={bot.id}
        plugins={view.plugins} onError={fail} onAsk={ask} />
    )}
    {rightPinned && !(takeover && takeoverView) && (
      <TaskDetails
        {...botPanelProps(input)}
        onUnpin={() => pinPanel(false)} unpinLabel={chromeWords(view.settings?.effectiveLanguage).unpinPanel}
        onDrawerSettings={() => input.setBotSettings(true)} lang={view.settings?.effectiveLanguage}
        collapsed={rightFolded}
        onExpand={toggleRightHere}
      />
    )}
    </>
  );
}
