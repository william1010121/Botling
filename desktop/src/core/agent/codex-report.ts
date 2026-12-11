import { reportPayload, type ReportRef, type WorkerLedgerRecord, type WorkerReport } from "../worker-core";

export function codexReportPayload(report: WorkerReport, record: WorkerLedgerRecord) {
  const turnId = typeof record.engineData.turn === "string" ? record.engineData.turn : null;
  const payload = reportPayload(report, {
    name: record.name, threadId: record.conversationId, turnId, reconciliationAttempt: record.report.attempts,
  });
  if (record.engine !== "codex" && record.adapter !== "component-editor") payload.engine = record.engine;
  return payload;
}

/** Which reports the coordinator is viewing. A single report keeps the original task/run shape. */
export type CodexReport = ReportRef | ReportRef[] | null;

export function activeReportRefs(report: CodexReport): readonly ReportRef[] {
  return report ? Array.isArray(report) ? report : [report] : [];
}

export function activeReportState(reports: readonly ReportRef[]): CodexReport {
  const refs = reports.map(({ id, run }) => ({ id, run }));
  return refs.length > 1 ? refs : refs[0] ?? null;
}
