// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFoldPx, shouldFoldHeight } from "../../../Web/src/long-reply";
import { messageElement } from "../../../Web/src/messages";
import type { MessageView } from "../../../Web/src/types";

// A long bot reply is read in the chat: folding uses a deterministic 2× DOM height rule anchored on
// `--long-reply-fold` (`11rem`). Every reply keeps its words whole in the page (collapsing is CSS only),
// so Find, selection and copy still see all of it.
globalThis.ResizeObserver ??= class implements ResizeObserver { observe() {} unobserve() {} disconnect() {} };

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

const nextFrame = () => new Promise((done) => requestAnimationFrame(() => done(null)));

function setScrollHeight(el: Element, height: number): void {
  Object.defineProperty(el, "scrollHeight", { value: height, configurable: true });
}

beforeEach(() => {
  document.body.innerHTML = "";
  document.documentElement.style.removeProperty("--long-reply-fold");
  document.documentElement.style.removeProperty("font-size");
});

describe("shouldFoldHeight (2× DOM height rule)", () => {
  it("folds only when scrollHeight >= foldHeight * 2", () => {
    expect(shouldFoldHeight(352, 176)).toBe(true);
    expect(shouldFoldHeight(500, 176)).toBe(true);
    expect(shouldFoldHeight(351, 176)).toBe(false);
    expect(shouldFoldHeight(176, 176)).toBe(false);
  });

  it("fails closed for non-positive or non-finite heights", () => {
    expect(shouldFoldHeight(0, 176)).toBe(false);
    expect(shouldFoldHeight(-10, 176)).toBe(false);
    expect(shouldFoldHeight(400, 0)).toBe(false);
    expect(shouldFoldHeight(400, -176)).toBe(false);
    expect(shouldFoldHeight(Number.NaN, 176)).toBe(false);
    expect(shouldFoldHeight(Number.POSITIVE_INFINITY, 176)).toBe(false);
    expect(shouldFoldHeight(400, Number.NaN)).toBe(false);
  });

  it("resolves --long-reply-fold in rem, px, and em with 11rem fallback", () => {
    const el = document.createElement("div");
    document.body.append(el);
    expect(resolveFoldPx(el)).toBe(176); // 11rem * 16px default

    document.documentElement.style.setProperty("--long-reply-fold", "200px");
    expect(resolveFoldPx(el)).toBe(200);

    document.documentElement.style.setProperty("--long-reply-fold", "10rem");
    document.documentElement.style.fontSize = "14px";
    expect(resolveFoldPx(el)).toBe(140);

    document.documentElement.style.setProperty("--long-reply-fold", "10em");
    el.style.fontSize = "15px";
    expect(resolveFoldPx(el)).toBe(150);
  });
});

describe("long replies (DOM folding)", () => {
  it("folds a connected bot reply when scrollHeight reaches 2× fold height, keeping full text in DOM", async () => {
    const row = messageElement(message({ id: "tall-1", text: long }), {});
    document.body.append(row);
    const wrap = row.querySelector<HTMLElement>(".long-reply-wrap")!;
    setScrollHeight(wrap, 352); // exact 2× of default 11rem (176px)
    await nextFrame();

    expect(wrap.classList.contains("long-reply")).toBe(true);
    expect(wrap.classList.contains("collapsed")).toBe(true);
    expect(wrap.querySelector(".markdown")!.textContent).toContain("第 30 節");
    expect(wrap.querySelectorAll("table").length).toBe(30);
    const toggle = row.querySelector<HTMLButtonElement>(".long-reply-toggle")!;
    expect(toggle.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("does not fold when scrollHeight is just under 2× fold height or unmeasured/detached", async () => {
    const under = messageElement(message({ id: "under-1", text: long }), {});
    document.body.append(under);
    setScrollHeight(under.querySelector(".long-reply-wrap")!, 351);
    await nextFrame();
    expect(under.querySelector(".long-reply.collapsed")).toBeNull();
    expect(under.querySelector<HTMLButtonElement>(".long-reply-toggle")!.hidden).toBe(true);

    const detached = messageElement(message({ id: "detached-1", text: long }), {});
    setScrollHeight(detached.querySelector(".long-reply-wrap")!, 800);
    await nextFrame();
    expect(detached.querySelector(".long-reply.collapsed")).toBeNull();
    expect(detached.querySelector<HTMLButtonElement>(".long-reply-toggle")!.hidden).toBe(true);
  });

  it("expands and collapses on click, and preserves opened state across redraws of the same message", async () => {
    const row = messageElement(message({ id: "persist-1", text: long }), {});
    document.body.append(row);
    setScrollHeight(row.querySelector(".long-reply-wrap")!, 600);
    await nextFrame();

    const toggle = row.querySelector<HTMLButtonElement>(".long-reply-toggle")!;
    expect(row.querySelector(".long-reply")!.classList.contains("collapsed")).toBe(true);
    toggle.click();
    expect(row.querySelector(".long-reply")!.classList.contains("collapsed")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // Redraw of the same message stays expanded after measurement.
    const again = messageElement(message({ id: "persist-1", text: long }), {});
    document.body.append(again);
    setScrollHeight(again.querySelector(".long-reply-wrap")!, 600);
    await nextFrame();
    expect(again.querySelector(".long-reply")!.classList.contains("collapsed")).toBe(false);
    expect(again.querySelector<HTMLButtonElement>(".long-reply-toggle")!.hidden).toBe(false);
    expect(again.querySelector<HTMLButtonElement>(".long-reply-toggle")!.getAttribute("aria-expanded")).toBe("true");

    // User can collapse it again.
    again.querySelector<HTMLButtonElement>(".long-reply-toggle")!.click();
    expect(again.querySelector(".long-reply")!.classList.contains("collapsed")).toBe(true);
    expect(again.querySelector<HTMLButtonElement>(".long-reply-toggle")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("reads the fold height's style only for a reply with a measured height", async () => {
    const styles = vi.spyOn(window, "getComputedStyle");
    try {
      const unmeasured = messageElement(message({ id: "zero-1", text: long }), {});
      document.body.append(unmeasured);
      await nextFrame();
      expect(styles).not.toHaveBeenCalled();
      expect(unmeasured.querySelector(".long-reply")).toBeNull();
      expect(unmeasured.querySelector<HTMLButtonElement>(".long-reply-toggle")!.hidden).toBe(true);

      const measured = messageElement(message({ id: "zero-2", text: long }), {});
      document.body.append(measured);
      setScrollHeight(measured.querySelector(".long-reply-wrap")!, 352);
      await nextFrame();
      expect(styles).toHaveBeenCalled();
      expect(measured.querySelector(".long-reply.collapsed")).not.toBeNull();
    } finally { styles.mockRestore(); }
  });

  it("never folds user messages or notices", async () => {
    const userRow = messageElement(message({ id: "u1", role: "user", text: long }), {});
    document.body.append(userRow);
    const noticeRow = messageElement(message({ id: "n1", role: "notice", text: long }), {});
    document.body.append(noticeRow);
    await nextFrame();

    expect(userRow.querySelector(".long-reply-box, .long-reply, .long-reply-toggle")).toBeNull();
    expect(noticeRow.querySelector(".markdown")?.textContent).toContain("第 30 節");
    expect(noticeRow.querySelector(".long-reply-box, .long-reply, .long-reply-toggle")).toBeNull();
  });

  it("respects custom --long-reply-fold CSS property height", async () => {
    document.documentElement.style.setProperty("--long-reply-fold", "250px");
    const row = messageElement(message({ id: "custom-1", text: "內容" }), {});
    document.body.append(row);
    const wrap = row.querySelector<HTMLElement>(".long-reply-wrap")!;
    setScrollHeight(wrap, 499);
    await nextFrame();
    expect(wrap.classList.contains("collapsed")).toBe(false);

    const row2 = messageElement(message({ id: "custom-2", text: "內容" }), {});
    document.body.append(row2);
    const wrap2 = row2.querySelector<HTMLElement>(".long-reply-wrap")!;
    setScrollHeight(wrap2, 500);
    await nextFrame();
    expect(wrap2.classList.contains("collapsed")).toBe(true);
  });
});

// Folding changes the layout the height was measured in: in a capped notes board the scrollbar goes away and the text gets
// wider and shorter; in the Bubble style a folded reply's column gets wider. The decision must still settle.
describe("long replies (a height that depends on the fold)", () => {
  const Observer = globalThis.ResizeObserver;
  let resized: () => void = () => {};
  beforeEach(() => {
    globalThis.ResizeObserver = class implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) { resized = () => callback([], this); }
      observe() {} unobserve() {} disconnect() {}
    };
    return () => { globalThis.ResizeObserver = Observer; };
  });

  /** A reply 360px tall as first laid out and 340px once folded (the threshold is 352px). */
  async function nearThreshold(id: string) {
    const row = messageElement(message({ id, text: "一段很長的回覆。" }), {});
    document.body.append(row);
    const wrap = row.querySelector<HTMLElement>(".long-reply-wrap")!;
    const heights = { open: 360, folded: 340 };
    Object.defineProperty(wrap, "scrollHeight", {
      get: () => wrap.classList.contains("collapsed") ? heights.folded : heights.open, configurable: true,
    });
    await nextFrame();
    const toggle = row.querySelector<HTMLButtonElement>(".long-reply-toggle")!;
    const state = () => `${wrap.classList.contains("collapsed") ? "folded" : "open"}${toggle.hidden ? "" : "+toggle"}`;
    /** What the observer sees over `n` more size changes. */
    const settle = (n = 6) => Array.from({ length: n }, () => { resized(); return state(); });
    return { row, wrap, toggle, heights, settle };
  }

  it("stays folded when folding itself makes the reply measure short", async () => {
    const { settle } = await nearThreshold("loop-1");
    expect(settle()).toEqual(Array(6).fill("folded+toggle"));
  });

  it("keeps the user's expand and collapse, and the toggle, near the threshold", async () => {
    const { toggle, heights, settle } = await nearThreshold("loop-2");
    heights.open = 340; // the open layout, under the threshold
    toggle.click();
    expect(settle()).toEqual(Array(6).fill("open+toggle"));
    toggle.click();
    expect(settle()).toEqual(Array(6).fill("folded+toggle"));
  });

  it("takes the folded height to shrink from, not the open one, also after the user collapses it", async () => {
    const { toggle, heights, settle } = await nearThreshold("loop-3");
    heights.open = 200; // never read: it is folded
    expect(settle(2)).toEqual(["folded+toggle", "folded+toggle"]);
    heights.open = 500;
    toggle.click();
    expect(settle(2)).toEqual(["open+toggle", "open+toggle"]);
    toggle.click();
    expect(settle()).toEqual(Array(6).fill("folded+toggle"));
  });

  it("unfolds once when a wider window makes it shorter, then settles folded again if it still measures tall", async () => {
    const { heights, settle } = await nearThreshold("loop-6");
    heights.folded = 300;
    expect(settle()).toEqual(["open", ...Array(5).fill("folded+toggle")]);
  });

  it("stays folded with its button when late content grows and shrinks back", async () => {
    const { heights, settle } = await nearThreshold("loop-7");
    heights.folded = 600;
    expect(settle(2)).toEqual(["folded+toggle", "folded+toggle"]);
    heights.folded = 340;
    expect(settle(2)).toEqual(["folded+toggle", "folded+toggle"]);
  });

  it("unfolds, with no button, when its content shrinks under the same text (a chart drawn over its source)", async () => {
    const { wrap, heights, settle } = await nearThreshold("loop-4");
    const text = wrap.textContent;
    heights.open = heights.folded = 180;
    expect(settle(2)).toEqual(["open", "open"]);
    expect(wrap.textContent).toBe(text);
    expect(wrap.classList.contains("long-reply")).toBe(false);
  });

  it("stays folded while the text grows", async () => {
    const { wrap, settle } = await nearThreshold("loop-5");
    wrap.querySelector(".markdown")!.append("又多了一句。");
    expect(settle()).toEqual(Array(6).fill("folded+toggle"));
  });
});
