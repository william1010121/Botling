// The newest install card botling.dev put in the main bot's chat (`app.card` with `install`), for the sidebar's Update
// button. It only remembers which line that is: whether it still waits is read from the chat each time, and pressing the
// button presses the card's own first button (`Bot.choose`), so there is one install path and one answer.
//
// Kept in memory, like the card's own callback: after a restart the card is closed, so nothing waits.
//
// Once a card is confirmed, "installing" holds until the app quits, so the button can say so. It ends early when the
// install does not go ahead: botling.dev says why in the main bot's chat (a card without choices), or the core cancels
// the restart. The time limit is for a failure nobody reports.
import type { DevInstallMeta, DevInstallView } from "../../contract/dev-install";
import { isOpenQuestion } from "../store/records";
import type { Bot } from "../bot";
import type { SubagentRuntime } from "../subagents";

/** Longer than copying and checking a build takes. */
export const INSTALLING_LIMIT_MS = 5 * 60_000;

/** The workers running and the bots in a turn, of `engine` only when one is named: what an update would disturb. */
export function atWork(bots: Iterable<Bot>, engine?: Bot["engine"], updates = 0): { workers: number; turns: number } {
  // An engine update under way counts with the workers: it is work a restart would cut off.
  let workers = updates;
  let turns = 0;
  for (const bot of bots) {
    // `running` leaves out a worker parked in app_wait (its turn ended; a restart does not interrupt it).
    workers += bot.members.reduce((n, member) => n + member.subagents.running.filter((worker) => {
      const own = (worker as { runtime?: SubagentRuntime }).runtime?.engine;
      return !engine || (own ?? member.engine) === engine;
    }).length, 0);
    if (bot.members.some((member) => member.working && (!engine || member.engine === engine))) turns += 1;
  }
  return { workers, turns };
}

export class DevInstallRequest {
  private installing: { version: string; until: number } | null = null;
  private offered: (DevInstallMeta & { cardId: string }) | null = null;

  /** A newer card replaces the one before: the older build does not come back to the button when this one is answered. */
  offer(cardId: string, meta: DevInstallMeta): void {
    this.offered = { cardId, version: meta.version, warnings: [...meta.warnings] };
  }

  /** The card was answered, in the chat or by the button (`index` 0: install). */
  answered(meta: DevInstallMeta, index: number): void {
    if (index === 0) this.installing = { version: meta.version, until: Date.now() + INSTALLING_LIMIT_MS };
  }

  /** The install does not go ahead: the button goes back to what the chat says. */
  stopped(): void {
    this.installing = null;
  }

  private pending(main: Bot | null) {
    const offered = this.offered;
    if (!offered || !main || !main.appQuestions.has(offered.cardId)) return null;
    const card = main.records.find((record) => record.id === offered.cardId);
    return card && isOpenQuestion(card) ? offered : null;
  }

  view(main: Bot | null, bots: Iterable<Bot>, updates = 0): DevInstallView {
    const { workers, turns } = atWork(bots, undefined, updates);
    const installing = this.installing && Date.now() < this.installing.until ? this.installing : null;
    return { pending: this.pending(main), installing, workers, turns };
  }

  /** The card's "Install and restart". Refused (`accepted: false`) unless that very card still waits. */
  install(main: Bot | null, cardId: string): { accepted: boolean } {
    if (this.pending(main)?.cardId !== cardId) return { accepted: false };
    return main!.choose(cardId, 0);
  }
}
