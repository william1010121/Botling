// R16 acceptance fixture: the real RailWorkerList (left column worker rows) in the sidebar's own markup with the app's
// built stylesheet (out/renderer/styles.css): one local worker and one satellite worker per badge state. No core.
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import type { BotView, SatelliteHostView, SubagentRowView } from "../../src/contract";
import { RailWorkerList, type RailWorkerActions } from "../../src/renderer/RailWorkers";
import { railWorkers, type RailMarks } from "../../src/renderer/rail-workers";
declare global { interface Window { previewLang: "en" | "zh-Hant" } }
const NOW = Date.parse("2026-12-15T05:05:00Z");
const host = (place: string, state: SatelliteHostView["state"]): SatelliteHostView => ({ place, state });
const row = (id: string, status: SubagentRowView["status"], satellite?: SatelliteHostView): SubagentRowView => ({
  id, title: id, status, head: "claude", startedAt: NOW - 240_000, endedAt: status === "running" ? null : NOW - 30_000, unsettledAt: null, settled: false, prompt: "do it",
  ...(satellite ? { satellite } : {}),
});
const rows = [row("Reviewer", "running"), row("Tester", "running", host("gpu/api", "live")), row("Bench", "running", host("gpu/api", "offline")), row("Profiler", "completed", host("lab/repo", "gone"))];
const owner: BotView = { id: "botling", name: "botling", role: "main", avatar: "square", folder: "/w", phase: "awake", working: true, approvals: 0, unread: 0, subagents: rows.length, problem: null, heads: ["claude"], job: null, subagentRows: rows };
const marks: RailMarks = { viewed: { legacy: new Set(), legacyBefore: 0, completions: new Map() }, since: 0, watching: null, folded: new Set(), all: new Set(["botling"]) }; // "all": the rail shows 3 rows unless opened
const actions: RailWorkerActions = { onOpen() {}, onSettle() {}, onAll() {}, onToggleJob() {} };
const lang = window.previewLang;
createRoot(document.getElementById("root")!).render(
  h("aside", { className: "rail", style: { width: 280, height: "100vh" } },
    h("nav", { className: "bots", "aria-label": "Bots" },
      h("div", { className: "bot-entry" },
        h(RailWorkerList, { botId: "botling", list: railWorkers(owner, [owner], NOW, marks), name: "botling", now: NOW, lang, actions })))));
