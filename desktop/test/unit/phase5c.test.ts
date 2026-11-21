// Phase 5c's strings and values checked against the Swift app's own (test/fixtures/phase5c-golden.json, written
// by Tests/ClaudeCodeBotCoreTests/DesktopPhase5cGoldenExport.swift): the engine switch's dividers, and the usage page's
// numbers and words (rate limits, tokens, spending).
import { describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { desktop, tempDir } from "../helpers";
import { cardData, linkedCards, previewCards, previewFile, previewURL } from "../../src/core/page-preview";
import { replyPages } from "../../builtin-plugins/botling.component-studio/src/specs";
import { OLDER_PREVIEW_ABOUTS, OLDER_PREVIEW_TEMPLATES, PREVIEW_ABOUT } from "../../src/core/components/builtins";
import { parseLine } from "../../src/core/agent/stream";
import { addSpending, claudeRateLimits, codexRateLimits, codexTokens, freshSpending, type RateLimits, type RateLimitWindow } from "../../src/core/usage";

const G = JSON.parse(readFileSync(join(desktop, "test", "fixtures", "phase5c-golden.json"), "utf8"));
const swiftToMs = (swift: number) => (swift + 978_307_200) * 1000;
/** Swift's export writes a window with resetsAt null when it has none. */
const limitsOf = (limits: RateLimits) => {
  const window = (value: RateLimitWindow | undefined) => (value ? { used: value.used, resetsAt: value.resetsAt ?? null, seen: value.seen } : null);
  return { fiveHour: window(limits.fiveHour), week: window(limits.week) };
};

describe("switching a head's engine (Bot.switchEngine)", () => {
  it("says 1.x's dividers", () => {
    expect(G.engine).toMatchObject({ handoffCodex: "Handoff → Codex", handoffClaude: "Handoff → Claude", switchedCodex: "Switched to Codex", switchedClaude: "Switched to Claude" });
  });
});

describe("usage (RateLimits.swift, Spending, RateLimitText)", () => {
  it("reads Claude's rate_limit_event lines and result lines as Swift does", () => {
    for (const { line, limits } of G.usage.claudeLimits) {
      const ours = claudeRateLimits(line, G.usage.seen);
      expect(ours ? limitsOf(ours) : null).toEqual(limits);
    }
    for (const { line, usage } of G.usage.claudeUsage) {
      const item = parseLine(line).find((candidate) => candidate.kind === "usage");
      expect(item ? { totalCost: (item as any).totalCost, tokens: (item as any).tokens } : null).toEqual(usage);
    }
  });

  it("reads Codex's limits and token breakdowns as Swift does", () => {
    for (const { snapshot, limits } of G.usage.codexLimits) expect(limitsOf(codexRateLimits(snapshot, G.usage.seen))).toEqual(limits);
    for (const { breakdown, tokens } of G.usage.codexTokens) expect(codexTokens(breakdown)).toEqual(tokens);
  });

  it("adds up spending day by day as Swift's spending.json has it", () => {
    let spending = freshSpending("2026-10-24");
    for (const step of G.usage.spending) {
      spending = addSpending(spending, step.amount, step.tokens, step.bot, new Date(swiftToMs(step.at)));
      expect(spending).toEqual(step.spending);
    }
  });
});

describe("result pages' preview cards (PagePreview.swift)", () => {
  const P = G.preview;
  // The same files under a folder of this test's own; Swift's paths, scheme and change dates put in for ours.
  const root = realpathSync(tempDir("5c-preview"));
  for (const [file, text] of [["p/.bot/artifacts/report.html", "<!doctype html><h1>報告</h1><ul><li>One</li><li>Two</li></ul>"], ["p/.bot/artifacts/sub/chart.HTM", "<p>chart</p>"],
    ["p/site/index.html", "<p>site</p>"], ["p/.bot/artifacts/notes.txt", "notes"], ["p/.bot/artifacts/My Report 2.html", "<p>two</p>"]] as const) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  mkdirSync(join(root, "p/.bot/artifacts/folder.html"), { recursive: true });
  const ours = (text: string) => text.replaceAll(P.root, root).replaceAll("ccb-preview://page", "botling-card://preview").replace(/\?v=\d+/g, "");
  const same = (text: string) => text.replace(/\?v=\d+/g, "");

  it("gives the card 1.x's data: path, url, name, title, missing, and where its frame loads the page from", () => {
    for (const { data, card } of P.cards) expect(same(cardData(ours(data)))).toBe(ours(card));
  });

  it("draws a card for each result page a message links to (at most three, each once, not one a card shows already)", () => {
    for (const { text, cards, skipping } of P.linked) {
      // 2026-11-21: a link's card is a button, not the 1.x live preview: the same data without `src`, plus the report kind.
      const asButton = (card: string) => { const data = JSON.parse(ours(card)); delete data.src; data.report = /\.(md|markdown)$/i.test(data.path) ? "md" : "html"; return data; };
      expect(linkedCards(ours(text)).map((card) => JSON.parse(same(card)))).toEqual(cards.map(asButton));
      expect(linkedCards(ours(text), [join(root, "p/.bot/artifacts/report.html")]).map((card) => JSON.parse(same(card)))).toEqual(skipping.map(asButton));
    }
  });

  it("a spec made before from a preview card still sends Maintainer the page's words (replyPages with the spec's page)", () => {
    const page = join(root, "p/.bot/artifacts/My Report 2.html");
    const record = { id: "00000000-0000-4000-8000-0000000000C1", role: "bot", text: ours("Here: [競品比較](file://" + P.root + "/p/.bot/artifacts/report.html)"), date: 800_000_000 } as never;
    expect(replyPages(record, page)).toEqual(P.pages.map((entry: any) => ({ path: ours(entry.path), text: entry.text })));
  });

  it("recognizes exact 1.x shipped copies for migration and retains their data documentation", () => {
    expect(OLDER_PREVIEW_TEMPLATES[0]).toBe(P.template);
    expect(OLDER_PREVIEW_ABOUTS).toEqual([P.about]);
    // The shipped usage text is the 1.x text with the two tag lines right after its first line, nothing else changed.
    const lines = P.about.split("\n");
    expect(PREVIEW_ABOUT).toBe([lines[0], "Built-in: yes", "Built-in order: 3", ...lines.slice(1)].join("\n"));
    expect(OLDER_PREVIEW_TEMPLATES.slice(1)).toEqual(P.olderTemplates);
  });

  // Since step M11 the card is botling.cards' and the library is no longer seeded (builtin-plugins.test.ts).

  it("previews only bot/notice links with the library present, omitting a page already explicitly shown", () => {
    const path = join(root, "p/.bot/artifacts/report.html");
    const text = `[Report](file://${path})`;
    for (const role of ["bot", "notice"]) expect(previewCards({ role, text }, true)).toHaveLength(1);
    expect(previewCards({ role: "user", text }, true)).toBeNull();
    expect(previewCards({ role: "bot", text }, false)).toBeNull();
    expect(previewCards({ role: "bot", text, displays: [{ name: "網頁預覽卡片", data: JSON.stringify({ path }) }] }, true)).toBeNull();
  });

  it("serves only files inside an artifacts folder, through symlinks; a page encoded or climbing out is refused", () => {
    const page = join(root, "p/.bot/artifacts/report.html");
    expect(previewFile(previewURL(page, 5))).toBe(page);
    expect(previewFile(previewURL(join(root, "p/.bot/artifacts/My Report 2.html")))).toBe(join(root, "p/.bot/artifacts/My Report 2.html"));
    expect(previewFile(previewURL(join(root, "p/site/index.html")))).toBeNull();
    symlinkSync(join(root, "p/site/index.html"), join(root, "p/.bot/artifacts/escape.html"));
    expect(previewFile(previewURL(join(root, "p/.bot/artifacts/escape.html")))).toBeNull();
    expect(previewFile(`botling-card://preview${root}/p/.bot/artifacts/../../site/index.html`)).toBeNull();
    expect(previewFile(`botling-card://preview${root}/p/.bot/artifacts/%2E%2E/%2E%2E/site/index.html`)).toBeNull();
    expect(previewFile(`botling-card://other${page}`)).toBeNull();
    expect(previewFile(previewURL(join(root, "p/.bot/artifacts/none.html")))).toBeNull();
    expect(previewFile(previewURL(join(root, "p/.bot/artifacts/folder.html")))).toBeNull();
  });
});
