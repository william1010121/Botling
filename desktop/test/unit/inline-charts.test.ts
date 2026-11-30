// @vitest-environment jsdom
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messageElement } from "../../../Web/src/messages";
import { renderMarkdown } from "../../../Web/src/markdown";
import * as charts from "../../../Web/src/plotly-chart";
import type { ComponentInfo, MessageView } from "../../../Web/src/types";
import { Command, RENDERER_COMMANDS } from "../../src/contract";
import { messageView } from "../../src/core/bot/view-functions";
import { FileBotStore } from "../../src/core/store/bot-store";
import { chatState } from "../../src/renderer/payload";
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
    expect(() => charts.prepareChartImage("data:text/html," + encodeURIComponent(svg))).toThrow();
    expect(() => charts.prepareChartImage(imageUrl(svg) + " ".repeat(512 * 1024))).toThrow();
  });
});

it("loads a historical Haiku overlay and draws its inline-chart component at the saved offset", () => {
  const folder = tempDir("stored-inline-chart");
  const text = "Before the card.\n\nAfter the card.";
  const data = '{"kind":"bars","title":"Saved plot","items":[{"label":"A","value":3},{"label":"B","value":7}]}';
  writeFileSync(join(folder, "chat.json"), JSON.stringify([{
    id: "ABCDEFAB-0000-4000-8000-000000000001", role: "bot", date: 800_000_000, text,
    chartOverlay: { status: "ready", model: "haiku", updatedAt: 1, sourceHash: "old", charts: [{ id: "old-1", anchor: "Before the card.", at: 18, data }] },
  }]));
  const { records } = new FileBotStore(folder).loadMessages();
  const bot = { id: "b", name: "Bot", role: "main", avatar: "circle", folder, heads: ["claude"] } as const;
  const { state } = chatState({ ...bot, heads: [...bot.heads], phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, job: null, subagentRows: [] },
    { botId: bot.id, running: null, live: [], messages: records.map(record => messageView(record)) });
  const components = { "inline-chart": {
    template: readFileSync(join(desktop, "builtin-plugins/botling.cards/components/inline-chart/template.html"), "utf8"),
    version: 1, working: false, updated: false, hasPrevious: false, sizes: [], icon: null, title: null,
  } } satisfies Record<string, ComponentInfo>;
  const row = messageElement(state.messages[0]!, components);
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
