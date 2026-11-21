// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { messageElement } from "../../../Web/src/messages";
import type { MessageView } from "../../../Web/src/types";

// A long bot reply is read in the chat: it collapses behind an expand control when it is long, and every reply keeps
// its words whole in the page (collapsing is only CSS), so Find, selection and copy still see all of it.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

function message(overrides: Partial<MessageView>): MessageView {
  return {
    id: "m1", role: "bot", text: "", stamp: null, avatar: null,
    choices: null, chosen: null, answer: null, open: false, display: null,
    attachments: null, replyTo: null, replyPreview: null, openable: false,
    ...overrides,
  };
}
const section = (n: number) => `## 第 ${n} 節\n\n這一節說明第 ${n} 個發現，附上原因與下一步建議，讓使用者可以直接在對話裡讀完。\n\n| 項目 | 數值 |\n| --- | --- |\n| a | ${n} |\n`;
const long = Array.from({ length: 30 }, (_, i) => section(i + 1)).join("\n");

beforeEach(() => { document.body.innerHTML = ""; });

describe("long replies", () => {
  it("a long reply is collapsed with an expand control, and all its words stay in the page", () => {
    const row = messageElement(message({ text: long }), {});
    const wrap = row.querySelector<HTMLElement>(".long-reply");
    expect(wrap).not.toBeNull();
    expect(wrap!.classList.contains("collapsed")).toBe(true);
    expect(wrap!.querySelector(".markdown")!.textContent).toContain("第 30 節");
    expect(wrap!.querySelectorAll("table").length).toBe(30);
    const toggle = row.querySelector<HTMLButtonElement>(".long-reply-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("stays folded after the next frame when it was not measured (not in the page, or no height yet)", async () => {
    const row = messageElement(message({ id: "frame", text: long }), {});
    await new Promise((done) => requestAnimationFrame(() => done(null)));
    expect(row.querySelector(".long-reply")!.classList.contains("collapsed")).toBe(true);
    expect(row.querySelector<HTMLButtonElement>(".long-reply-toggle")!.hidden).toBe(false);
  });

  it("the control expands and collapses it, and the choice survives a redraw of the same message", () => {
    const row = messageElement(message({ text: long }), {});
    const toggle = row.querySelector<HTMLButtonElement>(".long-reply-toggle")!;
    toggle.click();
    expect(row.querySelector(".long-reply")!.classList.contains("collapsed")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const again = messageElement(message({ text: long }), {});
    expect(again.querySelector(".long-reply")!.classList.contains("collapsed")).toBe(false);
    again.querySelector<HTMLButtonElement>(".long-reply-toggle")!.click();
    expect(again.querySelector(".long-reply")!.classList.contains("collapsed")).toBe(true);
  });

  it("a short reply, a user's long text and a notice get no control", () => {
    expect(messageElement(message({ id: "s", text: "好了，三句話以內。" }), {}).querySelector(".long-reply-toggle")).toBeNull();
    expect(messageElement(message({ id: "u", role: "user", text: long }), {}).querySelector(".long-reply-toggle")).toBeNull();
    const notice = messageElement(message({ id: "n", role: "notice", text: long }), {});
    expect(notice.querySelector(".markdown")?.textContent).toContain("第 30 節");
    expect(notice.querySelector(".long-reply, .long-reply-toggle")).toBeNull();
  });

  it("a reply over the character limit on a single line is folded", () => {
    const row = messageElement(message({ id: "chars", text: "字".repeat(1_700) }), {});
    expect(row.querySelector(".long-reply.collapsed")).not.toBeNull();
  });

  it("a reply over the line limit but under the character limit is folded too", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行`).join("\n");
    expect(lines.length).toBeLessThan(1_600);
    expect(messageElement(message({ id: "lines", text: lines }), {}).querySelector(".long-reply.collapsed")).not.toBeNull();
  });

  it("a reply just under the limit is not collapsed", () => {
    const row = messageElement(message({ id: "edge", text: "字".repeat(1500) }), {});
    expect(row.querySelector(".long-reply-toggle")).toBeNull();
  });
});
