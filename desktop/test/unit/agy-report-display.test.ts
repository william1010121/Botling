// @vitest-environment jsdom
import { expect, it } from "vitest";
import { messageElement } from "../../../Web/src/messages";
import type { MessageView } from "../../../Web/src/types";
import { reportTag } from "../../src/core/worker-core/report";

const report = "**R5 完成**\n\n| 模型 | 答對 |\n|---|---|\n| R5 | 796（+5） |\n\n**Files touched**\n\n- `result.json`\n- `<example/>`";
const packet = reportTag({ id: "11111111-aaaa-bbbb-cccc-111111111111", engine: "codex", run: 1, status: "done", text: report }, "checkpoint");
const echo = "user\n<USER_REQUEST>\n" + packet + "\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-04T01:55:29+08:00.\n</ADDITIONAL_METADATA>";

function draw(text: string, overrides: Partial<MessageView> = {}) {
  return messageElement({
    id: "report", role: "bot", sourceEngine: "agy", text, stamp: null, avatar: null,
    choices: null, chosen: null, answer: null, open: false, attachments: null,
    replyTo: null, replyPreview: null, openable: false, ...overrides,
  }, {}).querySelector(".markdown");
}

it("renders the worker report as ordinary Markdown in a saved Antigravity reply", () => {
  expect(draw(echo)?.innerHTML).toBe(draw(report)?.innerHTML);
  expect(draw(echo)?.querySelector("table")?.textContent).toContain("796（+5）");
});

it("shows only report text while the checkpoint instruction streams in", () => {
  expect(draw(echo.slice(0, echo.indexOf("app_task_checkpoint") + 8), { streaming: true })?.innerHTML).toBe(draw(report)?.innerHTML);
});

it("keeps complete examples in fences, inline tag references, and other engines' words", () => {
  expect(draw("```xml\n" + echo + "\n```")?.querySelector("code")?.textContent).toContain(echo);
  expect(draw("Use `<USER_REQUEST>`")?.textContent).toContain("<USER_REQUEST>");
  expect(draw(echo, { sourceEngine: "codex" })?.textContent).toContain("app_task_checkpoint");
});
