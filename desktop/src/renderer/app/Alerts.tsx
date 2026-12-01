import type { BotView } from "../../contract";
import type { Client } from "../client";
import type { WorkspaceView } from "../store";

/** The alert lines of the chat column: the core swap, the bot's problem, and the rounds line over the input box. */
export function Alerts({ client, view, bot, chat, fail }: { client: Client; view: WorkspaceView; bot: BotView | null; chat: WorkspaceView["chat"]; fail: (failure: unknown) => void }) {
  return (
    <>
      {view.coreSwap && <div className="core-swap" role="status"
        data-phase={view.coreSwap}>{view.coreSwap === "draining" ? "Updating Botling's core: finishing replies under way…" : "Updating Botling's core…"}</div>}
      {bot?.problem && <div className="banner" role="alert">{bot.problem}</div>}
      {bot && chat?.heads?.rounds && (
        // The rounds line over the input box (1.x: "Review round 1 of 2 · Stop now"). The chat page
        // in this checkout gets the same data (`rounds`, `handoffs`) but does not draw it.
        <div className="rounds-bar" role="status">
          <span>{chat.heads.rounds.text}</span>
          <button type="button" onClick={() => void client.request({ type: "rounds.stop", botId: bot.id }).catch(fail)}>Stop now</button>
        </div>
      )}
    </>
  );
}
