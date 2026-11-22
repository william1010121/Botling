// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sent } from "../src/bridge";
import { canInjectCharts, resetChartOverlayState } from "../src/chart-overlays";
import { frameBuilt } from "../src/components";
import { setLanguage } from "../src/i18n";
import { readChatCss } from "./helpers/chat-css";
import { messageElement } from "../src/messages";
import type { ChatState, ComponentInfo, DisplayView, MessageView } from "../src/types";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const info = (template = "<p>chart</p>"): ComponentInfo => ({
  template, version: 0, working: false, updated: false, hasPrevious: false,
});
const components: Record<string, ComponentInfo> = {
  "inline-chart": info("<div id='c'></div>"),
};

const longNumericText = "Quarterly revenue grew steadily across all regions in 2026: Q1 reached $12.4M, Q2 reached $14.8M, Q3 reached $16.2M, and Q4 reached $19.5M.";

function message(overrides: Partial<MessageView> = {}): MessageView {
  return {
    id: "m1", role: "bot", text: longNumericText, stamp: null, avatar: null,
    choices: null, chosen: null, answer: null, open: false, display: null,
    attachments: null, replyTo: null, replyPreview: null, openable: false,
    ...overrides,
  };
}

function chartDisplay(overrides: Partial<DisplayView> = {}): DisplayView {
  return {
    id: "ch-1",
    name: "inline-chart",
    data: JSON.stringify({ kind: "bars", title: "Revenue", items: [{ label: "Q1", value: 12.4 }, { label: "Q2", value: 14.8 }] }),
    at: null,
    ...overrides,
  };
}

function state(messages: MessageView[], overrides: Partial<ChatState> = {}): ChatState {
  return {
    botID: "b-charts", botName: "Bot", messages, working: false, avatar: "", placeholder: "",
    replyingTo: null, pendingFiles: [], components, ...overrides,
  };
}

beforeAll(async () => {
  document.body.innerHTML = `<main id="scroller"><div id="messages"></div></main><div id="composer-slot"></div>`;
  await import("../src/main");
});

beforeEach(() => {
  sent.length = 0;
  resetChartOverlayState();
  setLanguage("en");
});

describe("chart overlay button eligibility & states", () => {
  it("shows the icon-only chart button only on eligible done bot replies (or any reply with chartOverlay)", () => {
    expect(canInjectCharts(message())).toBe(true);
    expect(canInjectCharts(message({ role: "user" }))).toBe(false);
    expect(canInjectCharts(message({ role: "notice" }))).toBe(false);
    expect(canInjectCharts(message({ text: "Short 123" }))).toBe(false);
    expect(canInjectCharts(message({ text: "A very long reply without any digits at all so there is nothing quantitative to visualize here whatsoever." }))).toBe(false);
    expect(canInjectCharts(message({ queued: true }))).toBe(false);
    expect(canInjectCharts(message({ interrupted: true }))).toBe(false);
    // Any bot reply carrying chartOverlay stays eligible even when short or interrupted.
    expect(canInjectCharts(message({ text: "Short", interrupted: true, chartOverlay: { status: "empty", charts: [] } }))).toBe(true);

    const eligibleRow = messageElement(message(), components);
    const btn = eligibleRow.querySelector<HTMLButtonElement>(".message-actions .chart-inject-button");
    expect(btn).not.toBeNull();
    expect(btn!.querySelector("svg")).not.toBeNull();
    expect(btn!.textContent).toBe("");
    // Competing regather button is removed from primary hover bar.
    expect(eligibleRow.querySelector(".regather-button")).toBeNull();

    const shortRow = messageElement(message({ text: "Hi 42" }), components);
    expect(shortRow.querySelector(".chart-inject-button")).toBeNull();
  });

  it("handles idle, loading, empty, and failed states (+ retry with force:true & dismiss)", () => {
    // idle -> posts injectCharts
    const idleRow = messageElement(message({ id: "s-idle" }), components);
    idleRow.querySelector<HTMLButtonElement>(".chart-inject-button")!.click();
    expect(sent).toEqual([{ type: "injectCharts", messageID: "s-idle" }]);
    sent.length = 0;

    // loading -> spinner, disabled, aria-busy="true", inline status strip
    const loadingRow = messageElement(message({ id: "s-load", chartOverlay: { status: "loading", charts: [] } }), components);
    const loadBtn = loadingRow.querySelector<HTMLButtonElement>(".chart-inject-button")!;
    expect(loadBtn.disabled).toBe(true);
    expect(loadBtn.getAttribute("aria-busy")).toBe("true");
    expect(loadBtn.classList.contains("loading")).toBe(true);
    expect(loadingRow.querySelector(".chart-overlay-status.loading")?.textContent).toContain("Generating charts");
    loadBtn.click();
    expect(sent).toEqual([]);

    // empty -> dismissible status strip (and Zh-Hant copy)
    setLanguage("zh-Hant");
    const emptyRow = messageElement(message({ id: "s-empty", chartOverlay: { status: "empty", charts: [] } }), components);
    expect(emptyRow.querySelector(".chart-overlay-status.empty")?.textContent).toContain("這則回覆沒有適合視覺化的數據");
    emptyRow.querySelector<HTMLButtonElement>(".chart-status-dismiss")!.click();
    expect(emptyRow.querySelector(".chart-overlay-status.empty")).toBeNull();
    // Redraw keeps it dismissed until user re-triggers
    expect(messageElement(message({ id: "s-empty", chartOverlay: { status: "empty", charts: [] } }), components).querySelector(".chart-overlay-status.empty")).toBeNull();
    // Clicking chart button in empty state re-triggers injectCharts
    emptyRow.querySelector<HTMLButtonElement>(".chart-inject-button")!.click();
    expect(sent).toEqual([{ type: "injectCharts", messageID: "s-empty" }]);
    sent.length = 0;

    // failed -> Retry posts force:true, dismiss hides strip
    setLanguage("en");
    const failRow = messageElement(message({ id: "s-fail", chartOverlay: { status: "failed", error: "Rate limited", charts: [] } }), components);
    expect(failRow.querySelector(".chart-overlay-status.failed")?.textContent).toContain("Rate limited");
    failRow.querySelector<HTMLButtonElement>(".chart-status-retry")!.click();
    expect(sent).toEqual([{ type: "injectCharts", messageID: "s-fail", force: true }]);
    sent.length = 0;
    failRow.querySelector<HTMLButtonElement>(".chart-status-dismiss")!.click();
    expect(failRow.querySelector(".chart-overlay-status.failed")).toBeNull();
    // Clicking main button in failed state posts injectCharts
    failRow.querySelector<HTMLButtonElement>(".chart-inject-button")!.click();
    expect(sent).toEqual([{ type: "injectCharts", messageID: "s-fail" }]);
  });

  it("handles ready state: active button toggles local hide/show without mutating message.text, and clear posts clear:true", () => {
    const originalText = longNumericText;
    const msg = message({
      id: "s-ready",
      text: originalText,
      chartOverlay: { status: "ready", charts: [chartDisplay({ id: "c1", at: originalText.length })] },
    });
    const row = messageElement(msg, components);
    const btn = row.querySelector<HTMLButtonElement>(".chart-inject-button")!;
    const slot = row.querySelector<HTMLElement>(".chart-overlay-slot")!;
    const bubble = row.querySelector<HTMLElement>(".bubble")!;

    expect(btn.classList.contains("active")).toBe(true);
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(slot.hidden).toBe(false);
    expect(msg.text).toBe(originalText);

    // Toggle hide locally (no bridge action posted)
    btn.click();
    expect(sent).toEqual([]);
    expect(btn.classList.contains("active")).toBe(false);
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(slot.hidden).toBe(true);
    expect(bubble.classList.contains("charts-hidden")).toBe(true);
    expect(msg.text).toBe(originalText);

    // Toggle show again
    btn.click();
    expect(sent).toEqual([]);
    expect(btn.classList.contains("active")).toBe(true);
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(slot.hidden).toBe(false);
    expect(bubble.classList.contains("charts-hidden")).toBe(false);

    // Clear button in overlay bar posts clear:true
    row.querySelector<HTMLButtonElement>(".chart-overlay-clear")!.click();
    expect(sent).toEqual([{ type: "injectCharts", messageID: "s-ready", clear: true }]);
  });
});

describe("in-place at interleaving, table collapse vs prose preservation, and auto-expand", () => {
  it("interleaves charts at UTF-16 offsets without mutating message.text", () => {
    const part1 = "First section reports Q1 sales of $12.4M and Q2 sales of $14.8M across North America.";
    const part2 = "\n\nSecond section reports Q3 sales of $16.2M and Q4 sales of $19.5M across Europe.";
    const full = part1 + part2;
    const msg = message({
      id: "m-at",
      text: full,
      chartOverlay: {
        status: "ready",
        charts: [
          chartDisplay({ id: "c1", at: part1.length }),
          chartDisplay({ id: "c2", at: full.length }),
        ],
      },
    });
    const row = messageElement(msg, components);
    expect(msg.text).toBe(full);
    const children = [...row.querySelector<HTMLElement>(".bubble")!.children];
    expect(children.map((el) => el.className)).toEqual([
      "long-reply-box",
      "chart-overlay-slot wide-part figure",
      "long-reply-box",
      "chart-overlay-slot wide-part figure",
    ]);
    expect(children[0]!.textContent).toContain("First section");
    expect(children[2]!.textContent).toContain("Second section");
    // User-triggered overlay frames are built eagerly (lazy = false)
    const frames = [...row.querySelectorAll<HTMLIFrameElement>("iframe.component-frame")];
    expect(frames).toHaveLength(2);
    expect(frames.every((frame) => frameBuilt(frame) && !!frame.srcdoc)).toBe(true);
  });

  it("collapses an immediately preceding Markdown table and toggles it via pill, while NEVER hiding prose paragraphs", () => {
    const introAndTable = [
      "Revenue summary for the first half of 2026 across both regions:",
      "",
      "| Quarter | North America | Europe | APAC |",
      "| --- | --- | --- | --- |",
      "| Q1 | 12.4 | 8.1 | 6.2 |",
      "| Q2 | 14.8 | 9.3 | 7.4 |",
      "| Q3 | 16.2 | 10.5 | 8.9 |",
    ].join("\n");
    const proseAfter = "\n\nNarrative conclusion explaining why Q2 outperformed Q1 by 19.4% with zero table right before the second chart.";
    const full = introAndTable + proseAfter;
    const msg = message({
      id: "m-table",
      text: full,
      chartOverlay: {
        status: "ready",
        charts: [
          chartDisplay({ id: "t-chart", at: introAndTable.length }),
          chartDisplay({ id: "p-chart", at: full.length }),
        ],
      },
    });
    const row = messageElement(msg, components);
    const tableCard = row.querySelector<HTMLElement>(".md-table-card")!;
    const slots = [...row.querySelectorAll<HTMLElement>(".chart-overlay-slot")];
    expect(tableCard).not.toBeNull();
    // Table immediately before chart 1 is collapsed; prose paragraph above it is NOT collapsed
    expect(tableCard.classList.contains("md-source-collapsed")).toBe(true);
    const paragraphs = [...row.querySelectorAll<HTMLElement>(".markdown p")];
    expect(paragraphs.length).toBeGreaterThanOrEqual(2);
    expect(paragraphs.every((p) => !p.classList.contains("md-source-collapsed"))).toBe(true);

    // First slot has pill toggle; second slot (after prose) has no pill toggle
    const toggle = slots[0]!.querySelector<HTMLButtonElement>(".chart-table-toggle")!;
    expect(toggle).not.toBeNull();
    expect(toggle.textContent).toBe("Show table");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(slots[1]!.querySelector(".chart-table-toggle")).toBeNull();

    // Clicking pill restores the table; clicking again re-collapses it
    toggle.click();
    expect(tableCard.classList.contains("md-source-collapsed")).toBe(false);
    expect(toggle.textContent).toBe("Hide table");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    expect(tableCard.classList.contains("md-source-collapsed")).toBe(true);
    expect(toggle.textContent).toBe("Show table");

    // Hiding all charts locally restores the raw table too; showing charts re-collapses it
    const mainBtn = row.querySelector<HTMLButtonElement>(".chart-inject-button")!;
    mainBtn.click();
    expect(tableCard.classList.contains("md-source-collapsed")).toBe(false);
    mainBtn.click();
    expect(tableCard.classList.contains("md-source-collapsed")).toBe(true);

    // A small 2-row table stays a raw .table-scroll (not .md-table-card) and is also collapsed with a pill toggle
    const smallTable = "Short table before chart with enough words to exceed the minimum length threshold for 2026:\n\n| K | V |\n| --- | --- |\n| A | 1 |\n| B | 2 |";
    const smallRow = messageElement(message({
      id: "m-table-small",
      text: smallTable,
      chartOverlay: { status: "ready", charts: [chartDisplay({ id: "s-chart", at: smallTable.length })] },
    }), components);
    const rawScroll = smallRow.querySelector<HTMLElement>(".table-scroll")!;
    expect(rawScroll).not.toBeNull();
    expect(rawScroll.classList.contains("md-source-collapsed")).toBe(true);
    expect(smallRow.querySelector(".chart-table-toggle")).not.toBeNull();
  });

  it("auto-expands folded long-reply pieces when ready charts are embedded so charts and text are not clipped", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
    try {
      const msg = message({
        id: "m-long",
        text: longNumericText,
        chartOverlay: { status: "ready", charts: [chartDisplay({ id: "c1", at: longNumericText.length })] },
      });
      const row = messageElement(msg, components);
      document.body.append(row);
      const wrap = row.querySelector<HTMLElement>(".long-reply-wrap")!;
      Object.defineProperty(wrap, "scrollHeight", { value: 600, configurable: true });
      while (rafQueue.length) rafQueue.shift()!(0);
      expect(wrap.classList.contains("long-reply")).toBe(true);
      expect(wrap.classList.contains("collapsed")).toBe(false);
    } finally {
      window.requestAnimationFrame = origRaf;
    }
  });

  describe("long-reply toggle with embedded charts", () => {
    const table = ["Phase table for the first half of 2026:", "", "| Stage | What | Days |", "| --- | --- | --- |", "| S1 | core | 1.5 |", "| S2 | paging | 1 |", "| S3 | slash | 0.5 |", "| S4 | retry | 0.5 |"].join("\n");
    const full = `${table}\n\nTotal is 3.5 days.`;
    // jsdom has no layout: make every wrap tall, and run the queued measure callbacks.
    const draw = (msg: MessageView) => {
      const rafQueue: FrameRequestCallback[] = [];
      const origRaf = window.requestAnimationFrame;
      window.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
      try {
        const row = messageElement(msg, components);
        document.body.append(row);
        for (const wrap of row.querySelectorAll<HTMLElement>(".long-reply-wrap")) Object.defineProperty(wrap, "scrollHeight", { value: 600, configurable: true });
        while (rafQueue.length) rafQueue.shift()!(0);
        return row;
      } finally {
        window.requestAnimationFrame = origRaf;
      }
    };
    // The stylesheet the page ships, in the document: the toggle's display and the clip are what the user sees.
    const withChatCss = () => {
      const style = document.createElement("style");
      style.textContent = readChatCss().replace(/^@import[^\n]*\n/, "");
      document.head.append(style);
      return style;
    };
    const shown = (el: HTMLElement) => getComputedStyle(el).display !== "none";
    const charted = (id: string) => message({
      id, text: full,
      chartOverlay: { status: "ready", charts: [chartDisplay({ id: "c1", at: table.length })] },
    });

    it("shows no fold toggle between the table and the chart, now or on a redraw", () => {
      const style = withChatCss();
      try {
        const first = draw(charted("m-fold-1"));
        const toggles = [...first.querySelectorAll<HTMLElement>(".long-reply-toggle")];
        expect(toggles.length).toBeGreaterThan(0);
        expect(toggles.some(shown)).toBe(false);
        // A redraw of the same message (the force-open was used up on the first render): still none.
        const again = draw(charted("m-fold-1"));
        expect([...again.querySelectorAll<HTMLElement>(".long-reply-toggle")].some(shown)).toBe(false);
        expect(again.querySelector(".long-reply.collapsed")).toBeNull();
      } finally { style.remove(); }
    });

    it("gives the toggle back (and keeps pieces readable) when the charts are hidden", () => {
      const style = withChatCss();
      try {
        const row = draw(charted("m-fold-2"));
        const bubble = row.querySelector<HTMLElement>(".bubble")!;
        const toggles = () => [...row.querySelectorAll<HTMLElement>(".long-reply-toggle")];
        expect(toggles().some(shown)).toBe(false);
        row.querySelector<HTMLButtonElement>(".chart-inject-button")!.click();
        expect(bubble.classList.contains("charts-hidden")).toBe(true);
        // Charts hidden: the reply is a plain long reply again, with its toggle (open, so it says collapse).
        expect(toggles().every(shown)).toBe(true);
        expect(toggles().every((toggle) => toggle.textContent === "Collapse")).toBe(true);
        // A user who collapses it while charts are hidden, then shows the charts: no clip, no toggle.
        toggles()[0]!.click();
        const folded = row.querySelector<HTMLElement>(".long-reply.collapsed")!;
        expect(folded).not.toBeNull();
        // Charts hidden: the fold clips again, so the clip rule for shown charts must not reach it.
        expect(getComputedStyle(folded).maxHeight).toBe("var(--long-reply-fold)");
        expect(getComputedStyle(folded).overflow).toBe("hidden");
        row.querySelector<HTMLButtonElement>(".chart-inject-button")!.click();
        expect(bubble.classList.contains("charts-hidden")).toBe(false);
        expect(toggles().some(shown)).toBe(false);
        const wrap = row.querySelector<HTMLElement>(".long-reply.collapsed")!;
        expect(getComputedStyle(wrap).maxHeight).not.toBe("var(--long-reply-fold)");
        expect(getComputedStyle(wrap).overflow).not.toBe("hidden");
      } finally { style.remove(); }
    });

    it("hides the fade under a folded piece only while the charts are shown (the ::after rule, which jsdom cannot compute)", () => {
      const style = withChatCss();
      try {
        // Read the rule from the stylesheet in the document when jsdom parsed it, else from the CSS text itself.
        const selectors: { selector: string; display: string }[] = [];
        for (const rule of [...(style.sheet?.cssRules ?? [])]) {
          const styleRule = rule as CSSStyleRule;
          if (styleRule.selectorText?.includes(".long-reply.collapsed::after") && styleRule.selectorText.includes(":has(.chart-overlay-slot)")) {
            selectors.push({ selector: styleRule.selectorText, display: styleRule.style.display });
          }
        }
        if (!selectors.length) {
          const css = readChatCss();
          const match = [...css.matchAll(/^([^{}\n]*:has\(\.chart-overlay-slot\)[^{}\n]*\.long-reply\.collapsed::after)\s*\{([^}]*)\}/gm)];
          for (const [, selector, body] of match) selectors.push({ selector: selector!, display: /(^|;|\s)display:\s*none\b/.test(body!) ? "none" : "" });
        }
        expect(selectors).toHaveLength(1);
        expect(selectors[0]!.selector.trim()).toBe(".bubble:not(.charts-hidden):has(.chart-overlay-slot) .long-reply.collapsed::after");
        expect(selectors[0]!.display).toBe("none");
      } finally { style.remove(); }
    });

    it("leaves a long reply without charts exactly as before: toggle under the folded piece, expand and collapse, state kept", () => {
      const style = withChatCss();
      try {
        const plain = message({ id: "m-fold-plain", text: full });
        const row = draw(plain);
        const wrap = row.querySelector<HTMLElement>(".long-reply-wrap")!;
        const toggle = row.querySelector<HTMLButtonElement>(".long-reply-toggle")!;
        expect(wrap.classList.contains("collapsed")).toBe(true);
        expect(shown(toggle)).toBe(true);
        expect(toggle.textContent).toBe("Show the full reply");
        toggle.click();
        expect(wrap.classList.contains("collapsed")).toBe(false);
        expect(toggle.textContent).toBe("Collapse");
        expect(shown(toggle)).toBe(true);
        // Redrawn: the opened piece stays open and keeps its toggle.
        const again = draw(plain);
        expect(again.querySelector(".long-reply-wrap")!.classList.contains("collapsed")).toBe(false);
        expect(shown(again.querySelector<HTMLElement>(".long-reply-toggle")!)).toBe(true);
        again.querySelector<HTMLButtonElement>(".long-reply-toggle")!.click();
        expect(again.querySelector(".long-reply-wrap")!.classList.contains("collapsed")).toBe(true);
      } finally { style.remove(); }
    });
  });

  it("keeps prototype-key component names safe (CS-01) and renders legacy workerCards displays read-only without worker-card chrome", () => {
    const protoRow = messageElement(message({
      id: "m-proto",
      chartOverlay: { status: "ready", charts: [chartDisplay({ id: "p1", name: "constructor", at: longNumericText.length })] },
    }), components);
    expect(protoRow.querySelector(".unknown-component")).not.toBeNull();

    const legacyRow = messageElement(message({
      id: "m-legacy",
      workerCards: [{
        id: "old-card", title: "Old Card", status: "done", run: 1, taskId: "T1", at: null, text: "notes",
        displays: [{ name: "inline-chart", data: "{\"a\":1}", at: null }],
      }],
    }), components);
    expect(legacyRow.querySelector(".worker-card, .worker-card-tools, .worker-card-redo, .worker-card-reply")).toBeNull();
    expect(legacyRow.querySelectorAll("iframe.component-frame")).toHaveLength(1);
  });
});

describe("keepFrames iframe preservation across redraws", () => {
  it("preserves overlay chart iframe elements across state redraws with zero reload and updates when components change", () => {
    const overlay = { status: "ready" as const, charts: [chartDisplay({ id: "keep-1", at: longNumericText.length })] };
    window.ccb.setState(state([message({ id: "k-1", reactionEnabled: true, chartOverlay: overlay })], { botID: "chart-keep-1" }));
    const firstFrame = document.querySelector<HTMLIFrameElement>("#messages .chart-overlay-slot iframe.component-frame")!;
    expect(firstFrame).not.toBeNull();
    expect(frameBuilt(firstFrame)).toBe(true);

    // Redraw same message with an added reaction: exact iframe element must be kept (zero flicker)
    window.ccb.setState(state([message({
      id: "k-1",
      chartOverlay: overlay,
      reactionEnabled: true,
      reactions: [{ emoji: "👍", actors: ["You"], own: true }],
    })], { botID: "chart-keep-1" }));
    const secondFrame = document.querySelector<HTMLIFrameElement>("#messages .chart-overlay-slot iframe.component-frame")!;
    expect(secondFrame).toBe(firstFrame);

    // Updating the inline-chart component version marks the message dirty via componentsMark
    const nextComponents = { ...components, "inline-chart": { ...components["inline-chart"]!, version: 2, template: "<div id='v2'></div>" } };
    window.ccb.setState(state([message({ id: "k-1", chartOverlay: overlay })], { botID: "chart-keep-1", components: nextComponents }));
    const frames = [...document.querySelectorAll<HTMLIFrameElement>("#messages .chart-overlay-slot iframe.component-frame")];
    // drawBehind stages the new incoming frame behind the existing frame (or swaps it) with the new v2 template
    expect(frames.some((frame) => frame.srcdoc.includes("v2"))).toBe(true);
  });
});
