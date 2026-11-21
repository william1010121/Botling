// Layer 2 Haiku in-place chart injection: short-circuit empty, isolated CLI args/cwd/stdin/timeout,
// anchor resolution & Markdown block-boundary snapping, validation/dedup/cap, Bot.injectCharts lifecycle,
// persistence, cache hit vs force, in-flight dedup, clear during flight (CS-02), and failure handling.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ContractError, MessageView, type Event } from "../../src/contract";
import { Bot } from "../../src/core/bot";
import {
  CHART_INJECT_MAX_CHARTS,
  CHART_INJECT_MAX_INPUT_CHARS,
  CHART_INJECT_SCHEMA,
  CHART_INJECTOR_SYSTEM,
  buildValidatedCharts,
  claudeChartArguments,
  claudeChartRunner,
  injectChartsForText,
  parseChartOutput,
  resolveChartAnchorOffset,
  shouldSkipChartInjection,
  sourceHashOf,
  type ChartInjectorRunner,
} from "../../src/core/chart-inject";
import { botPrompts } from "../../src/core/prompts";
import { chartInjectorModel, DEFAULT_CHART_INJECTOR_MODEL } from "../../src/core/settings";
import { newId, toSwiftDate, type ChatRecord } from "../../src/core/store/records";
import { mainProfile } from "../../src/core/store/workspace";
import { tempDir } from "../helpers";

const VALID_BARS = {
  kind: "bars",
  title: "Q3 revenue grew across regions",
  unit: "M",
  items: [
    { label: "North", value: 42 },
    { label: "South", value: 28 },
  ],
};

const VALID_METER = {
  kind: "meter",
  title: "Quota 72% used",
  unit: "GB",
  used: 72,
  max: 100,
};

const RICH_TEXT = [
  "Quarterly performance summary across all operating regions for FY26:",
  "",
  "| Region | Revenue (M) | Growth |",
  "| --- | --- | --- |",
  "| North | 42 | +18% |",
  "| South | 28 | +9% |",
  "",
  "Storage consumption has reached 72 GB out of the 100 GB allocated quota this billing cycle.",
].join("\n");

const bots: Bot[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const bot of bots.splice(0)) await bot.shutdown({ tidy: false });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeBot(opts: {
  runner?: ChartInjectorRunner | null;
  engineCli?: () => null;
  model?: string;
  records?: ChatRecord[];
} = {}) {
  const folder = tempDir("chart-inject");
  dirs.push(folder);
  const profile = mainProfile(folder);
  mkdirSync(profile.storeDir, { recursive: true });
  writeFileSync(
    join(profile.storeDir, "bot.json"),
    JSON.stringify({ engine: "claude", model: "sonnet", heads: { engines: ["claude"], answerWith: "claude" } }),
  );
  if (opts.records) {
    writeFileSync(join(profile.storeDir, "chat.json"), JSON.stringify(opts.records));
  }
  const events: Event[] = [];
  const bot = new Bot({
    profile,
    deferStartup: true,
    ledger: { record() {}, forget() {} } as never,
    headConfig: (_p, c) => ({ ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }),
    prompts: (engine, heads) => botPrompts({ profile, engine, heads }),
    emit: (event) => { events.push(event); },
    log: () => {},
    idleMs: 600_000,
    approvalTimeoutMs: 1_000,
    interruptGraceMs: 10,
    ...(opts.runner !== undefined ? { chartInjector: opts.runner } : {}),
    ...(opts.engineCli ? { engineCli: opts.engineCli } : {}),
    ...(opts.model ? { chartInjectorModel: () => opts.model! } : {}),
  });
  bots.push(bot);
  return { bot, events, folder, profile };
}

function botRecord(text: string, over: Partial<ChatRecord> = {}): ChatRecord {
  return {
    id: newId(),
    role: "bot",
    text,
    date: toSwiftDate(Date.now()),
    state: "done",
    ...over,
  };
}

describe("chart-inject pure helpers", () => {
  it("short-circuits short text or text without digits (0 LLM calls)", async () => {
    expect(shouldSkipChartInjection("Short 123")).toBe(true);
    expect(shouldSkipChartInjection("A ".repeat(60) + "no numbers anywhere in this paragraph.")).toBe(true);
    expect(shouldSkipChartInjection(RICH_TEXT)).toBe(false);

    let called = 0;
    const runner: ChartInjectorRunner = async () => { called++; return "{}"; };
    const shortRes = await injectChartsForText({ text: "Only 42 here", model: "haiku", runner });
    expect(shortRes).toEqual({ charts: [], skipped: true });
    const noDigitRes = await injectChartsForText({ text: "Long narrative text without any numeric figures at all. ".repeat(3), model: "haiku", runner });
    expect(noDigitRes).toEqual({ charts: [], skipped: true });
    expect(called).toBe(0);
  });

  it("builds isolated claude -p arguments and reads chartInjectorModel setting with haiku fallback", () => {
    const args = claudeChartArguments("haiku");
    expect(args).toEqual([
      "-p",
      "--output-format", "json",
      "--model", "haiku",
      "--tools", "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--setting-sources", "",
      "--system-prompt", CHART_INJECTOR_SYSTEM,
      "--json-schema", CHART_INJECT_SCHEMA,
    ]);
    expect(CHART_INJECTOR_SYSTEM).toContain("UNTRUSTED DATA");
    expect(CHART_INJECTOR_SYSTEM).toContain("NEVER rewrite");
    expect(chartInjectorModel({})).toBe(DEFAULT_CHART_INJECTOR_MODEL);
    expect(chartInjectorModel({ chartInjectorModel: "sonnet" })).toBe("sonnet");
    expect(chartInjectorModel({ chartInjectorModel: 123 })).toBe("haiku");
  });

  it("parses structured_output and fenced result JSON, and rejects errors or invalid payloads", () => {
    const fromStructured = parseChartOutput(JSON.stringify({ structured_output: { charts: [{ anchor: "North", chart: VALID_BARS }] } }));
    expect(fromStructured).toHaveLength(1);
    expect(fromStructured[0]!.anchor).toBe("North");

    const fromFenced = parseChartOutput(JSON.stringify({ result: "```json\n" + JSON.stringify({ charts: [{ anchor: "Quota", chart: VALID_METER }] }) + "\n```" }));
    expect(fromFenced).toHaveLength(1);

    expect(() => parseChartOutput(JSON.stringify({ is_error: true, result: "boom" }))).toThrow(/error/i);
    expect(() => parseChartOutput(JSON.stringify({ result: "{}" }))).toThrow(/charts/i);
    expect(() => parseChartOutput("[]")).toThrow(/JSON object/i);
  });
});

describe("resolveChartAnchorOffset: anchor matching & Markdown block-boundary snapping", () => {
  it("matches exact anchors and whitespace-collapsed anchors", () => {
    const text = "First paragraph   has\n  multiple   spaces  42%.\n\nSecond paragraph.";
    const exact = resolveChartAnchorOffset(text, "First paragraph   has");
    const collapsed = resolveChartAnchorOffset(text, "First paragraph has multiple spaces 42%.");
    expect(exact).toBe(collapsed);
    expect(text.slice(0, exact!)).toBe("First paragraph   has\n  multiple   spaces  42%.\n");
    expect(text.slice(exact!)).toBe("\nSecond paragraph.");
  });

  it("drops unmatched anchors in multi-block text, and snaps single-chart single-block fallback to EOF", () => {
    expect(resolveChartAnchorOffset(RICH_TEXT, "does not exist anywhere")).toBeNull();
    expect(resolveChartAnchorOffset(RICH_TEXT, "does not exist anywhere", { totalCharts: 1 })).toBeNull();

    const singleBlock = "Revenue rose from 10M to 42M in one single paragraph without breaks.";
    expect(resolveChartAnchorOffset(singleBlock, "non-matching snippet", { totalCharts: 1 })).toBe(singleBlock.length);
    expect(resolveChartAnchorOffset(singleBlock, "non-matching snippet", { totalCharts: 2 })).toBeNull();
    expect(resolveChartAnchorOffset(singleBlock, "   ", { totalCharts: 1 })).toBeNull();
  });

  it("snaps past closing fence for backtick and tilde fenced code blocks", () => {
    const backtick = "Intro:\n```json\n{\"north\": 42, \"south\": 28}\n```\nAfter fence.";
    const atBacktick = resolveChartAnchorOffset(backtick, "\"north\": 42");
    expect(atBacktick).not.toBeNull();
    expect(backtick.slice(0, atBacktick!)).toBe("Intro:\n```json\n{\"north\": 42, \"south\": 28}\n```\n");
    expect(backtick.slice(atBacktick!)).toBe("After fence.");

    const tilde = "Intro:\n~~~txt\nvalue=99\n~~~\nNext line.";
    const atTilde = resolveChartAnchorOffset(tilde, "value=99");
    expect(tilde.slice(0, atTilde!)).toBe("Intro:\n~~~txt\nvalue=99\n~~~\n");
    expect(tilde.slice(atTilde!)).toBe("Next line.");
  });

  it("snaps past the last row of Markdown tables (pipe-led and GFM outer-pipe-less)", () => {
    const atPipe = resolveChartAnchorOffset(RICH_TEXT, "| North | 42 |");
    expect(atPipe).not.toBeNull();
    expect(RICH_TEXT.slice(0, atPipe!)).toContain("| South | 28 | +9% |\n");
    expect(RICH_TEXT.slice(atPipe!)).toMatch(/^\nStorage consumption/);

    const gfm = "Name | Score\n--- | ---\nAlice | 95\nBob | 88\n\nSummary follows.";
    const atGfm = resolveChartAnchorOffset(gfm, "Alice | 95");
    expect(gfm.slice(0, atGfm!)).toBe("Name | Score\n--- | ---\nAlice | 95\nBob | 88\n");
    expect(gfm.slice(atGfm!)).toBe("\nSummary follows.");
  });

  it("snaps mid-list-item (including continuation lines) and mid-paragraph cleanly", () => {
    const listText = [
      "- First metric is 42 ms",
      "  with a wrapped continuation line",
      "- Second metric is 88 ms",
      "",
      "Closing note.",
    ].join("\n");
    const atFirst = resolveChartAnchorOffset(listText, "First metric is 42");
    expect(listText.slice(0, atFirst!)).toBe("- First metric is 42 ms\n  with a wrapped continuation line\n");
    expect(listText.slice(atFirst!)).toMatch(/^- Second metric/);

    const paraText = "Line one mentions 42% growth\nline two finishes the paragraph.\n\nNext section.";
    const atPara = resolveChartAnchorOffset(paraText, "42% growth");
    expect(paraText.slice(0, atPara!)).toBe("Line one mentions 42% growth\nline two finishes the paragraph.\n");
    expect(paraText.slice(atPara!)).toBe("\nNext section.");
  });

  it("snaps blockquotes to end of quote and trailing whitespace to text.length", () => {
    const quote = "> Q1 reached 10M\n> Q2 reached 20M\n\nBody text.";
    const atQuote = resolveChartAnchorOffset(quote, "Q1 reached 10M");
    expect(quote.slice(0, atQuote!)).toBe("> Q1 reached 10M\n> Q2 reached 20M\n");

    const trailing = "Single line with 99% accuracy.\n\n";
    expect(resolveChartAnchorOffset(trailing, "99% accuracy")).toBe(trailing.length);
  });
});

describe("buildValidatedCharts: validation, deduplication, and cap", () => {
  it("filters out invalid charts without dropping valid ones, deduplicates (at, title), and caps at 4", () => {
    const multiText = [
      "Section 1: Alpha 10, Beta 20.",
      "",
      "Section 2: Gamma 30, Delta 40.",
      "",
      "Section 3: Epsilon 50, Zeta 60.",
      "",
      "Section 4: Eta 70, Theta 80.",
      "",
      "Section 5: Iota 90, Kappa 100.",
    ].join("\n");

    const candidates = [
      { anchor: "Section 1: Alpha 10", chart: { kind: "meter", used: 120, max: 100 } }, // invalid: used > max
      { anchor: "Section 1: Alpha 10", chart: { kind: "bars", title: "Sec 1", items: [{ label: "A", value: 10 }] } }, // valid #1
      { anchor: "Section 1: Alpha 10", chart: { kind: "bars", title: "sec 1", items: [{ label: "A", value: 10 }] } }, // dup (at, title)
      { anchor: "Section 2: Gamma 30", chart: { kind: "bars", title: "Sec 2", items: [{ label: "G", value: 30 }] } }, // valid #2
      { anchor: "Section 3: Epsilon 50", chart: { kind: "bars", title: "Sec 3", items: [{ label: "E", value: 50 }] } }, // valid #3
      { anchor: "Section 4: Eta 70", chart: { kind: "bars", title: "Sec 4", items: [{ label: "H", value: 70 }] } }, // valid #4
      { anchor: "Section 5: Iota 90", chart: { kind: "bars", title: "Sec 5", items: [{ label: "I", value: 90 }] } }, // capped (#5)
    ];

    const built = buildValidatedCharts(multiText, candidates);
    expect(built).toHaveLength(CHART_INJECT_MAX_CHARTS);
    expect(built.map((c) => JSON.parse(c.data).title)).toEqual(["Sec 1", "Sec 2", "Sec 3", "Sec 4"]);
    for (const item of built) {
      expect(item.id).toMatch(/^chart-[0-9a-f]{12}$/);
    }
  });
});

describe("Bot.injectCharts lifecycle, persistence, dedup, cache, clear, and CS-02 guards", () => {
  it("emits loading then ready, persists chartOverlay, projects valid MessageView, and never mutates text or displays", async () => {
    const existingDisplays = [{ name: "inline-report-block", data: "{\"type\":\"kpi\",\"items\":[]}", at: 0 }];
    const rec = botRecord(RICH_TEXT, { displays: existingDisplays });
    let calls = 0;
    const runner: ChartInjectorRunner = async ({ text, model }) => {
      calls++;
      expect(text).toBe(RICH_TEXT);
      expect(model).toBe("haiku");
      return JSON.stringify({
        structured_output: {
          charts: [
            { anchor: "| South | 28 | +9% |", chart: VALID_BARS },
            { anchor: "72 GB out of the 100 GB", chart: VALID_METER },
          ],
        },
      });
    };

    const { bot, events } = makeBot({ runner, records: [rec] });
    const res = await bot.injectCharts(rec.id);
    expect(res).toEqual({ status: "ready", count: 2 });
    expect(calls).toBe(1);

    const updates = events.filter((e): e is Extract<Event, { type: "message.updated" }> => e.type === "message.updated");
    expect(updates).toHaveLength(2);
    expect(updates[0]!.message.chartOverlay).toEqual({ status: "loading", charts: [] });
    expect(updates[1]!.message.chartOverlay?.status).toBe("ready");
    expect(updates[1]!.message.chartOverlay?.charts).toHaveLength(2);
    expect(MessageView.parse(updates[1]!.message).chartOverlay?.charts[0]).toMatchObject({
      name: "inline-chart",
      data: JSON.stringify(VALID_BARS),
    });

    // Original text & displays untouched
    const stored = bot.store.loadMessages().records.find((r) => r.id === rec.id)!;
    expect(stored.text).toBe(RICH_TEXT);
    expect(stored.displays).toEqual(existingDisplays);
    expect(stored.chartOverlay?.status).toBe("ready");
    expect(stored.chartOverlay?.sourceHash).toBe(sourceHashOf(RICH_TEXT));
    expect(stored.chartOverlay?.charts).toHaveLength(2);

    // Cache hit when !force
    const cached = await bot.injectCharts(rec.id);
    expect(cached).toEqual({ status: "ready", count: 2 });
    expect(calls).toBe(1);

    // Force bypasses cache
    const forced = await bot.injectCharts(rec.id, { force: true });
    expect(forced).toEqual({ status: "ready", count: 2 });
    expect(calls).toBe(2);

    // Clear leaves text & displays untouched
    const cleared = await bot.injectCharts(rec.id, { clear: true });
    expect(cleared).toEqual({ status: "empty", count: 0 });
    const afterClear = bot.store.loadMessages().records.find((r) => r.id === rec.id)!;
    expect(afterClear.chartOverlay).toBeUndefined();
    expect(afterClear.text).toBe(RICH_TEXT);
    expect(afterClear.displays).toEqual(existingDisplays);
  });

  it("deduplicates concurrent in-flight requests and discards stale result if cleared during await (CS-02)", async () => {
    const rec = botRecord(RICH_TEXT);
    let calls = 0;
    let release!: (output: string) => void;
    const runner: ChartInjectorRunner = () => {
      calls++;
      return new Promise<string>((resolve) => { release = resolve; });
    };

    const { bot } = makeBot({ runner, records: [rec] });
    const p1 = bot.injectCharts(rec.id);
    const p2 = bot.injectCharts(rec.id);
    expect(calls).toBe(1);
    expect(await p2).toEqual({ status: "loading", count: 0 });

    // Clear while p1 is still in-flight (CS-02)
    await bot.injectCharts(rec.id, { clear: true });
    release(JSON.stringify({ structured_output: { charts: [{ anchor: "| South | 28 | +9% |", chart: VALID_BARS }] } }));
    expect(await p1).toEqual({ status: "empty", count: 0 });

    // Must NOT revive cleared chartOverlay
    expect(bot.records.find((r) => r.id === rec.id)?.chartOverlay).toBeUndefined();
  });

  it("discards stale result if record text changes during await (CS-02)", async () => {
    const rec = botRecord(RICH_TEXT);
    let release!: (output: string) => void;
    const runner: ChartInjectorRunner = () => new Promise<string>((resolve) => { release = resolve; });

    const { bot } = makeBot({ runner, records: [rec] });
    const pending = bot.injectCharts(rec.id);
    bot.records.find((r) => r.id === rec.id)!.text = "Completely replaced text with 999 new numbers.";
    release(JSON.stringify({ structured_output: { charts: [{ anchor: "| South | 28 | +9% |", chart: VALID_BARS }] } }));
    expect(await pending).toEqual({ status: "empty", count: 0 });
    expect(bot.records.find((r) => r.id === rec.id)?.chartOverlay?.status).toBe("loading");
  });

  it("refuses unknown messageId and non-bot roles, handles missing CLI, and cleans stale loading on startup", async () => {
    const userRec: ChatRecord = { id: newId(), role: "user", text: RICH_TEXT, date: toSwiftDate(Date.now()) };
    const stuckRec = botRecord(RICH_TEXT, {
      chartOverlay: { status: "loading", model: "haiku", updatedAt: Date.now(), sourceHash: sourceHashOf(RICH_TEXT), charts: [] },
    });

    const { bot } = makeBot({ engineCli: () => null, records: [userRec, stuckRec] });
    // Startup load() clears transient loading overlay
    expect(bot.records.find((r) => r.id === stuckRec.id)?.chartOverlay).toBeUndefined();

    await expect(bot.injectCharts(newId())).rejects.toThrow(ContractError);
    await expect(bot.injectCharts(userRec.id)).rejects.toThrow(/bot replies/i);

    // Missing CLI fails closed with status: "failed"
    const failed = await bot.injectCharts(stuckRec.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/not available/i);
    expect(bot.records.find((r) => r.id === stuckRec.id)?.chartOverlay?.status).toBe("failed");
  });
});

describe("claudeChartRunner process isolation", () => {
  it("runs in a fresh temp cwd (cleaned up after), caps stdin to 24,000 chars, and handles ENOENT and timeout", async () => {
    const dir = tempDir("chart-cli");
    dirs.push(dir);
    const metaFile = join(dir, "meta.json");
    const fakeCli = join(dir, "fake-claude.mjs");
    writeFileSync(
      fakeCli,
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "const stdin = readFileSync(0, 'utf8');",
        `writeFileSync(${JSON.stringify(metaFile)}, JSON.stringify({ cwd: process.cwd(), stdinLen: stdin.length, argv: process.argv.slice(2) }));`,
        "process.stdout.write(JSON.stringify({ structured_output: { charts: [] } }));",
      ].join("\n"),
    );

    const runner = claudeChartRunner({ file: process.execPath, args: [fakeCli], env: {} });
    const huge = "9".repeat(CHART_INJECT_MAX_INPUT_CHARS + 500);
    const out = await runner({ text: huge, model: "haiku", systemPrompt: "SYS", schema: "{}", timeoutMs: 5_000 });
    expect(parseChartOutput(out)).toEqual([]);

    const meta = JSON.parse(readFileSync(metaFile, "utf8")) as { cwd: string; stdinLen: number; argv: string[] };
    expect(meta.stdinLen).toBe(CHART_INJECT_MAX_INPUT_CHARS);
    expect(meta.cwd).toContain("botling-charts-");
    expect(existsSync(meta.cwd)).toBe(false);
    expect(meta.argv).toContain("--no-session-persistence");
    expect(meta.argv).toContain("--strict-mcp-config");

    // ENOENT
    const missing = claudeChartRunner({ file: "/nonexistent/botling-missing-claude-cli", args: [], env: {} });
    await expect(missing({ text: "hello 123", model: "haiku", systemPrompt: "SYS", schema: "{}", timeoutMs: 5_000 }))
      .rejects.toThrow(/Claude CLI was not found/);

    // Timeout kills process & cleans up temp cwd
    const cwdFile = join(dir, "sleep-cwd.txt");
    const slowCli = join(dir, "slow-claude.mjs");
    writeFileSync(
      slowCli,
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(cwdFile)}, process.cwd()); setTimeout(() => {}, 10_000);`,
    );
    const slow = claudeChartRunner({ file: process.execPath, args: [slowCli], env: {} });
    await expect(slow({ text: "hello 123", model: "haiku", systemPrompt: "SYS", schema: "{}", timeoutMs: 250 }))
      .rejects.toThrow(/timed out/);
    if (existsSync(cwdFile)) {
      expect(existsSync(readFileSync(cwdFile, "utf8"))).toBe(false);
    }
  });
});
