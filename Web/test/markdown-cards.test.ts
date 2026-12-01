/// <reference types="node" />
import { afterEach, describe, expect, it, vi } from "vitest";
import * as mermaid from "../../desktop/src/renderer/chat-frame/mermaid-flowchart";
import { renderMarkdown } from "../src/markdown";
import {
  enhanceMarkdownCards,
  escapeCsvCell,
  isChartableTable,
  isNumericCell,
  setMermaidRenderer,
  tableToCsv,
} from "../src/markdown-cards";
import { readChatCss } from "./helpers/chat-css";

function renderEnhanced(markdown: string): HTMLDivElement {
  const root = document.createElement("div");
  root.className = "markdown";
  root.innerHTML = renderMarkdown(markdown);
  enhanceMarkdownCards(root);
  return root;
}

function makeTable(rows: number, cols: number, numericCol = false): string {
  const header = `| ${Array.from({ length: cols }, (_, c) => `Col ${c + 1}`).join(" | ")} |`;
  const sep = `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`;
  const body = Array.from({ length: rows }, (_, r) => {
    const cells = Array.from({ length: cols }, (_, c) =>
      numericCol && c === cols - 1 ? `${(r + 1) * 10}` : `r${r + 1}c${c + 1}`,
    );
    return `| ${cells.join(" | ")} |`;
  });
  return [header, sep, ...body].join("\n");
}

afterEach(() => {
  setMermaidRenderer(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("markdown AST metadata (Web/src/markdown.ts)", () => {
  it("adds data-rows (body row count) and data-cols on .table-scroll while preserving table.fitted and colgroup", () => {
    const smallHtml = renderMarkdown(makeTable(2, 3));
    const smallDoc = new DOMParser().parseFromString(smallHtml, "text/html");
    const smallScroll = smallDoc.querySelector(".table-scroll")!;
    expect(smallScroll.getAttribute("data-rows")).toBe("2");
    expect(smallScroll.getAttribute("data-cols")).toBe("3");
    expect(smallScroll.querySelector("table.fitted")).toBeNull();

    const wideMd = [
      "| 版本 | 說明 |",
      "|---|---|",
      `| v1.0 | ${"很長的更新說明文字".repeat(15)} |`,
      `| v2.0 | ${"另一段很長的說明".repeat(15)} |`,
      `| v3.0 | ${"第三段很長的說明".repeat(15)} |`,
    ].join("\n");
    const wideDoc = new DOMParser().parseFromString(renderMarkdown(wideMd), "text/html");
    const wideScroll = wideDoc.querySelector(".table-scroll")!;
    expect(wideScroll.getAttribute("data-rows")).toBe("3");
    expect(wideScroll.getAttribute("data-cols")).toBe("2");
    expect(wideScroll.querySelector("table.fitted > colgroup col")).not.toBeNull();
  });

  it("renders GFM task-list items ([ ], [x], [X]) with .md-task, data-checked and .md-check without losing selectable text", () => {
    const html = renderMarkdown("- [ ] Todo **bold**\n- [x] Done lowercase\n- [X] Done uppercase\n- Plain item\n- \\[ ] Escaped literal");
    const doc = new DOMParser().parseFromString(html, "text/html");
    const items = Array.from(doc.querySelectorAll("li"));
    expect(items).toHaveLength(5);

    expect(items[0]!.classList.contains("md-task")).toBe(true);
    expect(items[0]!.getAttribute("data-checked")).toBe("false");
    expect(items[0]!.querySelector(":scope > span.md-check[aria-hidden='true']")).not.toBeNull();
    expect(items[0]!.textContent).toBe("Todo bold");
    expect(items[0]!.querySelector("strong")?.textContent).toBe("bold");

    expect(items[1]!.classList.contains("md-task")).toBe(true);
    expect(items[1]!.getAttribute("data-checked")).toBe("true");
    expect(items[1]!.textContent).toBe("Done lowercase");

    expect(items[2]!.classList.contains("md-task")).toBe(true);
    expect(items[2]!.getAttribute("data-checked")).toBe("true");
    expect(items[2]!.textContent).toBe("Done uppercase");

    expect(items[3]!.classList.contains("md-task")).toBe(false);
    expect(items[3]!.getAttribute("data-checked")).toBeNull();
    expect(items[3]!.textContent).toBe("Plain item");

    expect(items[4]!.classList.contains("md-task")).toBe(false);
    expect(items[4]!.textContent).toBe("[ ] Escaped literal");
  });

  it("adds data-lang and data-lines on fenced <pre> blocks while keeping <code class='language-...'> intact", () => {
    const html = renderMarkdown("```TS\nconst a = 1;\nconst b = 2;\n```\n\n```\nplain\n```\n\n```json\n```");
    const doc = new DOMParser().parseFromString(html, "text/html");
    const pres = Array.from(doc.querySelectorAll("pre"));
    expect(pres).toHaveLength(3);

    expect(pres[0]!.getAttribute("data-lang")).toBe("ts");
    expect(pres[0]!.getAttribute("data-lines")).toBe("2");
    expect(pres[0]!.querySelector("code")?.className).toBe("language-TS");

    expect(pres[1]!.getAttribute("data-lang")).toBe("");
    expect(pres[1]!.getAttribute("data-lines")).toBe("1");

    expect(pres[2]!.getAttribute("data-lang")).toBe("json");
    expect(pres[2]!.getAttribute("data-lines")).toBe("0");
  });
});

describe("markdown-cards: invariant & top-level block anchors", () => {
  it("produces zero .md-card elements for short prose, single short checklist, small table, and short code", () => {
    const md = [
      "Short plain paragraph.",
      "",
      "### Only One Group",
      "- [x] First task",
      "- [ ] Second task",
      "",
      makeTable(5, 3),
      "",
      "```json",
      '{"ok": true}',
      "```",
      "",
      "```ts",
      "const x = 1;",
      "```",
    ].join("\n");

    const root = renderEnhanced(md);
    expect(root.querySelectorAll(".md-card")).toHaveLength(0);
    // Every direct top-level block is tagged sequentially with data-md-block="0,1,2..."
    const indices = Array.from(root.children).map((el) => el.getAttribute("data-md-block"));
    expect(indices).toEqual(Array.from(root.children, (_, i) => String(i)));
  });
});

describe("markdown-cards: tables, numeric tagging & RFC-4180 CSV", () => {
  it("enforces table card thresholds: <=5 rows & <4 cols stay inline; >5 rows or >=4 cols upgrade", () => {
    const inline5x3 = renderEnhanced(makeTable(5, 3));
    expect(inline5x3.querySelector(".md-table-card")).toBeNull();
    expect(inline5x3.querySelector(".md-card")).toBeNull();

    const tall6x2 = renderEnhanced(makeTable(6, 2));
    const card6x2 = tall6x2.querySelector(".md-card.md-table-card")!;
    expect(card6x2).not.toBeNull();
    expect(card6x2.querySelector(".md-card-badge")?.textContent).toBe("6 × 2");
    expect(card6x2.classList.contains("md-table-tall")).toBe(false);

    const wide2x4 = renderEnhanced(makeTable(2, 4));
    const card2x4 = wide2x4.querySelector(".md-card.md-table-card")!;
    expect(card2x4).not.toBeNull();
    expect(card2x4.querySelector(".md-card-badge")?.textContent).toBe("2 × 4");
  });

  it("enables sticky scrollable table body only when bodyRows > 12", () => {
    const rows12 = renderEnhanced(makeTable(12, 2));
    expect(rows12.querySelector(".md-table-card")!.classList.contains("md-table-tall")).toBe(false);

    const rows13 = renderEnhanced(makeTable(13, 2));
    expect(rows13.querySelector(".md-table-card")!.classList.contains("md-table-tall")).toBe(true);
  });

  it("tags numeric tables (>=2 rows with >=1 pure numeric column) with data-chartable='1'", () => {
    expect(isNumericCell("42")).toBe(true);
    expect(isNumericCell("-3.14")).toBe(true);
    expect(isNumericCell("+12.5%")).toBe(true);
    expect(isNumericCell("1,234,567.89")).toBe(true);
    expect(isNumericCell("NT$1,200")).toBe(true);
    expect(isNumericCell("$99.5")).toBe(true);
    expect(isNumericCell("2026-11-21")).toBe(false);
    expect(isNumericCell("v1.6.0")).toBe(false);
    expect(isNumericCell("3/5")).toBe(false);
    expect(isNumericCell("")).toBe(false);

    // Numeric card table
    const numericCard = renderEnhanced(makeTable(6, 2, true));
    expect(numericCard.querySelector(".md-table-card")?.getAttribute("data-chartable")).toBe("1");
    expect(numericCard.querySelectorAll('[data-chartable="1"]')).toHaveLength(1);

    // Numeric small inline table still gets data-chartable="1" on .table-scroll
    const numericSmall = renderEnhanced(makeTable(3, 2, true));
    expect(numericSmall.querySelector(".md-card")).toBeNull();
    expect(numericSmall.querySelector(".table-scroll")?.getAttribute("data-chartable")).toBe("1");

    // Single-row numeric table is NOT chartable (< 2 body rows)
    const oneRow = renderEnhanced(makeTable(1, 2, true));
    expect(oneRow.querySelector('[data-chartable="1"]')).toBeNull();

    // Non-numeric table is NOT chartable
    const textOnly = renderEnhanced(makeTable(6, 2, false));
    expect(textOnly.querySelector('[data-chartable="1"]')).toBeNull();
    expect(isChartableTable(textOnly.querySelector("table")!)).toBe(false);
  });

  it("escapes RFC-4180 CSV properly and gives transient checkmark feedback on copy", async () => {
    expect(escapeCsvCell("plain")).toBe("plain");
    expect(escapeCsvCell("a, b")).toBe('"a, b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell("line1\nline2")).toBe('"line1\nline2"');

    const md = [
      '| Name | Note | Score | Extra |',
      '| --- | --- | --- | --- |',
      '| Alice | hello, world | 95 | ok |',
      '| Bob | said "yes" | 88 | done |',
    ].join("\n");
    const root = renderEnhanced(md);
    const table = root.querySelector("table")!;
    expect(tableToCsv(table)).toBe(
      'Name,Note,Score,Extra\r\nAlice,"hello, world",95,ok\r\nBob,"said ""yes""",88,done',
    );

    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const btn = root.querySelector<HTMLButtonElement>(".md-table-card .md-card-copy")!;
    btn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith(
      'Name,Note,Score,Extra\r\nAlice,"hello, world",95,ok\r\nBob,"said ""yes""",88,done',
    );
    expect(btn.classList.contains("copied")).toBe(true);
    expect(btn.dataset.copied).toBe("true");

    vi.advanceTimersByTime(1_600);
    expect(btn.classList.contains("copied")).toBe(false);
    expect(btn.dataset.copied).toBeUndefined();
  });

  it("fails closed when clipboard copy fails (no false copied checkmark)", async () => {
    const root = renderEnhanced(makeTable(6, 2));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    const btn = root.querySelector<HTMLButtonElement>(".md-table-card .md-card-copy")!;
    btn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(btn.classList.contains("copied")).toBe(false);
  });
});

describe("markdown-cards: multi-group checklists", () => {
  it("wraps >=2 consecutive heading + checklist groups into .md-checklist-grid with done/total pills", () => {
    const md = [
      "### Backend",
      "- [x] Schema",
      "- [x] API",
      "",
      "**Frontend**",
      "- ✅ Layout",
      "- ⏳ Polish",
      "- 🔴 Bug",
    ].join("\n");

    const root = renderEnhanced(md);
    const grid = root.querySelector(".md-checklist-grid")!;
    expect(grid).not.toBeNull();
    const cards = Array.from(grid.querySelectorAll("section.md-card.md-checklist-card"));
    expect(cards).toHaveLength(2);

    expect(cards[0]!.querySelector(".md-checklist-title")?.textContent).toBe("Backend");
    const pill0 = cards[0]!.querySelector(".md-checklist-progress")!;
    expect(pill0.textContent).toBe("2/2");
    expect(pill0.classList.contains("done")).toBe(true);

    expect(cards[1]!.querySelector(".md-checklist-title")?.textContent).toBe("Frontend");
    const pill1 = cards[1]!.querySelector(".md-checklist-progress")!;
    expect(pill1.textContent).toBe("1/3");
    expect(pill1.classList.contains("done")).toBe(false);
  });

  it("keeps single checklist, <70% checklist ratio, >80-char strong heading, and non-consecutive groups inline", () => {
    // 2/3 = 66.7% (< 70%) must NOT upgrade
    const under70 = renderEnhanced([
      "### Group A",
      "- [x] One",
      "- [ ] Two",
      "- Plain bullet",
      "",
      "### Group B",
      "- [x] One",
      "- [ ] Two",
    ].join("\n"));
    expect(under70.querySelector(".md-checklist-grid")).toBeNull();

    // 7/10 = 70% exact boundary MUST upgrade
    const exact70 = renderEnhanced([
      "### Group A",
      ...Array.from({ length: 7 }, (_, i) => `- [x] Task ${i}`),
      ...Array.from({ length: 3 }, (_, i) => `- Note ${i}`),
      "",
      "### Group B",
      "- 🟢 Green",
      "- ☐ Open",
    ].join("\n"));
    expect(exact70.querySelectorAll(".md-checklist-card")).toHaveLength(2);
    expect(exact70.querySelectorAll(".md-checklist-progress")[0]!.textContent).toBe("7/10");
    expect(exact70.querySelectorAll(".md-checklist-progress")[1]!.textContent).toBe("1/2");

    // Standalone <p><strong>...</strong></p> boundary: 80 chars upgrades, 81 chars stays inline
    const ok80 = renderEnhanced([
      `**${"A".repeat(80)}**`,
      "- [x] One",
      "",
      "**Second**",
      "- [ ] Two",
    ].join("\n"));
    expect(ok80.querySelectorAll(".md-checklist-card")).toHaveLength(2);

    const over80 = renderEnhanced([
      `**${"A".repeat(81)}**`,
      "- [x] One",
      "",
      "**Second**",
      "- [ ] Two",
    ].join("\n"));
    expect(over80.querySelector(".md-checklist-grid")).toBeNull();

    // Non-standalone bold paragraph (<p><strong>Title</strong> extra</p>) stays inline
    const nonStandalone = renderEnhanced([
      "**Group A** with extra text",
      "- [x] One",
      "",
      "**Group B**",
      "- [ ] Two",
    ].join("\n"));
    expect(nonStandalone.querySelector(".md-checklist-grid")).toBeNull();

    // Separated by prose -> stays inline
    const separated = renderEnhanced([
      "### Group A",
      "- [x] One",
      "",
      "Intervening prose.",
      "",
      "### Group B",
      "- [ ] Two",
    ].join("\n"));
    expect(separated.querySelector(".md-checklist-grid")).toBeNull();
  });
});

describe("markdown-cards: diff, json & mermaid fenced blocks", () => {
  it("upgrades diff fenced blocks with +N/-M summary (excluding +++ / --- headers) and safe text-node styling", () => {
    const md = [
      "```diff",
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,3 +1,4 @@",
      " const a = 1;",
      "-const old = '<script>alert(1)</script>';",
      "+const next = '<img src=x onerror=alert(1)>';",
      "+const extra = 2;",
      "```",
    ].join("\n");

    const root = renderEnhanced(md);
    const card = root.querySelector(".md-card.md-diff-card")!;
    expect(card).not.toBeNull();
    expect(card.querySelector(".md-diff-add-count")?.textContent).toBe("+2");
    expect(card.querySelector(".md-diff-del-count")?.textContent).toBe("-1");
    expect(card.querySelectorAll(".diff-add")).toHaveLength(2);
    expect(card.querySelectorAll(".diff-del")).toHaveLength(1);
    expect(card.querySelectorAll(".diff-hunk")).toHaveLength(1);
    expect(card.querySelectorAll(".diff-meta")).toHaveLength(3);
    // Safe text-node rendering: raw HTML inside diff lines must never become DOM nodes
    expect(card.querySelector("script, img")).toBeNull();
    expect(card.textContent).toContain("<script>alert(1)</script>");
  });

  it("enforces json thresholds (>=12 lines or >=500 chars), uses renderFilePreview, and toggles expand/collapse", () => {
    // 11 lines and <500 chars -> plain <pre>
    const lines11 = `{\n${Array.from({ length: 9 }, (_, i) => `  "k${i}": ${i},`).join("\n")}\n}`;
    expect(lines11.split("\n")).toHaveLength(11);
    const shortJson = renderEnhanced(`\`\`\`json\n${lines11}\n\`\`\``);
    expect(shortJson.querySelector(".md-json-card")).toBeNull();

    // 12 lines -> .md-json-card
    const lines12 = `{\n${Array.from({ length: 10 }, (_, i) => `  "k${i}": ${i},`).join("\n")}\n}`;
    expect(lines12.split("\n")).toHaveLength(12);
    const card12 = renderEnhanced(`\`\`\`json\n${lines12}\n\`\`\``);
    const jsonCard = card12.querySelector(".md-card.md-json-card")!;
    expect(jsonCard).not.toBeNull();
    expect(jsonCard.querySelector(".md-card-badge")?.textContent).toBe("JSON");
    // Highlighted via renderFilePreview
    expect(jsonCard.querySelector(".file-string")).not.toBeNull();
    expect(jsonCard.querySelector(".file-number")).not.toBeNull();

    // Expand/collapse toggle
    const body = jsonCard.querySelector(".md-json-body")!;
    const toggle = jsonCard.querySelector<HTMLButtonElement>(".md-card-toggle")!;
    expect(body.classList.contains("collapsed")).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    expect(body.classList.contains("collapsed")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    expect(body.classList.contains("collapsed")).toBe(true);

    // Char boundary: 499 chars -> plain <pre>; 500 chars -> .md-json-card
    const str499 = `{"v":"${"x".repeat(491)}"}`;
    expect(str499.length).toBe(499);
    expect(renderEnhanced(`\`\`\`json\n${str499}\n\`\`\``).querySelector(".md-json-card")).toBeNull();

    const str500 = `{"v":"${"x".repeat(492)}"}`;
    expect(str500.length).toBe(500);
    expect(renderEnhanced(`\`\`\`json\n${str500}\n\`\`\``).querySelector(".md-json-card")).not.toBeNull();
  });

  it("upgrades mermaid blocks with Diagram badge, safe source fallback, and a render override", async () => {
    const md = "```mermaid\ngraph LR\n  A --> B\n```";

    // The built-in renderer keeps invalid syntax as text.
    const fallbackRoot = renderEnhanced(md.replace("A --> B", "A -->"));
    const fallbackCard = fallbackRoot.querySelector<HTMLElement>(".md-card.md-mermaid-card")!;
    expect(fallbackCard).not.toBeNull();
    expect(fallbackCard.querySelector(".md-card-badge")?.textContent).toBe("Diagram");
    expect(fallbackCard.dataset.mermaidState).toBe("source");
    expect(fallbackCard.querySelector<HTMLElement>(".md-mermaid-preview")!.hidden).toBe(true);
    expect(fallbackCard.querySelector<HTMLElement>(".md-mermaid-source")!.hidden).toBe(false);
    expect(fallbackCard.querySelector(".md-mermaid-source")?.textContent).toContain("A -->");

    // An unclosed fence never reaches the renderer.
    const render = vi.fn(() => {});
    setMermaidRenderer(render);
    expect(renderEnhanced(md.slice(0, -3)).querySelector(".md-mermaid-source:not([hidden])")).not.toBeNull();
    expect(render).not.toHaveBeenCalled();

    // With async renderer that populates preview -> switches to rendered state
    setMermaidRenderer(async (source, container) => {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("data-src", source);
      container.append(svg);
    });
    const renderedRoot = renderEnhanced(md);
    await Promise.resolve();
    const renderedCard = renderedRoot.querySelector<HTMLElement>(".md-card.md-mermaid-card")!;
    expect(renderedCard.dataset.mermaidState).toBe("rendered");
    expect(renderedCard.querySelector<HTMLElement>(".md-mermaid-preview")!.hidden).toBe(false);
    expect(renderedCard.querySelector<HTMLElement>(".md-mermaid-source")!.hidden).toBe(true);

    // Renderer that rejects fails closed back to source fallback
    setMermaidRenderer(async () => {
      throw new Error("render failed");
    });
    const failedRoot = renderEnhanced(md);
    await Promise.resolve();
    await Promise.resolve();
    const failedCard = failedRoot.querySelector<HTMLElement>(".md-card.md-mermaid-card")!;
    expect(failedCard.dataset.mermaidState).toBe("source");
    expect(failedCard.querySelector<HTMLElement>(".md-mermaid-preview")!.hidden).toBe(true);
    expect(failedCard.querySelector<HTMLElement>(".md-mermaid-source")!.hidden).toBe(false);

    // Sync renderer that throws or produces empty preview also fails closed to source
    setMermaidRenderer(() => { throw new Error("sync boom"); });
    const syncThrow = renderEnhanced(md).querySelector<HTMLElement>(".md-mermaid-card")!;
    expect(syncThrow.dataset.mermaidState).toBe("source");
    expect(syncThrow.querySelector<HTMLElement>(".md-mermaid-source")!.hidden).toBe(false);

    setMermaidRenderer(() => {});
    const syncEmpty = renderEnhanced(md).querySelector<HTMLElement>(".md-mermaid-card")!;
    expect(syncEmpty.dataset.mermaidState).toBe("source");
    expect(syncEmpty.querySelector<HTMLElement>(".md-mermaid-preview")!.hidden).toBe(true);
  });

  it("treats untrusted Mermaid labels as SVG text and keeps link directives in source", async () => {
    const literal = "<script>bad()</script>";
    const graph = 'flowchart TD\n  A["' + literal + '<br/>Next"] --> B';
    const fence = (source: string) => "```mermaid\n" + source + "\n```";
    const rendered = renderEnhanced(fence(graph));
    await vi.waitFor(() => expect(rendered.querySelector('[data-mermaid-state="rendered"]')).not.toBeNull());
    expect(rendered.querySelectorAll("[data-mermaid-node]")).toHaveLength(2);
    expect([...rendered.querySelectorAll('[data-mermaid-node="A"] tspan')].map(el => el.textContent)).toEqual([literal, "Next"]);
    expect(rendered.querySelector("script, foreignObject, a")).toBeNull();

    const interactive = graph + '\n  click A "https://example.invalid"';
    const render = vi.spyOn(mermaid, "renderMermaidFlowchart");
    const fallback = renderEnhanced(fence(interactive));
    expect(render).toHaveBeenCalledOnce();
    await expect(render.mock.results[0]!.value).resolves.toBeUndefined();
    expect(fallback.querySelector(".md-mermaid-source:not([hidden])")?.textContent).toBe(interactive);
    expect(fallback.querySelector(".md-mermaid-preview svg")).toBeNull();
  });
});

describe("markdown-cards CSS contract", () => {
  it("defines --long-reply-fold, relaxed width cap, sticky tall tables, and responsive checklist grid", () => {
    const css = readChatCss();
    expect(css).toContain("--long-reply-fold: 11rem");
    expect(css).toContain(".long-reply.collapsed { max-height: var(--long-reply-fold); overflow: hidden; }");
    expect(css).not.toContain("chat-flat");
    expect(css).toContain(".bot-column:has(.long-reply):not(:has(.md-card))");
    expect(css).toContain(".bot-column:has(.md-card)");
    expect(css).toContain("repeat(auto-fit, minmax(min(100%, 280px), 1fr))");
    expect(css).toContain("@media (width < 480px) { .md-checklist-grid { grid-template-columns: minmax(0, 1fr); } }");
    expect(css).toContain(".md-table-card.md-table-tall thead th { position: sticky; top: 0;");
  });
});
