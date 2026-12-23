import type { Bot } from "../bot";
import type { Turn } from "./types";
import { reportTag, type ReportRef, type WorkerCore } from "../worker-core";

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
