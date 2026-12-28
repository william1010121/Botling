// @vitest-environment jsdom
// The chat's "waiting for workers" line on the real page (Web/src/main.ts): once the pane can show the rows, the line is
// a button with a chevron, and a press on it opens the pane.
import { beforeAll, expect, it } from "vitest";
import type { BotView } from "../../src/contract";
import { chatState } from "../../src/renderer/payload";
import { foreign } from "../helpers/typed-fakes";

globalThis.ResizeObserver ??= foreign<typeof ResizeObserver>(class { observe() {} unobserve() {} disconnect() {} });
const bot: BotView = { id: "B", name: "Main", role: "main", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 1, problem: null, heads: ["claude"], job: null,
  subagentRows: [{ id: "w", title: "Trainer", status: "running", head: "claude", startedAt: 0, endedAt: null, unsettledAt: null, settled: false, prompt: "" }] };
beforeAll(async () => {
  document.body.innerHTML = '<main id="scroller"><div id="messages"></div></main><div id="composer-slot"></div>';
  await import("../../../Web/src/main");
});

it("opens the pane on a press of the line's button", () => {
  window.ccb.setState(chatState(bot, { botId: "B", messages: [], running: null, live: [], runs: [], heads: null }).state);
  const line = () => document.querySelector<HTMLElement>(".worker-waiting")!;
  const pane = document.querySelector<HTMLElement>(".ticket-panel")!;
  // Nothing answered yet (an older app never does): plain words, no button.
  expect(line().querySelector("button")).toBeNull();
  window.ccb.waitRows("B", [{ id: "w", kind: "worker", name: "Trainer", real: false, on: { type: "working", text: "" }, startedAt: 0 }]);
  expect(pane.classList.contains("folded")).toBe(true);
  const button = line().querySelector<HTMLButtonElement>("button.worker-waiting-open")!;
  expect(button.querySelector("svg")).toBeTruthy();
  button.click();
  expect(pane.classList.contains("folded")).toBe(false);
  expect(pane.textContent).toContain("Trainer");
});
