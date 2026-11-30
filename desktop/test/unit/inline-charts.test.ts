// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messageElement } from "../../../Web/src/messages";
import { renderMarkdown } from "../../../Web/src/markdown";
import * as charts from "../../../Web/src/plotly-chart";
import { inlineVisualFrame } from "../../../Web/src/inline-visual-frame";
import { parseReportBlock } from "../../../Web/src/report-block";
import type { MessageView } from "../../../Web/src/types";
import { Command, RENDERER_COMMANDS } from "../../src/contract";
import { ComponentsContext, displayView } from "../../src/core/components/service";
import { messageView } from "../../src/core/bot/view-functions";
import { FileBotStore } from "../../src/core/store/bot-store";
import { chatState, slashLists } from "../../src/renderer/payload";
import { desktop, tempDir } from "../helpers";

const bar = { type: "bar", x: ["A", "B"], y: [3, 7] };
const source = JSON.stringify({ data: [bar], layout: { title: { text: "Counts", subtitle: { text: "By group" } } } });
const fence = (body: string, close = true) => "```plotly\n" + body + (close ? "\n```" : "");
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><text fill="#1c1c1f">7</text></svg>';
const imageUrl = (raw: string) => "data:image/svg+xml," + encodeURIComponent(raw);
function reply(text: string, streaming = false): HTMLElement {
  const view: MessageView = {
    id: "r", role: "bot", text, streaming, stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false,
    attachments: null, replyTo: null, replyPreview: null, openable: false,
  };
  const row = messageElement(view, {});
  document.body.append(row);
  return row;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("inline plotly Markdown", () => {
  it("holds a complete figure until the fence closes, including longer fences and nested quotes", async () => {
    const render = vi.spyOn(charts, "renderPlot").mockResolvedValue(svg);
    Object.defineProperty(HTMLImageElement.prototype, "decode", { value: () => Promise.resolve(), configurable: true });
    expect(reply(fence(source, false), true).querySelector('[data-plot-state="pending"]')).not.toBeNull();
    expect(render).not.toHaveBeenCalled();
    expect(reply(fence(source, false)).querySelector(".md-plot-source")?.textContent).toBe(source);
    expect(renderMarkdown("````plotly\n{}\n```")).toContain('data-closed="0"');
    expect(renderMarkdown("```plotly\n    ```")).toContain('data-closed="0"');
    const quote = reply(fence(source).split("\n").map(line => "> " + line).join("\n"), true);
    await vi.waitFor(() => expect(quote.querySelector('[data-plot-state="ready"] img.plot-svg')?.getAttribute("alt")).toBe("Counts"));
    expect(quote.querySelector(".md-plot-subtitle")?.textContent).toBe("By group");
    expect(quote.querySelector(".md-plot-expand")).not.toBeNull();
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("keeps invalid or failed chart data and following prose as text", async () => {
    const render = vi.spyOn(charts, "renderPlot").mockRejectedValue(new Error("render failed"));
    const invalid = "<img src=x onerror=alert(1)>";
    const row = reply(`Before\n\n${fence(invalid)}\n\n${fence(source)}\n\nAfter`);
    await vi.waitFor(() => expect([...row.querySelectorAll(".md-plot-source")].map(el => el.textContent)).toEqual([invalid, source]));
    expect(row.querySelector(".md-plot-card img")).toBeNull();
    expect(row.textContent).toContain("After");
    expect(render).toHaveBeenCalledTimes(1);
    expect(row.querySelector('[aria-busy="true"]')).toBeNull();
  });
});

describe("inline chart guards", () => {
  it.each([
    ["prototype", '{"data":[{"type":"bar","marker":{"__proto__":{}}}],"layout":{}}'],
    ["constructor", '{"data":[{"type":"bar","constructor":{}}],"layout":{}}'],
    ["prototype key", '{"data":[{"type":"bar","prototype":{}}],"layout":{}}'],
    ["unsupported trace", JSON.stringify({ data: [{ ...bar, type: "scattermap" }], layout: {} })],
    ["image layers", JSON.stringify({ data: [bar], layout: { images: [{ source: "https://example.invalid/asset" }] } })],
    ["frames", JSON.stringify({ data: [bar], layout: {}, frames: [] })],
    ["update menus", JSON.stringify({ data: [bar], layout: { updatemenus: [] } })],
    ["dimensions", JSON.stringify({ data: [bar], layout: { width: 1601 } })],
    ["trace count", JSON.stringify({ data: Array.from({ length: 13 }, () => bar), layout: {} })],
  ])("rejects %s", (_label, json) => {
    expect(charts.parsePlot(json).ok).toBe(false);
  });

  it("counts figure size in UTF-8 bytes and accepts the exact limit", () => {
    const fixture = JSON.stringify({ data: [bar], layout: { title: { text: "臺".repeat(43_000) } } });
    const largest = fixture.padEnd(fixture.length + 128 * 1024 - Buffer.byteLength(fixture), " ");
    expect(Buffer.byteLength(largest)).toBe(128 * 1024);
    expect(charts.parsePlot(largest).ok).toBe(true);
    expect(charts.parsePlot(largest + " ").ok).toBe(false);
  });

  it("accepts only bounded SVG output and strips active content and external references", () => {
    const unsafe = '<svg xmlns="http://www.w3.org/2000/svg" onload="bad()"><script>bad()</script><image href="https://example.invalid/x"/><use href="https://example.invalid/y"/><path style="fill:url(https://example.invalid/z)"/><text fill="#1c1c1f">real label</text></svg>';
    const clean = charts.prepareChartImage(imageUrl(unsafe));
    expect(clean).toContain('fill="var(--text)">real label');
    expect(clean).not.toMatch(/bad\(|onload|<image|example\.invalid/);
    expect(() => charts.prepareChartImage("data:image/png+xml," + encodeURIComponent(svg))).toThrow();
    expect(() => charts.prepareChartImage(imageUrl(svg) + " ".repeat(512 * 1024))).toThrow();
  });
});

function historicalTemplates(): void {
  vi.stubGlobal("__HISTORICAL_INLINE_TEMPLATES__", Object.fromEntries(["inline-chart", "inline-report-block"].map(name =>
    [name, readFileSync(join(desktop, "builtin-plugins/botling.cards/history", name + ".html"), "utf8")])));
}

it.each([
  ["inline-chart", '{"kind":"bars","title":"Historical example","items":[{"label":"A","value":3}]}'],
  ["inline-report-block", '{"type":"kpi","title":"Historical example","items":[{"label":"Done","value":7}]}'],
])("draws historical <show> display %s with an empty component library", (name, data) => {
  historicalTemplates();
  const record = {
    id: "ABCDEFAB-0000-4000-8000-000000000001", role: "bot" as const, date: 800_000_000, text: "",
    displays: [{ name, data, at: 0 }],
  };
  const context = new ComponentsContext(tempDir("historical-display"), () => []);
  const view = messageView(record, undefined, undefined,
    record.displays.map(display => displayView(context, display, "stored", "bot", context.root)));
  const state = chatState(fixtureBot("/tmp"), { botId: "b", running: null, live: [], messages: [view] }).state;
  const row = messageElement(state.messages[0]!, {});
  document.body.append(row);
  expect(row.querySelector("iframe")?.srcdoc).toContain("Historical example");
  expect(row.querySelector(".unknown-component")).toBeNull();
  expect(slashLists(fixtureBot("/tmp"), [name, "網頁預覽卡片"]).slashComponents).toEqual(["網頁預覽卡片"]);
});

const fixtureBot = (folder: string) => ({
  id: "b", name: "Bot", role: "main" as const, avatar: "circle" as const, folder, heads: ["claude" as const],
  phase: "awake" as const, working: false, approvals: 0, unread: 0, subagents: 0, problem: null, job: null, subagentRows: [],
});

describe("report block guards", () => {
  it.each([
    '{"type":"image","src":"https://example.invalid/image"}',
    '{"type":"kpi","items":[],"__proto__":{}}',
    '{"type":"kpi","items":[{"constructor":{}}]}',
    '{"type":"kpi","items":[{"prototype":{}}]}',
    '{"output":"{\"type\":\"image\"}"}',
    JSON.stringify({ type: "table", rows: Array.from({ length: 201 }, () => ["x"]) }),
    '{"type":"callout","text":"' + "臺".repeat(44_000) + '"}',
    '[{"type":"kpi"}]',
  ])("holds offline typed, bounded input", (source) => {
    expect(parseReportBlock(source).ok).toBe(false);
  });

  it("accepts inline KPI data and keeps a streamed fence pending until it closes", () => {
    const source = '{"type":"kpi","title":"Review","items":[{"label":"Passed","value":7}]}';
    expect(parseReportBlock(source)).toEqual({ ok: true, label: "Review" });
    expect(reply("```block\n" + source, true).querySelector(".md-report-card")?.getAttribute("data-plot-state")).toBe("pending");
    expect(reply("```block\n" + source).querySelector(".md-plot-source")?.textContent).toBe(source);
  });

  it.each(["plotly.html", "block.html"] as const)("uses an opaque scripting sandbox for %s", (name) => {
    const frame = inlineVisualFrame(name);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("src")).toBe(name);
  });

  it.each(["plotly", "block"])("ships the %s frame with an offline, hash-pinned script", (name) => {
    const document = readFileSync(join(desktop, "out/renderer", name + ".html"), "utf8");
    const script = /<script>([\s\S]+)<\/script>$/.exec(document)?.[1];
    expect(script).toBeTruthy();
    const hash = createHash("sha256").update(script!).digest("base64");
    expect(document.slice(0, 500)).toContain(`default-src 'none'; script-src 'sha256-${hash}'`);
    expect(document.slice(0, 500)).not.toMatch(/(?:https?:|unsafe-eval)/);
  });
});

it("loads a historical Haiku overlay and draws its inline-chart component at the saved offset", () => {
  historicalTemplates();
  const folder = tempDir("stored-inline-chart");
  const text = "Before the card.\n\nAfter the card.";
  const data = '{"kind":"bars","title":"Saved plot","items":[{"label":"A","value":3},{"label":"B","value":7}]}';
  writeFileSync(join(folder, "chat.json"), JSON.stringify([{
    id: "ABCDEFAB-0000-4000-8000-000000000001", role: "bot", date: 800_000_000, text,
    chartOverlay: { status: "ready", model: "haiku", updatedAt: 1, sourceHash: "old", charts: [{ id: "old-1", anchor: "Before the card.", at: 18, data }] },
  }]));
  const { records } = new FileBotStore(folder).loadMessages();
  const { state } = chatState(fixtureBot(folder), { botId: "b", running: null, live: [], messages: records.map(record => messageView(record)) });
  const row = messageElement(state.messages[0]!, {});
  const slot = row.querySelector(".chart-overlay-slot")!;
  expect(slot.previousElementSibling?.textContent).toContain("Before the card.");
  expect(slot.nextElementSibling?.textContent).toContain("After the card.");
  expect(slot.querySelector("iframe")?.srcdoc).toContain("Saved plot");
  expect(row.querySelector(".chart-inject-button")).toBeNull();
});

it("refuses the retired command at the chat contract", () => {
  expect(Command.safeParse({ type: "chat.injectCharts", botId: "b", messageId: "m" }).success).toBe(false);
  expect([...RENDERER_COMMANDS]).not.toContain("chat.injectCharts");
});
