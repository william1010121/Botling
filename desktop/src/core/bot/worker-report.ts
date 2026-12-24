import type { Bot } from "../bot";
import type { Turn } from "./types";
import { JOINED_NOTES_LIMIT, joinWorkerNotes, reportTag, type ReportRef, type WorkerCore } from "../worker-core";

type ReportHost = Readonly<Pick<Bot, "turns" | "tidying" | "switching" | "swapHold" | "shuttingDown" | "group" | "workers">>;

/** Leave reports in their worker ledger while a coordinator turn is under way. */
export function deliverWorkerReport(host: ReportHost, core: WorkerCore, ref: ReportRef, text: string): boolean {
  const { group, workers } = host;
  if (host.turns.turn || host.turns.draining || host.tidying || host.switching || host.swapHold || host.shuttingDown) return false;
  if (core.hasQueuedReport) return false;
  const relayTo = workers.callInWork.relay(ref.id, "report", ref.run);
  const turn = group.deliverTo(workers.hostFacts().engine, text, null, {
    origin: "app",
    report: true,
    ...workers.pluginBehind(ref.id),
    relayTo,
    prepareReport: () => {
      const reports = core.beginReportBatch(ref);
      if (!reports.length) return null;
      return {
        text: reports.slice(1).map(report => reportTag(report, "none")).join("\n\n"),
        settle: (sent, retryDelayMs) => core.settleAppReports(reports, sent, retryDelayMs),
      };
    },
  });
  // The offer can fail before it gets to the head. Allow a later drain to try the seed again.
  void turn.done.then(() => {
    core.releaseQueuedReport(ref);
    queueMicrotask(() => host.turns.next());
  });
  return true;
}

/** Claim on launch so a stale offer never starts a turn and a failed start counts as an attempt. */
export function prepareWorkerReport(turn: Turn): boolean {
  if (!turn.prepareReport) return true;
  const dispatch = turn.prepareReport();
  if (!dispatch) return false;
  turn.prepareReport = undefined;
  if (dispatch.text) turn.words += `\n\n${dispatch.text}`;
  turn.reportReceived = () => dispatch.settle(true);
  void turn.done.then(() => {
    if (!turn.reportReceived) return;
    turn.reportReceived = undefined;
    dispatch.settle(false, turn.reportRetryDelayMs);
  });
  return true;
}

/**
 * `first` is a message whose turn has come. When it is a progress note, the other progress notes in `queue` join its words,
 * in order, up to `JOINED_NOTES_LIMIT` (the rest stay in line): returned, closed, for the caller to take out of the line.
 * A note whose reply also goes to another chat (`relayTo`) stays on its own, and notes join only those of the same plugin.
 */
export function joinWaitingNotes(queue: readonly Turn[], first: Turn, mark: (turn: Turn) => void): Turn[] {
  const joinable = (turn: Turn) => turn.workerNote?.kind === "report" && !turn.relayTo && turn.plugin === first.plugin;
  if (!joinable(first)) return [];
  const part = (turn: Turn) => ({ words: turn.words, tail: turn.workerNote!.tail });
  const taken: Turn[] = [];
  let words = first.words;
  for (const turn of queue.filter((candidate) => candidate.open && joinable(candidate))) {
    mark(turn);
    const more = joinWorkerNotes([first, ...taken, turn].map(part));
    if (Buffer.byteLength(JSON.stringify(more)) > JOINED_NOTES_LIMIT) break;
    taken.push(turn);
    words = more;
  }
  if (!taken.length) return [];
  for (const turn of taken) turn.open = false;
  first.words = words;
  // No longer one note: should it wait again (a restart), it goes as it is.
  first.workerNote = undefined;
  return taken;
}
