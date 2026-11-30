import type { ReactNode } from "react";
import type { BotView } from "../../contract";
import { status, statusText } from "../../contract/bot-status";
import type { WorkspaceView } from "../store";
import type { TitleBarMode } from "../title-bar";
import { TitleStrip, TopBar } from "../TopBar";

/** Compact chrome: the thin strip is always there; the full title bar (the header and the switch bar, in one row) fades in over the chat on hover. */
export function ChatTopBar({ mode, bot, view, now, seenFailed, lang, workersMenu, setWorkersMenu, header, switchBar }: {
  mode: TitleBarMode; bot: BotView | null; view: WorkspaceView; now: number; seenFailed: ReadonlySet<string>; lang: string | null;
  workersMenu: string | null; setWorkersMenu: (botId: string | null) => void; header: ReactNode; switchBar: ReactNode;
}) {
  return (
    <TopBar mode={mode}
      strip={bot ? <TitleStrip bot={bot} look={view.settings?.botLook ?? "original"} statusKey={status(bot)} statusText={statusText(bot)}
        waitingItems={view.waiting.items.filter((item) => item.botId === bot.id).length} now={now} seenFailed={seenFailed} lang={lang}
        onWorkers={() => setWorkersMenu(workersMenu === bot.id ? null : bot.id)} /> : null}>
      {header}
      {switchBar}
    </TopBar>
  );
}
