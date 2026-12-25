// A bot's subagent rows (subagents.json) wired to its store, its workers and its satellite badges, made once by the constructor.
import type { Bot } from "../bot";
import { SubagentBook, readSubagent } from "../subagents";
import { SatelliteBadges } from "./satellite-badges";

export function openSubagentBook(bot: Bot): SubagentBook {
  // Kept from trimming: the ones another bot owns now (their rows and steps are its to show).
  const subagents = new SubagentBook(bot.recordsBook.readList("subagents.json", readSubagent), () => new Set(bot.options.agents?.retained(bot.engine) ?? []));
  subagents.sink = (id, line) => { if (!bot.readOnly) bot.store.stageSubagentLine(id, line); };
  // Its app-managed workers' rows are the worker ledger's projection (`projectWorker`), never their end notices.
  subagents.workerProjection = true;
  subagents.loadSteps = (id) => bot.store.readSubagentSteps(id).steps.slice(-500);
  // R16: a worker on a satellite shows where it runs (its row, receipt and view), read from its ledger record now, and
  // is drawn again when its satellite's state changes (the satellite adapter tells `satelliteChanged`).
  const badges = new SatelliteBadges({
    workerViews: () => bot.workers.workerViews, source: () => bot.options.satelliteWorkers, subagent: (id) => subagents.get(id),
    redraw: (subagent) => bot.subagentChanged(subagent, true, true), rowsChanged: () => bot.subagentRowBook.rowsChanged(),
  });
  subagents.satelliteOf = (id) => badges.of(id);
  subagents.satelliteChanged = (satelliteId) => badges.changed(satelliteId);
  return subagents;
}
