import { reportPayload, type WorkerLedgerRecord, type WorkerReport } from "../worker-core";

export function codexReportPayload(report: WorkerReport, record: WorkerLedgerRecord) {
  const turnId = typeof record.engineData.turn === "string" ? record.engineData.turn : null;
  const payload = reportPayload(report, {
    name: record.name, threadId: record.conversationId, turnId, reconciliationAttempt: record.report.attempts,
  });
  if (record.engine !== "codex" && record.adapter !== "component-editor") payload.engine = record.engine;
  return payload;
}
