// The newest install card botling.dev put in the main bot's chat (`app.card` with `install`), for the sidebar's Update
// button. It only remembers which line that is: whether it still waits is read from the chat each time, and pressing the
// button presses the card's own first button (`Bot.choose`), so there is one install path and one answer.
//
// Kept in memory, like the card's own callback: after a restart the card is closed, so nothing waits.
import type { DevInstallMeta, DevInstallView } from "../../contract/dev-install";
import { isOpenQuestion } from "../store/records";
import type { Bot } from "../bot";

export class DevInstallRequest {
  private offered: (DevInstallMeta & { cardId: string }) | null = null;

  /** A newer card replaces the one before: the older build does not come back to the button when this one is answered. */
  offer(cardId: string, meta: DevInstallMeta): void {
    this.offered = { cardId, version: meta.version, warnings: [...meta.warnings] };
  }

  private pending(main: Bot | null) {
    const offered = this.offered;
    if (!offered || !main || !main.appQuestions.has(offered.cardId)) return null;
    const card = main.records.find((record) => record.id === offered.cardId);
    return card && isOpenQuestion(card) ? offered : null;
  }

  view(main: Bot | null, bots: Iterable<Bot>): DevInstallView {
    let workers = 0;
    let turns = 0;
    for (const bot of bots) {
      workers += bot.members.reduce((n, member) => n + member.subagents.running.length, 0);
      if (bot.members.some((member) => member.working)) turns += 1;
    }
    return { pending: this.pending(main), workers, turns };
  }

  /** The card's "Install and restart". Refused (`accepted: false`) unless that very card still waits. */
  install(main: Bot | null, cardId: string): { accepted: boolean } {
    if (this.pending(main)?.cardId !== cardId) return { accepted: false };
    return main!.choose(cardId, 0);
  }
}
