// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { historicalInlineComponent } from "../../../Web/src/historical-inline";
import { keepFrames } from "../../../Web/src/component-frames";
import { redrawKeepingMedia } from "../../../Web/src/media-keep";
import { allowInlineVisualNavigation, CHAT_CSP, CHAT_FILES } from "../../src/main/renderer-loading";
import { messageElement } from "../../../Web/src/messages";
import { renderMarkdown } from "../../../Web/src/markdown";
import * as charts from "../../../Web/src/plotly-chart";
import { inlineVisualFrame } from "../../../Web/src/inline-visual-frame";
import * as blocks from "../../../Web/src/report-block";
import type { MessageView } from "../../../Web/src/types";
import { Command, RENDERER_COMMANDS } from "../../src/contract";
import { ComponentsContext, displayView } from "../../src/core/components/service";
import { messageView } from "../../src/core/bot/view-functions";
import { fragmentById } from "../../src/core/prompt-arch/compose";
import { FileBotStore } from "../../src/core/store/bot-store";
import { chatState, slashLists } from "../../src/renderer/payload";
import { createChatDiagramRenderer, isChatDiagramSender } from "../../src/main/chat-diagram";
import { MAX_DIAGRAM_BYTES, MAX_DIAGRAM_SVG_BYTES } from "../../src/contract/chat-diagram";
import { editorMessageAllowed } from "../../src/editor-host-wire";
import { desktop, tempDir } from "../helpers";

const { parseReportBlock } = blocks;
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

  it("keeps the same ready chart and block frame through streaming redraws and draws changed data", async () => {
    const plot = vi.spyOn(charts, "renderPlot").mockResolvedValue(svg);
    const block = vi.spyOn(blocks, "reportBlockFrame").mockImplementation(() => ({
      frame: document.createElement("iframe"), ready: Promise.resolve(),
    }));
    Object.defineProperty(HTMLImageElement.prototype, "decode", { value: () => Promise.resolve(), configurable: true });
    const text = fence(source) + '\n\n```block\n{"type":"kpi","items":[]}\n```';
    const old = reply(text, true);
    await vi.waitFor(() => expect(old.querySelectorAll('[data-plot-state="ready"]')).toHaveLength(2));
    const [chart, report] = old.querySelectorAll(".md-plot-card");
    const frame = report!.querySelector("iframe");
    const fresh = reply(text + "\n\nStill writing", true);
    fresh.remove();
    expect(redrawKeepingMedia(old, fresh, keepFrames)).toBe(old);
    expect(old.textContent).toContain("Still writing");
    expect([...old.querySelectorAll(".md-plot-card")]).toEqual([chart, report]);
    expect(old.querySelector("iframe")).toBe(frame);
    await Promise.resolve();
    expect(plot).toHaveBeenCalledTimes(1);
    expect(block).toHaveBeenCalledTimes(1);

    const changed = reply(text.replace("Counts", "Updated"), true);
    changed.remove();
    const next = redrawKeepingMedia(old, changed, keepFrames);
    await vi.waitFor(() => expect(next.querySelector('img[alt="Updated"]')).not.toBeNull());
    expect(next.querySelector("iframe")).toBe(frame);
    expect(plot).toHaveBeenCalledTimes(2);
    expect(block).toHaveBeenCalledTimes(1);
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

it("tears down a timed-out Plotly frame and drains more than twelve waiting renders in a new one", async () => {
  vi.useFakeTimers();
  try {
    const frames: HTMLIFrameElement[] = [];
    const append = document.body.append.bind(document.body);
    vi.spyOn(document.body, "append").mockImplementation((...nodes) => {
      append(...nodes);
      const host = nodes[0];
      if (!(host instanceof HTMLIFrameElement)) return;
      frames.push(host);
      const ordinal = frames.length;
      Object.defineProperty(host.contentWindow!, "postMessage", {
        value: (_message: unknown, _origin: string, transfer: MessagePort[]) => {
          if (ordinal > 1) transfer[0]?.postMessage(imageUrl(svg));
        },
      });
      host.dispatchEvent(new Event("load"));
    });
    const figure = (value: number) => {
      const parsed = charts.parsePlot(JSON.stringify({ data: [{ ...bar, y: [value, 7] }], layout: {} }));
      if (!parsed.ok) throw new Error("invalid test figure");
      return parsed.figure;
    };
    const timedOut = expect(charts.renderPlot(figure(100))).rejects.toThrow("timed out");
    const following = Promise.all(Array.from({ length: 13 }, (_, i) => charts.renderPlot(figure(101 + i))));
    await vi.advanceTimersByTimeAsync(10_000);
    await timedOut;
    vi.useRealTimers();
    expect(await following).toHaveLength(13);
    expect(frames).toHaveLength(2);
    expect(frames[0]!.isConnected).toBe(false);
    expect(await charts.renderPlot(figure(100))).toContain("<svg");
  } finally {
    vi.useRealTimers();
  }
});

describe("inline frame boundaries", () => {
  it("requires a trusted chat parent to initiate the inline visual navigation", () => {
    const chat = {};
    expect(allowInlineVisualNavigation(true, chat, chat)).toBe(true);
    expect(allowInlineVisualNavigation(true, chat, {})).toBe(false);
    expect(allowInlineVisualNavigation(true, chat, null)).toBe(false);
    expect(allowInlineVisualNavigation(false, chat, chat)).toBe(false);
  });

  it("limits chat framing to card pages and the two exact inline-visual URLs", () => {
    const frames = CHAT_CSP.split("; ").find(value => value.startsWith("frame-src "));
    expect(frames?.split(" ").slice(1)).toEqual(["botling-card:", "botling-chat://chat/plotly.html", "botling-chat://chat/block.html"]);
  });

  it("serves only the chat allowlist, including the two offline visual documents", () => {
    for (const path of ["/chat.html", "/plotly.html", "/block.html", "/chat.js", "/chat.js.map", "/chat.css", "/frame.css"]) {
      expect(CHAT_FILES.test(path)).toBe(true);
    }
    for (const path of ["/index.html", "/renderer.js", "/nested/plotly.html", "/block.html.bak", "/plotlyXhtml"]) {
      expect(CHAT_FILES.test(path)).toBe(false);
    }
  });

  it("ignores non-parent messages before asking Plotly to draw", async () => {
    const parent = {};
    const draw = vi.fn().mockResolvedValue("SVG");
    const port = { postMessage: vi.fn(), close: vi.fn() };
    const listeners: Array<(event: { source: object; ports: [typeof port]; data: string }) => Promise<void>> = [];
    const frameSource = readFileSync(join(desktop, "../Web/src/plotly-frame.js"), "utf8");
    runInNewContext(frameSource, {
      window: { parent, addEventListener: (_name: string, fn: typeof listeners[number]) => listeners.push(fn) },
      renderPlotlySvg: draw,
    });
    await listeners[0]!({ source: {}, ports: [port], data: source });
    expect(draw).not.toHaveBeenCalled();
    expect(port.postMessage).not.toHaveBeenCalled();
    await listeners[0]!({ source: parent, ports: [port], data: source });
    expect(draw).toHaveBeenCalledWith(source);
    expect(port.postMessage).toHaveBeenCalledWith("SVG");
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

it("resolves historical templates only from own entries for the two reserved names", () => {
  const entries = Object.assign(Object.create({ "inline-chart": "inherited" }), { custom: "unrelated" });
  vi.stubGlobal("__HISTORICAL_INLINE_TEMPLATES__", entries);
  expect(historicalInlineComponent("inline-chart")).toBeUndefined();
  expect(historicalInlineComponent("custom")).toBeUndefined();
});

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

describe("shared chat diagrams", () => {
  const flow = {
    type: "flowchart", title: "Grid example", layout: "grid", dir: "LR",
    nodes: [{ id: "constructor", label: "① 輸入", at: [0, 0], group: "tensors" }, { id: "__proto__", label: "② 輸出", at: [1, 0], shape: "$H/2$" }],
    edges: [{ from: "constructor", to: "__proto__", label: "[B,C,H,W]" }],
    regions: [{ kind: "lane", label: "編碼器", nodes: ["constructor", "__proto__"] }, { kind: "group", label: "輸出", nodes: ["__proto__"] }],
    legend: [{ id: "tensors", label: "張量", tone: "purple" }],
  };

  afterEach(() => blocks.setDiagramRenderer(undefined));

  it("loads the shipped report bundle as a worker and preserves generated style, math and grid regions", async () => {
    const render = createChatDiagramRenderer(join(desktop, "out/builtin-plugins"));
    const value = JSON.stringify(flow);
    const diagram = await render(value);
    expect(new DOMParser().parseFromString(diagram!.svg, "image/svg+xml").querySelector("parsererror")).toBeNull();
    expect(diagram?.svg).toContain('data-botling-diagram="flowchart"');
    expect(diagram?.svg).toContain('marker-end="url(#diagram-fl-');
    expect(diagram?.svg).toContain('class="sk-region sk-region-lane"');
    expect(diagram?.svg).toContain('class="sk-region sk-region-group"');
    expect(diagram?.svg).toContain("sk-purple");
    expect(diagram?.svg).toContain("① 輸入");
    expect(diagram?.svg).toContain("[B,C,H,W]");
    expect(diagram?.svg).toContain('font-family:"Report WenKai"');
    expect(diagram?.svg).toContain('font-family:"Report Kalam"');
    expect(diagram?.svg).toMatch(/<foreignObject[^>]+>[\s\S]*class="katex"/);

    const hostile = JSON.stringify({ actors: ["<image onload='bad()'>", "Agent"], messages: [{ from: 0, to: 1, label: "<script>bad()</script>" }] });
    const sequence = await render(hostile);
    expect(sequence?.svg).toContain('data-botling-diagram="sequence"');
    expect(sequence?.svg).not.toMatch(/<(?:image|script)\b|\sonload="/);
    expect(sequence?.svg).toContain("&lt;script&gt;bad()");
    expect(await render(value.replace('"title":', '"__proto__":'))).toBeNull();
    const largest = value + " ".repeat(MAX_DIAGRAM_BYTES - Buffer.byteLength(value) - 3) + "   ";
    expect(Buffer.byteLength(largest)).toBe(MAX_DIAGRAM_BYTES);
    expect(await render(largest)).not.toBeNull();
    expect(await render(largest + " ")).toBeNull();
    expect(await createChatDiagramRenderer(join(desktop, "missing-report-worker"))(value)).toBeNull();
  });

  it("accepts replies only down the wire and limits the IPC to the registered shell root", () => {
    const mainFrame = { url: "app://botling/index.html" };
    const sender = { id: 42, mainFrame };
    const registered = new Set([42]);
    const allow = (event: Parameters<typeof isChatDiagramSender>[0]) => isChatDiagramSender(event, registered, mainFrame.url);
    expect(allow({ sender, senderFrame: mainFrame })).toBe(true);
    expect(allow({ sender, senderFrame: null })).toBe(false);
    expect(allow({ sender, senderFrame: { ...mainFrame } })).toBe(false);
    expect(allow({ sender: { ...sender, id: 43 }, senderFrame: mainFrame })).toBe(false);
    const foreign = { url: "https://example.invalid" };
    expect(allow({ sender: { ...sender, mainFrame: foreign }, senderFrame: foreign })).toBe(false);
    const packet = { botling: "chatDiagram", id: "00000000-0000-0000-0000-000000000001", value: { svg, ariaLabel: "Flow" } };
    expect(editorMessageAllowed("down", packet)).toBe(true);
    expect(editorMessageAllowed("up", packet)).toBe(false);
    expect(editorMessageAllowed("down", { ...packet, id: "constructor" })).toBe(false);
    expect(editorMessageAllowed("down", { ...packet, extra: 1 })).toBe(false);
    expect(editorMessageAllowed("down", { ...packet, value: { ...packet.value, svg: svg + " ".repeat(MAX_DIAGRAM_SVG_BYTES) } })).toBe(false);
  });

  const picture = { svg, ariaLabel: "Flow" };

  it("drains long histories while sharing pending and completed renders", async () => {
    const render = vi.fn().mockResolvedValue(picture);
    blocks.setDiagramRenderer(render);
    const sources = Array.from({ length: 16 }, (_, index) => JSON.stringify({ ...flow, title: String(index) }));
    const jobs = sources.map(blocks.drawDiagram);
    expect(blocks.drawDiagram(sources[1]!)).toBe(jobs[1]);
    expect(await Promise.all(jobs)).toEqual(sources.map(() => picture));
    expect(render.mock.calls).toEqual(sources.map(source => [source]));
    expect(await blocks.drawDiagram(sources.at(-1)!)).toEqual(picture);
    expect(render).toHaveBeenCalledTimes(sources.length);
  });

  it("rejects malformed diagram replies and retries after failed renders", async () => {
    const source = JSON.stringify(flow);
    const render = vi.fn()
      .mockResolvedValueOnce({ ...picture, svg: "invalid" })
      .mockRejectedValueOnce(new Error("worker failed"))
      .mockResolvedValueOnce(null)
      .mockResolvedValue(picture);
    blocks.setDiagramRenderer(render);
    for (let attempt = 0; attempt < 3; attempt++) expect(await blocks.drawDiagram(source)).toBeNull();
    expect(await blocks.drawDiagram(source)).toEqual(picture);
    expect(render).toHaveBeenCalledTimes(4);
  });

  it("drops queued and in-flight replies when the renderer changes", async () => {
    const source = JSON.stringify(flow);
    let complete!: (value: typeof picture) => void;
    const inFlight = new Promise<typeof picture>(resolve => { complete = resolve; });
    const render = vi.fn().mockReturnValue(inFlight);
    blocks.setDiagramRenderer(render);
    const old = blocks.drawDiagram(source);
    const queued = blocks.drawDiagram(source + " ");
    await Promise.resolve();
    expect(render).toHaveBeenCalledTimes(1);

    const replacement = { ...picture, ariaLabel: "New" };
    blocks.setDiagramRenderer(vi.fn().mockResolvedValue(replacement));
    expect(await blocks.drawDiagram(source)).toEqual(replacement);
    complete(picture);
    expect(await Promise.all([old, queued])).toEqual([null, null]);
    expect(render).toHaveBeenCalledTimes(1);
    expect(await blocks.drawDiagram(source)).toEqual(replacement);
  });

  it("stops drawing a diagram when its card is detached during rendering", async () => {
    const source = JSON.stringify(flow);
    const decode = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(HTMLImageElement.prototype, "decode", { value: decode, configurable: true });
    let complete!: (value: typeof picture) => void;
    const render = vi.fn(() => new Promise<typeof picture>(resolve => { complete = resolve; }));
    blocks.setDiagramRenderer(render);
    const row = reply("```block\n" + source + "\n```");
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    const drawing = blocks.drawDiagram(source);
    row.remove();
    complete(picture);
    expect(await drawing).toEqual(picture);
    expect(decode).not.toHaveBeenCalled();
    expect(row.querySelector(".md-plot-card img")).toBeNull();
  });

  it("shares a render for fenced and stored diagrams and keeps incompatible history display-only", async () => {
    historicalTemplates();
    const source = JSON.stringify(flow);
    const render = vi.fn().mockImplementation((input: string) => Promise.resolve(input === source ? { svg, ariaLabel: "Grid" } : null));
    blocks.setDiagramRenderer(render);
    Object.defineProperty(HTMLImageElement.prototype, "decode", { value: () => Promise.resolve(), configurable: true });
    const pending = reply("```block\n" + source, true);
    expect(pending.querySelector('[data-plot-state="pending"]')).not.toBeNull();
    expect(render).not.toHaveBeenCalled();
    const old = (data: string) => {
      const row = messageElement({
        id: data, role: "bot", text: "", stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false,
        attachments: null, replyTo: null, replyPreview: null, openable: false, displays: [{ name: "inline-report-block", data, at: null }],
      }, {});
      document.body.append(row);
      return row;
    };
    const row = reply("```block\n" + source + "\n```");
    const stored = old(JSON.stringify({ output: JSON.stringify([flow]) }));
    const legacyData = JSON.stringify({ type: "flowchart", nodes: [{ id: "first step", label: "A" }, { id: "next step", label: "B" }] });
    const legacy = old(legacyData);
    const invalid = reply('```block\n{"type":"flowchart","layout":"grid","nodes":[]}\n```');
    await vi.waitFor(() => {
      for (const root of [row, stored]) expect(root.querySelector('[data-plot-state="ready"] img')?.getAttribute("alt")).toBe("Grid example");
      expect(legacy.querySelector("iframe")?.srcdoc).toContain("first step");
      expect(invalid.querySelector('[data-plot-state="fallback"] pre')?.textContent).toContain('"layout":"grid"');
    });
    expect(render.mock.calls.filter(([input]) => input === source)).toHaveLength(1);
    expect(row.querySelector("iframe")).toBeNull();
  });
});

it("validates and renders the Gantt example from the prompt in the shipped block frame", () => {
  // The reply-visuals fragment ignores its context (`text: () => REPLY_VISUALS`): the text the model is given, not the source file.
  const visuals = fragmentById("v2.reply-visuals")!.text(undefined as never);
  const example = /^(\{"type":"timeline".*\})$/m.exec(visuals)?.[1];
  expect(parseReportBlock(example!)).toMatchObject({ ok: true, label: "Release (ESTIMATED)" });
  const html = readFileSync(join(desktop, "out/renderer/block.html"), "utf8");
  const script = /<script>([\s\S]+)<\/script>$/.exec(html)![1];
  const root = document.createElement("div");
  const parent = {};
  let receive: ((event: unknown) => void) | undefined;
  const window = {
    parent, removeEventListener() {},
    addEventListener(name: string, listener: (event: unknown) => void) { if (name === "message") receive = listener; },
  };
  runInNewContext(script, {
    window, document: { documentElement: { dataset: {} }, getElementById: () => root },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    ResizeObserver: class { observe() {} },
  });
  const port = { postMessage: vi.fn(), close: vi.fn() };
  receive!({ source: parent, ports: [port], data: example });
  expect(root.querySelectorAll(".gbar")).toHaveLength(2);
  expect(root.querySelector(".gt")?.getAttribute("aria-label")).toContain("Review：2 d – 3 d · After Build");
  expect(root.querySelector(".bh")?.textContent).toContain("ESTIMATED");
  expect(root.querySelectorAll(".gr")[1]?.textContent).toContain("After Build");
  receive!({ source: parent, ports: [port], data: example!.replace('["Build"]', '["Unknown"]') });
  expect(port.postMessage).toHaveBeenLastCalledWith(null);
  receive!({ source: parent, ports: [port], data: '{"type":"timeline","items":[{"label":"Ship","start":"2026-12-03","end":"2026-12-04"}]}' });
  expect(root.querySelectorAll(".gbar")).toHaveLength(1);
  expect(root.querySelector(".gt")?.getAttribute("aria-label")).toContain("2026-12-03 – 2026-12-04");
});
