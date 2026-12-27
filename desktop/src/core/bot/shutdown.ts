// Quitting one bot (`Bot.shutdown`): the turn, the head, its peers and workers end, and everything is written out.
import type { Bot } from "../bot";
import { ticketsOf } from "./tickets";
import { NO_LONGER_NEEDED } from "./types";
import { sleep } from "./view-functions";

/** Ends the turn and the head (with its tree) and writes everything out; for quitting. An idle awake bot tidies first (1.x). */
export async function shutdownBot(bot: Bot, { tidy = true }: { tidy?: boolean } = {}): Promise<void> {
  // 1.x waits for each awake bot's tidy at quit with no time limit (`putEveryoneToSleep`); the app sets a cap
  // (`quitTidyMs`, core-process.ts) so an install or restart is not held by a slow tidy. A Bot made without one waits.
  const tidyMs = tidy ? bot.options.quitTidyMs ?? Number.POSITIVE_INFINITY : 0;
  if (bot.claimHold) { clearTimeout(bot.claimHold.timer); bot.claimHold.turn.resolve("stopped"); bot.group.dropClaim(); }
  const partner = Promise.allSettled(bot.peers.map(peer => peer.shutdown({ tidy }))).then(results => results.find((r): r is PromiseRejectedResult => r.status === "rejected")?.reason);
  bot.clearIdle();
  bot.clearApiRetry();
  bot.shuttingDown = true;
  ticketsOf(bot).running.dispose();
  // Messages still waiting never reached claude.
  for (const waiting of bot.turns.dequeueAll()) { waiting.open = false; waiting.resolve("stopped"); }
  bot.restarts.abandonSettingsHold();
  if (bot.deferred) { bot.deferred.open = false; bot.deferred.resolve("stopped"); bot.turns.takeBack(); }
  // A running turn's tree is ended at once (what it said so far stays); such a head does not tidy.
  const working = bot.shownTurn;
  if (working) await bot.stop(working.id, { quitting: true }).catch(() => {});
  for (const id of [...bot.approvals.keys()]) bot.settle(id, NO_LONGER_NEEDED, false);
  if (!working && bot.head?.running && !bot.turn && !bot.tidying && tidyMs > 0) await bot.sleep({ tidyMs });
  if (bot.head?.running) {
    const last = bot.head;
    // A polite end first (claude writes its session); then the tree.
    last.finish();
    const ended = await Promise.race([last.exited.then(() => true), sleep(1_000).then(() => false)]);
    if (!ended) await last.terminate(1_000);
  }
  bot.workers.stopHeadProgress();
  // Its Claude workers end with the app: one at work is interrupted, to be resumed later (claude-workers.ts).
  await bot.claudeWorkerHost?.close().catch((error) => bot.log(`claude workers: close failed: ${(error as Error).message}`));
  const partnerError = await partner;
  let historyError: unknown;
  try { bot.flushSubagents(); if (!bot.readOnly) bot.store.flushSubagents(); }
  catch (error) { historyError = error; bot.log(`subagents save failed during shutdown: ${String(error)}`); }
  bot.persist();
  if (historyError) throw historyError;
  if (partnerError) throw partnerError;
}
