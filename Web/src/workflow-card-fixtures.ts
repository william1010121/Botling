import type { WorkflowCardView, WorkflowWorker } from "./workflow-card";

const now = Date.now();
const startedAt = now - 180_000;
const done: WorkflowWorker = { id: "inspect", title: "查登入逾時原因", head: "claude", status: "completed", startedAt, endedAt: startedAt + 30_000 };
const running: WorkflowWorker = { id: "test", title: "補上工作階段回歸測試", head: "codex", status: "running", startedAt: startedAt + 31_000, endedAt: null };
const base = { name: "修復登入逾時", goal: "查清楚登入逾時的原因、修復並補測試。", subBotId: "example", available: true, startedAt };

export const workflowCardFixtures = {
  running: { ...base, state: "running", latest: "已找到逾時訊號，兩個步驟正在平行處理。", workers: [done, running] },
  waiting: { ...base, state: "waiting", latest: "要沿用現有的登入有效期限嗎？", workers: [done] },
  unavailable: { ...base, state: "unavailable", available: false, workers: [] },
  idle: { ...base, state: "idle", latest: "已整理逾時原因，等下一個指示。", workers: [done] },
  done: { ...base, state: "done", endedAt: now, workers: [done, { ...running, status: "completed", endedAt: now }], summary: "已修正工作階段更新，回歸測試通過。" },
  failed: { ...base, state: "failed", endedAt: now, workers: [done, { ...running, status: "failed", endedAt: now }] },
  stopped: { ...base, state: "stopped", endedAt: now, workers: [done, { ...running, status: "stopped", endedAt: now }] },
} satisfies Record<string, WorkflowCardView>;
