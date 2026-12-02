import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createChatDiagramRenderer } from "../../src/main/chat-diagram";
import { messageView } from "../../src/core/bot/view-functions";
import { CHAT_CSP } from "../../src/main/renderer-loading";
import type { FrameMessage, ShellMessage } from "../../src/renderer/chat-frame/protocol";
import { chatState } from "../../src/renderer/payload";
import { desktop } from "../helpers";

// Run after building out/renderer. Serve only built chat assets to a fresh headless browser.
const origin = "https://chat.test";
const assets = new Map([
  ["/chat.html", "text/html"], ["/chat.js", "text/javascript"],
  ["/chat.css", "text/css"], ["/frame.css", "text/css"],
]);
const fixture = readFileSync(join(desktop, "../Web/test/fixtures/eeg-flowchart.md"), "utf8").trimEnd();
const modelList = [
  "參與生成最終答案的模型清單",
  "",
  "1. **神經網路支線**",
  "   - 15 顆教師模型，分成 5 組。",
  "   - 5 顆中層學生，彙整成最終學生。",
  "   - 依已知與匿名資料走不同的處理路徑。",
  "",
  "2. **CPU 幾何支線**",
  "   - FB-TS Ridge 使用頻帶與重疊窗。",
  "   - FBCSP Ridge 使用窗內的 CSP 特徵。",
  "",
  "### 完整流程圖",
  "",
  "",
].join("\n");
const longProse = modelList.repeat(4);
const bot = {
  id: "eeg", name: "EEG", role: "main" as const, avatar: "circle" as const, folder: desktop,
  heads: ["claude" as const], phase: "awake" as const, working: false,
  approvals: 0, unread: 0, subagents: 0, problem: null, job: null, subagentRows: [],
};
const row = ".row[data-id='eeg-reply']";

let browser: Browser;
test.beforeAll(async () => {
  browser = await chromium.launch({ executablePath: process.env.BOTLING_TEST_CHROMIUM_EXECUTABLE });
});
test.afterAll(async () => { await browser?.close(); });

async function openChat(page: Page, nativeDiagram = false): Promise<void> {
  const render = createChatDiagramRenderer(join(desktop, "out/builtin-plugins"));
  await page.exposeFunction("testRenderDiagram", (source: unknown) => nativeDiagram ? render(source) : null);
  await page.addInitScript(() => {
    const listeners = new Set<(packet: { message: unknown }) => void>();
    Object.assign(window, {
      botlingEditor: {
        post: (message: FrameMessage) => {
          if (message.botling === "action" && message.action.type === "renderChatDiagram") {
            const { id, source } = message.action;
            const bridge = window as unknown as { testRenderDiagram(source: unknown): Promise<unknown> };
            void bridge.testRenderDiagram(source).then(value => {
              for (const listener of listeners) listener({ message: { botling: "chatDiagram", id, value } });
            });
          }
          return true;
        },
        current: () => null,
        subscribe: (listener: (packet: { message: unknown }) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      receiveChatState: (message: unknown) => { for (const listener of listeners) listener({ message }); },
    });
  });
  await page.route(origin + "/**", route => {
    const pathname = new URL(route.request().url()).pathname;
    const contentType = assets.get(pathname);
    if (!contentType) return route.abort();
    return route.fulfill({
      path: join(desktop, "out", "renderer", pathname),
      contentType,
      headers: { "Content-Security-Policy": CHAT_CSP },
    });
  });
  await page.goto(origin + "/chat.html");
}

async function receiveReply(page: Page, text: string, streaming = false): Promise<void> {
  const view = messageView({ id: "eeg-reply", role: "bot", text, date: 800_000_000 });
  const packet: ShellMessage = { botling: "state", ...chatState(bot, {
    botId: bot.id, messages: [view], live: [],
    running: streaming ? { turnId: "eeg-turn", messageId: view.id } : null,
  }) };
  await page.evaluate(packet => {
    (window as unknown as { receiveChatState: (message: ShellMessage) => void }).receiveChatState(packet);
  }, packet);
}

async function expectFullDiagram(page: Page): Promise<void> {
  const reply = page.locator(row);
  const svg = reply.locator('[data-mermaid-state="rendered"] svg[data-mermaid-flowchart]');
  const output = svg.locator('[data-mermaid-node="OUT"]');
  await expect(output).toContainText("submission_r7_retrain_t4.csv");
  // Wait for the actual height measurement, even if the asynchronous SVG arrived after the first frame.
  await expect(reply.locator(".long-reply")).toHaveCount(1);
  const geometry = await svg.evaluate(svg => {
    const wrap = svg.closest(".long-reply")!;
    const scroller = document.querySelector<HTMLElement>("#scroller")!;
    const first = svg.querySelector('[data-mermaid-node="A"]')!;
    const last = svg.querySelector('[data-mermaid-node="OUT"]')!;
    const wrapBox = wrap.getBoundingClientRect();
    const diagramBox = svg.getBoundingClientRect();
    const withinViewport = (node: Element) => {
      const box = node.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      return box.top >= viewport.top - 1 && box.bottom <= viewport.bottom + 1;
    };
    scroller.scrollTop = 0;
    const firstReachable = withinViewport(first);
    scroller.scrollTop = scroller.scrollHeight;
    const lastReachable = withinViewport(last);
    return {
      wrapHeight: wrapBox.height,
      diagramHeight: diagramBox.height,
      diagramOffset: diagramBox.top - wrapBox.top,
      fullHeight: diagramBox.bottom <= wrapBox.bottom + 1,
      firstReachable,
      lastReachable,
    };
  });
  expect(geometry, JSON.stringify(geometry)).toMatchObject({ fullHeight: true, firstReachable: true, lastReachable: true });
  await expect(reply.locator(".long-reply-toggle")).toBeHidden();
}

for (const [name, prefix] of [["with model-list prose", modelList], ["without prose", ""]]) {
  test(`stored EEG flowchart is fully reachable by chat scrolling ${name}`, async () => {
    const page = await browser.newPage({ viewport: { width: 920, height: 850 } });
    try {
      await openChat(page);
      await receiveReply(page, prefix + fixture);
      await expectFullDiagram(page);
    } finally { await page.close(); }
  });
}

test("completed EEG reply releases the fold after a streamed source-only fence is closed", async () => {
  const page = await browser.newPage({ viewport: { width: 920, height: 850 } });
  try {
    await openChat(page);
    await receiveReply(page, modelList + fixture.slice(0, -3), true);
    const reply = page.locator(row);
    await expect(reply.locator(".md-mermaid-source")).toBeVisible();
    await expect(reply.locator(".long-reply.collapsed")).toHaveCSS("overflow-y", "hidden");
    await receiveReply(page, modelList + fixture);
    await expectFullDiagram(page);
  } finally { await page.close(); }
});

test("default folding still applies to long prose and long Mermaid source fallbacks", async () => {
  const page = await browser.newPage({ viewport: { width: 920, height: 850 } });
  try {
    await openChat(page);
    const reply = page.locator(row);
    await receiveReply(page, longProse);
    await expect(reply.locator(".long-reply.collapsed")).toHaveCSS("overflow-y", "hidden");
    await expect(reply.locator(".long-reply-toggle")).toBeVisible();
    const unsupported = fixture.replace("\n```", '\nclick A "https://example.invalid"\n```');
    await receiveReply(page, longProse + unsupported);
    await expect(reply.locator(".md-mermaid-card")).toHaveAttribute("data-mermaid-state", "source");
    await expect(reply.locator(".long-reply.collapsed")).toHaveCSS("overflow-y", "hidden");
    await expect(reply.locator(".long-reply-toggle")).toBeVisible();
  } finally { await page.close(); }
});

for (const [name, index] of [["original", 0], ["original", 1], ["redraw", 0]] as const) {
  test(`stored EEG grid ${name} #${index + 1} keeps its nodes, connections and lanes in chat and zoom`, async () => {
    const text = readFileSync(join(desktop, `../Web/test/fixtures/eeg-grid-${name}.md`), "utf8");
    const source = [...text.matchAll(/^`{3}block\n(.+)\n`{3}/gm)][index][1];
    const grid: { nodes: { id: string; label: string }[]; edges: unknown[]; regions: { label: string; nodes: string[] }[] } = JSON.parse(source);
    const page = await browser.newPage({ viewport: { width: 920, height: 850 } });
    try {
      await openChat(page, true);
      await receiveReply(page, text);
      const card = page.locator(row + ' .md-report-card').nth(index);
      await card.scrollIntoViewIfNeeded();
      await expect(card).toHaveAttribute("data-plot-state", "ready");
      for (const expanded of [false, true]) {
        if (expanded) await card.locator(".md-plot-expand").click();
        const viewport = (expanded ? page.locator(".md-plot-sheet") : card).locator(".md-diagram-scroll");
        const geometry = await viewport.evaluate(async (viewport, grid) => {
          const image = viewport.querySelector("img")!;
          await image.decode();
          // Measure the exact decoded image's paths and text with the browser SVG engine.
          const svg = new DOMParser().parseFromString(decodeURIComponent(image.src.slice(image.src.indexOf(",") + 1)), "image/svg+xml").documentElement;
          svg.setAttribute("style", "position:fixed;left:0;top:0;visibility:hidden");
          document.body.append(svg);
          try {
            await document.fonts.ready;
            const box = (e: Element) => e.getBoundingClientRect();
            const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
            const contains = (a: DOMRect, b: DOMRect) => a.left <= b.left && a.right >= b.right && a.top <= b.top && a.bottom >= b.bottom;
            const problems: string[] = [];
            const nodes = Array.from(svg.querySelectorAll(".nd"));
            const regions = Array.from(svg.querySelectorAll(".sk-region-lane"));
            for (const [i, region] of regions.entries()) {
              const border = box(region.querySelector("path")!);
              const heading = region.querySelector("text")!;
              const lane = grid.regions[i];
              if (heading.textContent !== lane.label || !contains(border, box(heading))) problems.push(lane.label + " heading");
              for (const sibling of regions.slice(i + 1)) {
                if (intersects(border, box(sibling.querySelector("path")!)) || intersects(box(heading), box(sibling.querySelector("text")!))) {
                  problems.push(lane.label + " overlaps " + sibling.textContent);
                }
              }
              for (const [j, node] of nodes.entries()) {
                const bounds = box(node.querySelector(".nb")!);
                const id = grid.nodes[j].id;
                if (lane.nodes.includes(id) ? !contains(border, bounds) : intersects(border, bounds)) problems.push(lane.label + " membership " + id);
                if (intersects(box(heading), bounds)) problems.push(lane.label + " heading covers " + id);
              }
            }
            viewport.scrollLeft = viewport.scrollWidth;
            return { problems, lanes: regions.length, edges: svg.querySelectorAll("path.edge").length,
              labels: nodes.map(node => node.textContent?.replace(/\s/g, "")),
              natural: image.clientWidth === image.naturalWidth,
              reachable: image.getBoundingClientRect().right <= viewport.getBoundingClientRect().right + 1 };
          } finally { svg.remove(); }
        }, grid);
        expect.soft(geometry).toMatchObject({ problems: [], lanes: grid.regions.length, edges: grid.edges.length,
          labels: grid.nodes.map(node => node.label.replace(/\s/g, "")), natural: true, reachable: true });
      }
    } finally { await page.close(); }
  });
}
