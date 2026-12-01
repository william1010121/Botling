import type { DisplayView, MessageView } from "../../src/contract/views";
import { messageView } from "../../src/core/bot/view-functions";
import type { ChatRecord, StepRecord } from "../../src/core/store/records";
import type { MessageParent } from "../../src/server/botstore/message-codec";

export const codecBotId = "A0000000-0000-4000-8000-000000000001";
const messageId = "A0000000-0000-4000-8000-000000000002";
const sourceId = "ab000000-0000-4000-8000-000000000003";

export function chatLine(overrides: Partial<ChatRecord> = {}): ChatRecord {
  return { id: messageId, role: "bot", text: "資料庫？", date: 1_000, ...overrides };
}

export function messageParent(body: MessageView): MessageParent {
  return { botId: codecBotId, msgId: body.id, rev: 7, body };
}

export function fullChatLine() {
  const choice = { label: "可".repeat(401), detail: "細".repeat(401), recommended: false, id: "stable-option" };
  const step = (index: number): StepRecord => ({ kind: "text", id: String(index), title: "步驟", failed: false, done: true });
  const original = chatLine({
    date: 1_000.123456,
    choices: [choice, ...Array.from({ length: 20 }, () => ({ label: "另一項", recommended: false }))],
    chosen: 0,
    answer: "答".repeat(4_001),
    questions: [{ question: "選項".repeat(201), multiple: true, options: [choice, { label: "其他", recommended: false }] }],
    picks: [{ options: [1, 0, 1], other: " 補充 ", skipped: false, notes: { 1: " 說明 " } }],
    ignoredAt: "2026-12-01T00:00:00.000Z",
    questionInvalidatedAt: "2026-11-30T00:00:00.000Z",
    pendingAnswer: { answer: "等轉交", to: "目的地" },
    notDelivered: "上一個目的地",
    attachments: [
      { url: "file:///dev/null", kind: "other" },
      ...Array.from({ length: 50 }, (_, index) => ({ url: `https://example.invalid/${index}`, kind: "image" })),
    ],
    replyTo: "保留舊 ID",
    replyPreview: "引".repeat(2_001),
    permissionTool: "T".repeat(201),
    steps: [
      ...Array.from({ length: 500 }, (_, index) => step(index)),
      { ...step(500), output: "出".repeat(10_001), images: ["/synthetic/step.png"] },
    ],
    interrupted: false,
    engine: "historical-engine",
    session: "historical-session",
    reactions: Array.from({ length: 61 }, (_, index) => ({ emoji: "😀", actor: `actor:${index}` })),
    to: "both",
    via: "Synthetic plugin",
    seenBy: ["codex", "claude", "codex", "retired"],
    decisionID: "decision-7",
    sourceID: sourceId,
    sourceMessageID: "A0000000-0000-4000-8000-000000000004",
    displays: [{ name: "chart", data: "{}", savedAt: 123, refresh: 5, extra: { x: 1 } }],
    workerCards: [{ id: sourceId, title: "研究", prompt: "原始任務", status: "done", run: 1, text: "結果" }],
    chartOverlay: {
      status: "ready", model: "chart-model", updatedAt: 123, sourceHash: "raw-hash",
      charts: [{ id: "chart-1", anchor: "原始錨點", at: 1.5, data: "{}" }],
    },
    turnID: "turn-1",
    state: "failed",
    error: "synthetic error",
    moveNotice: "move-1:owner",
    appQuestion: true,
    callInBy: "上游",
    backgroundTasks: [{ id: "task-1", kind: "monitor", status: "interrupted", private: { callback: "uncertain" } }],
    feedback: { about: "source", words: "原始回報", extra: true },
    extension: { ordered: ["z", null, { b: 1, a: 2 }], enabled: false },
  });
  const display: DisplayView = {
    name: "chart", data: "{}", at: null, command: "view-command", folder: null, detail: null,
    card: null, status: null, error: null, ranAt: null, images: null, every: 8,
  };
  // Add the decorations normally supplied by BotRecords' live card/library context.
  const view: MessageView = {
    ...messageView(original, { expires: 1_000 }, undefined, [display]),
    queued: true,
    answer: original.pendingAnswer!.answer,
    workerCards: [{ id: sourceId, title: "研究", status: "done", run: 1, text: "結果" }],
    backgroundTasks: [{
      id: "task-1", kind: "monitor", status: "interrupted", title: "工作",
      started: 1_000, ended: 2_000, detail: null, fires: null, schedule: null, recurring: null,
    }],
    previews: [{ name: "result-page", data: "{}" }],
    specs: [{
      id: "spec-1", name: "圖表", status: "done", suggested: false, component: "chart", display, filling: null,
    }],
    component: "chart",
    feedback: { about: "source", words: "原始回報" },
  };
  return { original, view };
}

export function maxEscapedText(limit: number): string {
  const pattern = '界😀\n"\\\0' + "漢🧪".repeat(8);
  return pattern.repeat(Math.floor(limit / pattern.length)) + "界".repeat(limit % pattern.length);
}
