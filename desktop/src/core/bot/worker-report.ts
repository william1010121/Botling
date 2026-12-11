import type { Bot } from "../bot";
import { reportTag, type ReportRef, type WorkerCore } from "../worker-core";

type ReportHost = Readonly<Pick<Bot, "turn" | "draining" | "tidying" | "switching" | "swapHold" | "shuttingDown" | "group" | "workers">>;

/** Leave reports in their worker ledger while a coordinator turn is under way. */
export function deliverWorkerReport(host: ReportHost, core: WorkerCore, ref: ReportRef, text: string): boolean {
  const { group, workers } = host;
  if (host.turn || host.draining || host.tidying || host.switching || host.swapHold || host.shuttingDown) return false;
  const relayTo = workers.callInWork.relay(ref.id, "report", ref.run);
  const turn = group.deliverTo(workers.hostFacts().engine, text, null, {
    origin: "app",
    ...workers.pluginBehind(ref.id),
    relayTo,
    prepareReport: () => {
      const reports = core.beginReportBatch(ref);
      if (!reports.length) return null;
      return {
        text: reports.slice(1).map(report => reportTag(report, "none")).join("\n\n"),
        settle: sent => core.settleAppReports(reports, sent),
        uncertain: () => { for (const report of reports) core.finishReport(report.id, report.run, false); },
      };
    },
  });
  // The offer can fail before it gets to the head. Allow a later drain to try the seed again.
  void turn.done.then(() => core.releaseQueuedReport(ref));
  return true;
}
