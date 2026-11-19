// Inline report blocks and charts in the chat (2026-11-17): the built-in components every bot has (the `Built-in: yes` tag of an about.md; off every
// list and every limit), the guidance and the "by size" report rule that go first to the bots settings.json `inlineBlockGuidance` names, and the
// examples they carry. The tag is Maintainer's switch: nothing in the app names a built-in, and a tag change never rewrites a bot's cached front.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error jsdom ships without .d.ts
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { runCli } from "../../reports/cli";
import { BotCards } from "../../src/core/bot/cards";
import { COMPONENT_LIMIT, ComponentLibrary, builtInTag, componentKnowledgeFor, countedComponents, knowledgeChanges, knowledgeFull } from "../../src/core/components/library";
import { AGY_REPLY_REMINDER } from "../../src/core/agent/agy-acp";
import { CARD_CHART_RULE, REPLY_SHAPE_RULE, INLINE_BLOCK_GUIDANCE, INLINE_EXAMPLES, INLINE_HANDOFF_SENTENCE, headWritesCards, RESULTS_LIST, RESULTS_LIST_INLINE, REPORT_RULE_ALL_TO_PAGE, REPORT_RULE_BY_CARD, REPORT_RULE_BY_SIZE, inlineBlocksFor } from "../../src/core/inline-blocks";
import { MaintainerDesk } from "../../src/core/maintainer";
import { pluginGuideFiles } from "../../src/core/plugin-guide-text";
import { launchSettings } from "../../src/core/settings";
import { botPrompts, desktopPrompts, type ReportTool } from "../../src/core/prompts";
import { CARD_TAG_RULE } from "../../src/core/card-rule";
import { cardSystemPrompt } from "../../src/core/worker-cards";
import { REPORT_SECTION, reportSections } from "../report-section";
import { tempDir } from "../helpers";

const cardsFolder = new URL("../../builtin-plugins/botling.cards/components", import.meta.url).pathname;
const tool: ReportTool = { command: "report-cmd", docs: "/x/report-blocks.md" };
const profile = (role: "main" | "manager" | "bot" = "manager") => ({ name: "P", role, folder: "/tmp/p", memoryPath: role === "main" ? "memory.md" : ".bot/memory.md", job: null });
const folder = () => realpathSync(mkdtempSync(join(tmpdir(), "inline-blocks-")));

describe("settings.json inlineBlockGuidance: who gets the guidance", () => {
  it("by default only the Botling source project (a folder with desktop/src/core/prompts.ts)", () => {
    const source = folder(), other = folder();
    mkdirSync(join(source, "desktop", "src", "core"), { recursive: true });
    writeFileSync(join(source, "desktop", "src", "core", "prompts.ts"), "");
    expect(inlineBlocksFor(undefined, source)).toBe(true);
    expect(inlineBlocksFor({}, source)).toBe(true);
    expect(inlineBlocksFor({}, other)).toBe(false);
    expect(inlineBlocksFor({}, null)).toBe(false);
    // A malformed value is the default, not "all".
    expect(inlineBlocksFor({ inlineBlockGuidance: 7 }, other)).toBe(false);
    expect(inlineBlocksFor({ inlineBlockGuidance: { all: true } }, other)).toBe(false);
  });
  it('"all" opens it to every bot, "off" to none (even the source project)', () => {
    const source = folder();
    mkdirSync(join(source, "desktop", "src", "core"), { recursive: true });
    writeFileSync(join(source, "desktop", "src", "core", "prompts.ts"), "");
    expect(inlineBlocksFor({ inlineBlockGuidance: "all" }, folder())).toBe(true);
    expect(inlineBlocksFor({ inlineBlockGuidance: "all" }, null)).toBe(true);
    expect(inlineBlocksFor({ inlineBlockGuidance: "off" }, source)).toBe(false);
  });
  it("a list names project folders by real path: a symlink, a trailing slash and a not-yet-existing subfolder all fold", () => {
    const a = folder(), b = folder(), link = join(folder(), "link");
    symlinkSync(a, link);
    const list = { inlineBlockGuidance: [a, "", 3] };
    expect(inlineBlocksFor(list, a)).toBe(true);
    expect(inlineBlocksFor(list, `${a}/`)).toBe(true);
    expect(inlineBlocksFor(list, link)).toBe(true);
    expect(inlineBlocksFor(list, b)).toBe(false);
    expect(inlineBlocksFor({ inlineBlockGuidance: [link] }, a)).toBe(true);
    expect(inlineBlocksFor({ inlineBlockGuidance: [join(a, "not", "yet")] }, join(link, "not", "yet"))).toBe(true);
    // The nearest existing ancestor can be "/" itself: the first letter of the missing part must survive (it was cut once).
    expect(inlineBlocksFor({ inlineBlockGuidance: ["/inline-blocks-missing-top/x"] }, "/inline-blocks-missing-top/x")).toBe(true);
    expect(inlineBlocksFor({ inlineBlockGuidance: ["/inline-blocks-missing-top/x"] }, "/nline-blocks-missing-top/x")).toBe(false);
    expect(inlineBlocksFor({ inlineBlockGuidance: ["/inline-blocks-missing-top/x"] }, "/oline-blocks-missing-top/x")).toBe(false);
    // An empty or blank entry names nothing (resolve("") is the working folder: it must not match a bot that sits there).
    expect(inlineBlocksFor({ inlineBlockGuidance: ["", "   "] }, process.cwd())).toBe(false);
    // A list does not fall back to the default: the source project is in only when it is named.
    expect(inlineBlocksFor({ inlineBlockGuidance: [] }, a)).toBe(false);
  });
});

describe("the guidance in the prompt", () => {
  const withIt = (engine: "claude" | "codex" | "agy", role: "main" | "manager" | "bot" = "manager") => botPrompts({ profile: profile(role), engine, inlineBlocks: true }).system;
  const without = (engine: "claude" | "codex" | "agy" = "claude") => botPrompts({ profile: profile(), engine }).system;

  it("is told to a bot that has it: the rule, no request needed, and the results list without comparisons", () => {
    for (const engine of ["claude", "codex"] as const) for (const role of ["main", "manager", "bot"] as const) {
      const text = withIt(engine, role);
      expect(text).toContain(INLINE_BLOCK_GUIDANCE);
      expect(text).toContain("yours to use, no request needed");
      expect(text).toContain("A block is not a sentence");
      expect(text).toContain("a report page is made only when the user explicitly asks for a report or a page, or after you asked in the chat and they agreed");
      // The no-lookup sentence covers only the shown examples; any other kind or type is looked up first (2026-11-18: a bot guessed a waterfall as `items`).
      expect(text).toContain("the examples below need no usage lookup");
      expect(text).toContain("for any other kind or type call app_component_usage first");
      expect(text).not.toContain("so you need no usage lookup");
      // The main bot's results rule is its own line (it hands work over), without the list.
      if (role !== "main") {
        // Inline is the default and comes first; a page is for screenshots, previews or a page the user asks for (or agrees to after the bot asks in the chat); never for length.
        expect(text).toContain(`${RESULTS_LIST_INLINE} go into one `);
        // The wording itself, not only the constant by value (review mutants M7, M9 survived): inline by default, and what still goes to a page.
        expect(RESULTS_LIST_INLINE).toContain("go inline in the chat by default");
        for (const page of ["screenshots", "previews", "pages the user asks for", "agrees to after you ask in the chat"]) expect(RESULTS_LIST_INLINE).toContain(page);
        expect(RESULTS_LIST_INLINE).not.toMatch(/long/);
        expect(text).not.toContain(RESULTS_LIST);
      }
      expect(text).toContain("every bot has them, and no request to Maintainer is needed to show one");
      expect(text).toContain("is not a request either: it is yours to use");
      // Components still belong to Maintainer otherwise.
      expect(text).toContain('belong to "Maintainer"');
    }
  });
  it("is told to nobody else: the prompt is byte for byte what it was", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      const text = botPrompts({ profile: profile(), engine }).system;
      expect(text).not.toContain("Inline blocks");
      expect(text).not.toContain("inline-report-block");
      expect(botPrompts({ profile: profile(), engine, inlineBlocks: false }).system).toBe(text);
    }
    expect(without()).toContain(RESULTS_LIST);
  });
  it("Antigravity draws no components: even asked for, it gets neither the guidance nor the shorter list", () => {
    expect(withIt("agy")).toBe(without("agy"));
  });
  it("sits in the cacheable, stable part: the same for any profile name, memory or folder, and about 800 tokens (the chart rule, 2026-11-18, replaced the old chart sentence at about +55; one example per chart kind, +~160; the progress reply rule, 2026-11-19, +~215)", () => {
    const a = botPrompts({ profile: profile("bot"), inlineBlocks: true }).system;
    const b = botPrompts({ profile: { ...profile("bot"), name: "Other", folder: "/somewhere/else" }, inlineBlocks: true }).system;
    expect(a).toContain(INLINE_BLOCK_GUIDANCE);
    expect(b).toContain(INLINE_BLOCK_GUIDANCE);
    expect(INLINE_BLOCK_GUIDANCE.length).toBeLessThan(3600);
  });
  /** The example lines of the guidance: `label: {json}`, one block each. */
  const examples = () => INLINE_BLOCK_GUIDANCE.split("\n").slice(1).map((line) => ({ line, json: JSON.parse(/: (\{.*\})$/.exec(line)![1]!) }));
  /** Draws a chart with inline-chart's own template (the real validator and drawer) in jsdom: what the chat would show. */
  function drawChart(chart: unknown) {
    const html = readFileSync(join(cardsFolder, "inline-chart", "template.html"), "utf8");
    const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
      runScripts: "dangerously",
      beforeParse(window: unknown) { (window as unknown as { ccb: unknown }).ccb = { data: JSON.stringify(chart), setStatus() {}, onData() {} }; },
    });
    const root = dom.window.document.getElementById("root")!;
    const result = { error: root.querySelector(".err")?.textContent ?? null, drawn: root.querySelector(".ch") !== null };
    dom.window.close();
    return result;
  }

  it("carries one example per kind it names: five report blocks and four inline-chart kinds (bars, waterfall, dumbbell, line), each a one-line block its drawer accepts", () => {
    const all = examples().map((entry) => entry.json);
    // A report block has a `type`, an inline-chart a `kind`.
    expect(all.map((block) => block.type ?? block.kind)).toEqual(["kpi", "progress", "options", "steps", "bars", "waterfall", "dumbbell", "line", "flowchart"]);
    for (const block of all) expect(typeof block.title).toBe("string");
    const blocks = all.filter((block) => block.type !== undefined);
    const charts = all.filter((block) => block.kind !== undefined);
    expect(blocks).toHaveLength(5);
    expect(charts).toHaveLength(4);
    // The guidance names exactly the kinds it gives an example for (a kind named without one is guessed: waterfall `items` instead of `steps`, 2026-11-18).
    const named = /\(kind ([a-z, ]+?) or ([a-z]+)\)/.exec(INLINE_BLOCK_GUIDANCE)!;
    expect([...named[1]!.split(", "), named[2]!].sort()).toEqual(charts.map((chart) => chart.kind).sort());
    // Each chart follows inline-chart's about.md (a known kind) and is drawn by its real template without the error card.
    const about = readFileSync(join(cardsFolder, "inline-chart", "about.md"), "utf8");
    for (const chart of charts) {
      expect(about).toContain(`\`${chart.kind}\``);
      const drawn = drawChart(chart);
      expect(drawn.error, `${chart.kind}: ${drawn.error}`).toBeNull();
      expect(drawn.drawn, chart.kind).toBe(true);
    }
    // The field each kind needs (the one a bot got wrong): bars `items`, waterfall `steps`, dumbbell `rows`, line `x` + `series`.
    const byKind = (kind: string) => charts.find((chart) => chart.kind === kind)!;
    expect(Array.isArray(byKind("bars").items)).toBe(true);
    expect(Array.isArray(byKind("waterfall").steps)).toBe(true);
    expect(Array.isArray(byKind("dumbbell").rows)).toBe(true);
    expect(Array.isArray(byKind("line").x) && Array.isArray(byKind("line").series)).toBe(true);
    // The base of the bars example is one of its items.
    expect(byKind("bars").items.map((item: { label: string }) => item.label)).toContain(byKind("bars").base);
    // The five report blocks pass the report command's own check.
    const dir = tempDir("inline-examples");
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify({ version: 2, lang: "zh-Hant", kind: "explainer", title: "範例檢查", asOf: "2026-11-17", tldr: "範例區塊檢查。", sections: [{ title: "範例", takeaway: "五個範例都能畫", blocks }], asks: [] }));
    let out = "";
    const code = runCli(["--check", file], { stdout: (text) => { out += text; }, stderr: (text) => { out += text; } });
    expect(JSON.parse(out.trim().split("\n").at(-1)!)).toMatchObject({ ok: true, errors: [] });
    expect(code).toBe(0);
  });
  it("the drawer check has teeth: a waterfall whose steps is not an array draws the error card (the live drawer accepts `items` as an alias of the main array, so that guess no longer fails)", () => {
    expect(drawChart({ kind: "waterfall", title: "x", items: [{ label: "a", value: 1 }] }).drawn).toBe(true);
    const wrong = drawChart({ kind: "waterfall", title: "x", steps: { label: "a", value: 1 } });
    expect(wrong.error).toContain("必須是陣列");
    expect(wrong.error).toContain("steps");
    expect(wrong.drawn).toBe(false);
  });
  it("chart rule: decide what the figure must show first, inline-chart only if it shows that clearly, else a matplotlib PNG shown inline; never a page for a chart", () => {
    expect(INLINE_BLOCK_GUIDANCE).toContain('<show name="inline-chart">{chart}</show>');
    expect(INLINE_BLOCK_GUIDANCE).toContain("Charts: first decide what the figure must show (groups side by side, time axis, error bars, measured vs estimated).");
    expect(INLINE_BLOCK_GUIDANCE).toContain("(kind bars, dumbbell, waterfall or line) only if it shows that clearly; otherwise draw it with Python matplotlib as a PNG shown with ![caption](file://full path)");
    expect(INLINE_BLOCK_GUIDANCE).toContain("read-only in .bot/card-scripts/<name>/ when numbers need gathering; never a page for a chart");
    expect(INLINE_BLOCK_GUIDANCE).not.toContain("a few numbers never need a page");
    // It no longer sends a data chart to a page.
    expect(INLINE_BLOCK_GUIDANCE).not.toMatch(/a data chart \(matplotlib figure\)/);
    expect(REPORT_RULE_BY_SIZE).not.toMatch(/a data figure/);
    expect(REPORT_RULE_BY_SIZE).toContain("a chart into ONE inline chart (inline-chart) or a matplotlib PNG shown inline (the chart rule)");
  });
});

describe("a Claude head with app workers writes only <card> (the guidance moved to the card worker)", () => {
  const head = (engine: "claude" | "codex" | "agy", workers: boolean, inlineBlocks = true, role: "main" | "manager" | "bot" = "manager") =>
    desktopPrompts(botPrompts({ profile: profile(role), engine, inlineBlocks }), profile(role), engine, workers, reportSections(tool), undefined, inlineBlocks).system;

  it("has the <card> rule and the rule for when to use it, and neither the chart rule nor the examples", () => {
    for (const role of ["main", "manager", "bot"] as const) {
      const text = head("claude", true, true, role);
      expect(text).toContain(CARD_TAG_RULE);
      expect(text).toContain(REPLY_SHAPE_RULE);
      expect(text).not.toContain(INLINE_BLOCK_GUIDANCE);
      expect(text).not.toContain("<show name=\"inline-chart\">{chart}</show>");
      expect(text).not.toContain(INLINE_EXAMPLES.split("\n")[0]!);
      expect(text).not.toContain("Charts: first decide what the figure must show");
    }
    for (const word of ["progress, numbers or results", "ETAs", "progress by group", "a comparison", "a trend", "results against a target", "ONE <card>"]) expect(REPLY_SHAPE_RULE).toContain(word);
    expect(REPLY_SHAPE_RULE).toMatch(/never a bulleted list, a markdown table or a report page/);
    expect(REPLY_SHAPE_RULE).toMatch(/Never a markdown table, a long list or a report page for it/);
  });
  it("the head only wishes for a figure: the <card> rule asks for the kind of figure, its shape, one unit and target per figure and the numbers; it names no component; and it no longer says the result reaches the head", () => {
    expect(CARD_TAG_RULE).not.toContain("Its result also reaches you");
    expect(CARD_TAG_RULE).toContain("Its result does not come back to you: don't wait for it or repeat it.");
    expect(CARD_TAG_RULE).toContain("the figure you wish for, and where its data is");
    expect(CARD_TAG_RULE).toContain("the kind of figure you want if you have one in mind (a Gantt chart, a heatmap, bars against a target, any chart)");
    expect(CARD_TAG_RULE).toContain("what is compared with what, what each row or point shows");
    expect(CARD_TAG_RULE).toContain("one unit and its target per figure (numbers in different units are separate figures)");
    expect(CARD_TAG_RULE).toContain("and the numbers themselves when you have them");
    expect(CARD_TAG_RULE).toContain("Name no component or field of one, and give no colours or styling.");
    expect(REPLY_SHAPE_RULE).toContain("(written as the <card> rule below says)");
    // No component, block type or chart kind of the library is named to the head: it wishes, the card worker maps the wish.
    for (const text of [CARD_TAG_RULE, REPLY_SHAPE_RULE]) expect(text).not.toMatch(/inline-chart|inline-report-block|waterfall|dumbbell|kpi|<show name/);
  });
  it("stays inside the reply section's budget (design §1: about 4,300 characters for the whole reply contract) and leaves out the chart rule and the figures' examples", () => {
    expect(REPLY_SHAPE_RULE.length).toBeLessThan(4_300);
    expect(head("claude", true)).not.toContain(INLINE_EXAMPLES);
  });
  it("keeps the guidance where a head cannot write <card>: native Claude subagents, Codex, and any bot without the guidance", () => {
    expect(head("claude", false)).toContain(INLINE_BLOCK_GUIDANCE);
    expect(head("claude", false)).not.toContain(REPLY_SHAPE_RULE);
    expect(head("codex", true)).toContain(INLINE_BLOCK_GUIDANCE);
    expect(head("codex", true)).not.toContain(REPLY_SHAPE_RULE);
    expect(head("claude", true, false)).not.toContain(REPLY_SHAPE_RULE);
    expect(head("claude", true, false)).not.toContain("Inline blocks");
  });
  it("Maintainer keeps the guidance: a card of its own would hand the chart it describes back to itself", () => {
    const maintainer = { ...profile("bot"), id: "DEC0DE00-0000-4000-8000-00000000DEC0" };
    const text = desktopPrompts(botPrompts({ profile: maintainer, engine: "claude", inlineBlocks: true }), maintainer, "claude", true, reportSections(tool), undefined, true).system;
    expect(text).toContain(INLINE_BLOCK_GUIDANCE);
    expect(text).not.toContain(REPLY_SHAPE_RULE);
    expect(headWritesCards("claude", true, true, true)).toBe(false);
    expect(headWritesCards("claude", true, true, false)).toBe(true);
    for (const [engine, workers, guidance] of [["codex", true, true], ["agy", true, true], ["claude", false, true], ["claude", true, false]] as const) expect(headWritesCards(engine, workers, guidance, false), `${engine} ${workers} ${guidance}`).toBe(false);
  });
  it("the card worker's fixed system prompt has the chart rule and every example the head lost, once", () => {
    const text = cardSystemPrompt({ components: "- inline-chart: a chart", others: "", scriptsDir: "/p/.bot/card-scripts" });
    expect(text).toContain(CARD_CHART_RULE);
    expect(text).toContain(INLINE_EXAMPLES);
    expect(text.split(INLINE_EXAMPLES).length).toBe(2);
    // The card worker has no exit that draws the figure itself; the head's own guidance (a head that cannot write <card>) keeps the matplotlib exit as it was.
    expect(CARD_CHART_RULE).not.toContain("otherwise draw it with Python matplotlib");
    expect(CARD_CHART_RULE).toContain("do not draw the figure yourself");
    expect(INLINE_BLOCK_GUIDANCE).toContain("otherwise draw it with Python matplotlib as a PNG shown with ![caption](file://full path)");
    // The guidance and the worker's examples are one text: a change is made once.
    expect(INLINE_BLOCK_GUIDANCE.endsWith(INLINE_EXAMPLES)).toBe(true);
  });
});

describe("the shape of a reply (2026-11-19, the user: the bot rarely drew a progress card, even asked \"what is the progress\"; bench, haiku medium: asked 6.7% → 95.6%)", () => {
  const claudeHead = desktopPrompts(botPrompts({ profile: profile("bot"), engine: "claude", inlineBlocks: true }), profile("bot"), "claude", true, reportSections(tool), undefined, true).system;
  const codexHead = desktopPrompts(botPrompts({ profile: profile("bot"), engine: "codex", inlineBlocks: true }), profile("bot"), "codex", false, reportSections(tool), undefined, true).system;
  /** The sentence about progress and status in a rule text. */
  const sentence = (rule: string): string => {
    const found = /[^.]*\bstatus\b[^.]*\./i.exec(rule.replace(/\(e\.g\./g, "(eg"));
    return found ? found[0] : "";
  };
  /** The bullet of the shape rule that starts with `start`. */
  const bullet = (start: string): string => REPLY_SHAPE_RULE.split("\n").find((line) => line.startsWith(`  * ${start}`)) ?? "";
  it("a head that writes <card> has the shape rule as one block right after the language rule, before the markdown line and the <card> rule", () => {
    const at = (text: string) => claudeHead.indexOf(text);
    expect(at(REPLY_SHAPE_RULE)).toBeGreaterThan(-1);
    expect(at("At most 3 sentences")).toBeGreaterThan(-1);
    expect(at("At most 3 sentences")).toBeLessThan(at(REPLY_SHAPE_RULE));
    expect(at(REPLY_SHAPE_RULE)).toBeLessThan(at("- Replies may use markdown"));
    expect(at(REPLY_SHAPE_RULE)).toBeLessThan(at(CARD_TAG_RULE));
    expect(claudeHead.split(REPLY_SHAPE_RULE).length).toBe(2); // once, not also as a clause somewhere else
  });
  it("a status answer is ONE <card>, asked for or volunteered, however few the numbers, and never an answer that it cannot be seen", () => {
    const s = bullet("The user asks where things stand");
    expect(s).toMatch(/how is it going/);
    expect(s).toMatch(/what is the progress/);
    expect(s).toMatch(/a worker report or a routine brings progress, numbers or results/);
    expect(s).toMatch(/done of a total, spend against a cap, ETAs/);
    expect(s).toContain("ONE <card>");
    expect(s).toMatch(/one or two sentences/);
    expect(s).toMatch(/This holds|Always a card/);
    expect(s).toMatch(/never a bulleted list, a markdown table or a report page/);
    expect(s).toContain("Card what you know, however little");
    expect(s).toContain("mark what you could not confirm and say as of when");
    expect(s).toContain("Do not answer a status question by saying you cannot see it, and do not guess numbers.");
  });
  it("something to see rather than read is ONE <card> too, asked for or not: each trigger (a baseline or a target, a comparison or options, a chart of any kind, a timeline, a cause chain) is named", () => {
    const f = bullet("The main content of the reply is something to see rather than to read");
    expect(f).not.toBe("");
    expect(f).toContain("asked for or not");
    for (const trigger of ["numbers against a baseline or a target", "a comparison or options", "a chart of any kind", "a timeline (a sequence in time)", "a cause chain"]) expect(f, trigger).toContain(trigger);
    expect(f).toContain("one or two sentences with the point, then ONE <card>");
    expect(f).toContain("wishes for the figure as the <card> rule says (several side by side when the data needs them: say so in the card)");
    expect(f).toContain("Never a markdown table, a long list or a report page for it, and never draw it yourself with <show>.");
    // the same bullet does not hand the figure to the head: no component, block type or chart kind
    expect(f).not.toMatch(/inline-chart|inline-report-block|waterfall|dumbbell|kpi|<show name/);
  });
  it("each trigger of the old rule is still there, in the one block: status, progress by group, comparison, chart, timeline, cause chain, baseline and target; bullets in order", () => {
    for (const trigger of ["where things stand", "progress by group", "a comparison", "a chart of any kind", "a timeline", "a cause chain", "against a baseline", "against a target"]) {
      expect(REPLY_SHAPE_RULE, trigger).toContain(trigger);
      expect(claudeHead, `${trigger} in the head prompt`).toContain(trigger);
    }
    const at = (start: string) => REPLY_SHAPE_RULE.indexOf(`  * ${start}`);
    expect(at("A decision the user must make")).toBeGreaterThan(0);
    expect(at("A decision the user must make")).toBeLessThan(at("The user asks where things stand"));
    expect(at("The user asks where things stand")).toBeLessThan(at("The main content of the reply"));
    expect(at("The main content of the reply")).toBeLessThan(at("An explanation"));
    expect(at("An explanation")).toBeLessThan(at("A background notification"));
  });
  it("a decision beats a card, a status question with a decision waiting gets the card first, and an explanation or a hand-off is plain sentences", () => {
    const d = bullet("A decision the user must make");
    expect(d).toMatch(/then a <choices> block/);
    expect(d).toContain("one sentence on what needs deciding, with the figures that matter in it");
    expect(d).toContain("A decision beats a card: no card with it, even when a report with numbers led to it.");
    expect(d).toContain("Only when the user asked for status and a decision is also waiting: the card first, then the <choices> block.");
    expect(REPLY_SHAPE_RULE.indexOf(d)).toBeLessThan(REPLY_SHAPE_RULE.indexOf(bullet("The user asks where things stand")));
    expect(bullet("An explanation")).toMatch(/plain sentences, no card/);
    expect(bullet("An explanation")).toContain('"I started a worker"');
  });
  it("the plain-text bullet keeps the 4-facts exception for what is not a status only", () => {
    const e = bullet("An explanation");
    expect(e).toContain("an opinion, a discussion");
    expect(e).toContain("anything with fewer than about 4 facts that is not a status");
    expect(bullet("The user asks where things stand")).not.toContain("fewer than about 4 facts");
  });
  it("<no-reply/> is only for a notification with nothing new; a worker's report with a result, numbers or a failure is news", () => {
    expect(bullet("A background notification")).toBe("  * A background notification with nothing new: only <no-reply/>. A worker's report that carries a result, numbers or a failure is news, not nothing.");
  });
  it("a card or a choices block is not one of the 3 sentences of the language rule", () => {
    expect(REPLY_SHAPE_RULE).toContain("A <card> or a <choices> block is not one of the 3 sentences.");
    expect(REPLY_SHAPE_RULE.startsWith("- Choose the shape of each reply from what it has to do, not from how your earlier replies in this chat looked.")).toBe(true);
  });
  it("the block ends with the report-page line, after the examples", () => {
    const last = REPLY_SHAPE_RULE.split("\n").pop();
    expect(last).toBe("  A report page is made only when the user asks for one or agrees after you asked (the results rule).");
    expect(REPLY_SHAPE_RULE.lastIndexOf("</example>")).toBeLessThan(REPLY_SHAPE_RULE.indexOf(last!));
  });
  it("the examples: a status, a status without fresh numbers, a worker report, a comparison, a decision and an explanation, in <example> elements, all in the language of the rule's other examples", () => {
    expect(REPLY_SHAPE_RULE.split("<example>").length - 1).toBe(6);
    expect(REPLY_SHAPE_RULE.split("</example>").length - 1).toBe(6);
    expect(REPLY_SHAPE_RULE).toContain("User: 現在進度怎麼樣？");
    expect(REPLY_SHAPE_RULE).toContain("最後確認的進度（22:40）");
    expect(REPLY_SHAPE_RULE).toContain("(App: 工作報告：四個版本的 benchmark 跑完了，附 p50 和 p95 延遲。)");
    expect(REPLY_SHAPE_RULE).toContain("User: 把這個月三個實驗的做法和結果比一比。");
    expect(REPLY_SHAPE_RULE).toContain('<card title="三個實驗比較">');
    expect(REPLY_SHAPE_RULE).toContain("User: baseline 要跑 3 個 seed 還是 5 個？");
    expect(REPLY_SHAPE_RULE).toContain("User: 為什麼要先做 baseline？");
    // no example is written in English: every User / You / App line and every card of the examples has CJK text
    const lines = REPLY_SHAPE_RULE.split("\n").map((l) => l.trim()).filter((l) => /^(User|You|\(App):/.test(l) || l.startsWith("<card "));
    expect(lines.length).toBe(16);
    for (const line of lines) expect(line, line).toMatch(/[\u4e00-\u9fff]/);
    expect(REPLY_SHAPE_RULE).not.toContain("The new build is fastest");
    expect(REPLY_SHAPE_RULE).not.toContain("Latency by build");
    // the choices example has exactly one recommended option and its cost; the card examples only wish (no component, colour or code)
    expect(REPLY_SHAPE_RULE).toContain("  * 3 個 seed | 約 2 小時，誤差範圍較寬\n  - 5 個 seed | 約 3.5 小時，誤差範圍較窄\n  </choices>");
    for (const card of REPLY_SHAPE_RULE.match(/<card [^>]*>[^<]*<\/card>/g) ?? []) expect(card).not.toMatch(/```|#[0-9a-fA-F]{6}\b|\bcomponent\b|inline-|kpi/i);
    expect(REPLY_SHAPE_RULE.match(/<card [^>]*>/g)?.length).toBe(4);
    // the decision and the explanation examples carry no card
    const example = (start: string) => REPLY_SHAPE_RULE.slice(REPLY_SHAPE_RULE.indexOf(start), REPLY_SHAPE_RULE.indexOf("</example>", REPLY_SHAPE_RULE.indexOf(start)));
    expect(example("User: baseline")).not.toContain("<card");
    expect(example("User: 為什麼")).not.toMatch(/<card|<choices/);
  });
  it("no sentence tells a head that plain text is enough for few numbers of a status (the exception that kept the status answers as text): the 4-facts exception is only for what is not a status", () => {
    expect(claudeHead).not.toContain("Plain text stays right");
    expect(claudeHead).not.toMatch(/fewer than about 4 facts(?! that is not a status)/);
    expect(claudeHead).toContain("anything with fewer than about 4 facts that is not a status: plain sentences, no card.");
  });
  it("a head that cannot write <card> (Codex, native subagents) keeps the guidance with its own progress sentence and the text exception after it", () => {
    expect(codexHead).toContain(INLINE_BLOCK_GUIDANCE);
    expect(codexHead).not.toContain(REPLY_SHAPE_RULE);
    const s = sentence(INLINE_BLOCK_GUIDANCE);
    expect(s).toMatch(/progress or status/);
    expect(s).toMatch(/asked for or volunteered \(after a routine or worker report\)/);
    expect(s).toContain("ONE progress block");
    expect(s).toMatch(/never a bulleted list, however few the numbers/);
    expect(s.length).toBeLessThan(260);
    expect(INLINE_BLOCK_GUIDANCE.indexOf("progress or status")).toBeLessThan(INLINE_BLOCK_GUIDANCE.indexOf("Plain text stays right"));
  });
  it("is told only to a head with the guidance on (flags.blocks) that writes <card> (flags.cards)", () => {
    const off = desktopPrompts(botPrompts({ profile: profile("bot"), engine: "claude", inlineBlocks: false }), profile("bot"), "claude", true, reportSections(tool), undefined, false).system;
    expect(off).not.toContain(REPLY_SHAPE_RULE);
    expect(off).not.toContain(INLINE_BLOCK_GUIDANCE);
  });
});

describe("the report rule by size", () => {
  const manifestText = REPORT_SECTION.text;
  // `workers` false: a head without app workers writes no <card>, so it keeps the by-size rule (its inline blocks are its own); with workers it writes only <card>.
  const page = (inlineBlocks: boolean, engine: "claude" | "codex" | "agy" = "claude", role: "main" | "manager" | "bot" = "manager", workers = true) =>
    desktopPrompts(botPrompts({ profile: profile(role), engine, inlineBlocks }), profile(role), engine, workers, reportSections(tool), undefined, inlineBlocks);

  it("the manifest still says the sentence the swap replaces (change the swap with the manifest, never one of them)", () => {
    expect(manifestText).toContain(`- ${REPORT_RULE_ALL_TO_PAGE}`);
    expect(REPORT_RULE_BY_SIZE).toMatch(/ONE inline report block/);
    // A page only on the user's ask, or after the bot asked in chat and they agreed (the user, 2026-11-18: "我覺得只有我強制要求要報告。或著是你需要強制的在對話裡面問我要報告並且經過我同意之後才可用"); no length trigger.
    expect(REPORT_RULE_BY_SIZE).toMatch(/^Default is inline; a report page is made only when asked\./);
    expect(REPORT_RULE_BY_SIZE).toMatch(/Make a report page ONLY when the user explicitly asks for a report or a page, or after you asked in the chat \("Do you want this as a report page\?"\) and the user agreed; never on your own, however long the content is/);
    expect(REPORT_RULE_BY_SIZE).toMatch(/long content goes in as several blocks or as text/);
    expect(REPORT_RULE_ALL_TO_PAGE).toMatch(/^A report page is made ONLY when the user explicitly asks for a report or a page, or after you asked in the chat/);
    for (const rule of [REPORT_RULE_BY_SIZE, REPORT_RULE_ALL_TO_PAGE, INLINE_BLOCK_GUIDANCE, INLINE_HANDOFF_SENTENCE, RESULTS_LIST, RESULTS_LIST_INLINE]) {
      expect(rule).not.toMatch(/really long|more than 3 blocks|long read|page is the exception/);
    }
    expect(INLINE_BLOCK_GUIDANCE).toMatch(/Default is inline: a report page is made only when the user explicitly asks for a report or a page, or after you asked in the chat and they agreed \(link only\); long content goes in as several blocks or as text/);
  });
  it("a bot with the guidance is told by size; the rest of the page rule is untouched", () => {
    const text = page(true, "claude", "manager", false).system;
    expect(text).toContain(REPORT_RULE_BY_SIZE);
    expect(text).not.toContain(REPORT_RULE_ALL_TO_PAGE);
    expect(text).toContain("Build every report page (status, decision, investigation, comparison, plan, results, explainer) from a ReportSpec v2 JSON");
    expect(text).toContain("opens with one sentence that answers the user's question");
  });
  it("any other bot keeps the whole rule, and Codex workers (who only build pages) keep it too", () => {
    expect(page(false).system).toContain(REPORT_RULE_ALL_TO_PAGE);
    expect(page(false).system).not.toContain(REPORT_RULE_BY_SIZE);
    for (const role of ["main", "manager", "bot"] as const) {
      expect(page(true, "claude", role).codexWorkerSystem).toContain(REPORT_RULE_ALL_TO_PAGE);
      expect(page(true, "claude", role).codexWorkerSystem).not.toContain(REPORT_RULE_BY_SIZE);
      expect(page(true, "claude", role, false).system).toContain(REPORT_RULE_BY_SIZE);
    }
  });
  it("a head that writes only <card> is told the same rule in terms of the card: no inline block, inline-chart or matplotlib named to it; Maintainer keeps the by-size rule (it draws)", () => {
    expect(REPORT_RULE_BY_CARD).not.toBe(REPORT_RULE_BY_SIZE);
    expect(REPORT_RULE_BY_CARD).toContain("or a chart goes into ONE <card> in the chat reply (the <card> rule);");
    for (const gone of ["inline report block", "inline-chart", "matplotlib", "the chart rule", "the inline blocks rule"]) expect(REPORT_RULE_BY_CARD).not.toContain(gone);
    // Only that sentence differs: the ask-only rule for a page is word for word the same.
    expect(REPORT_RULE_BY_CARD.slice(REPORT_RULE_BY_CARD.indexOf("long content goes in")).length).toBeGreaterThan(200);
    expect(REPORT_RULE_BY_SIZE.endsWith(REPORT_RULE_BY_CARD.slice(REPORT_RULE_BY_CARD.indexOf("long content goes in")))).toBe(true);
    for (const role of ["main", "manager", "bot"] as const) {
      const text = page(true, "claude", role).system;
      expect(text, role).toContain(REPORT_RULE_BY_CARD);
      expect(text, role).not.toContain(REPORT_RULE_BY_SIZE);
    }
    const maintainer = { ...profile("bot"), id: "DEC0DE00-0000-4000-8000-00000000DEC0" };
    const text = desktopPrompts(botPrompts({ profile: maintainer, engine: "claude", inlineBlocks: true }), maintainer, "claude", true, reportSections(tool), undefined, true).system;
    expect(text).toContain(REPORT_RULE_BY_SIZE);
    expect(text).not.toContain(REPORT_RULE_BY_CARD);
  });
  it("the whole rule names no inline blocks (Antigravity, Codex workers and a bot without the guidance have none), and the component docs send nothing to a page on their own", () => {
    expect(REPORT_RULE_ALL_TO_PAGE).not.toMatch(/block|component|<card>/);
    expect(REPORT_RULE_ALL_TO_PAGE).toContain("Without that, the result stays in chat as text.");
    for (const text of [page(false).system, page(true, "agy").system, page(true, "claude", "manager").codexWorkerSystem]) expect(text).not.toContain("several blocks");
    const about = readFileSync(join(cardsFolder, "inline-report-block", "about.md"), "utf8");
    expect(about).not.toMatch(/publish a report page instead|use a full report page/);
    expect(about).toContain("make a report page only when the user asked for one");
    const skill = readFileSync(new URL("../../builtin-plugins/botling.report/skills/report/SKILL.md", import.meta.url).pathname, "utf8");
    expect(skill).toContain("A report page is made ONLY when the user explicitly asks for a report or a page, or after you asked in the chat and the user agreed");
    expect(skill).not.toMatch(/many visuals|more than 3 blocks|really long/);
  });
  it("the Antigravity per-turn reminder has no length trigger either (agy-acp.test.ts runs on the Mac only, so this guard lives here)", () => {
    expect(AGY_REPLY_REMINDER).toContain("long content is not a reason for a report page: make one only when the user asks for it or agrees after you ask in the chat");
    expect(AGY_REPLY_REMINDER).not.toMatch(/goes into a report page|really long|more than 3 blocks/);
  });
  it("Antigravity keeps the whole rule (no inline blocks there), whatever it is asked for", () => {
    expect(page(true, "agy").system).toContain(REPORT_RULE_ALL_TO_PAGE);
    expect(page(true, "agy").system).not.toContain(REPORT_RULE_BY_SIZE);
  });
  it("a plugin that rewrote the sentence is not half-edited: no match, no change", () => {
    const rewritten = [{ plugin: "botling.report", ...REPORT_SECTION, text: manifestText.replace("A report page is made ONLY", "A report page gets made ONLY"), tool }];
    const text = desktopPrompts(botPrompts({ profile: profile(), inlineBlocks: true }), profile(), "claude", true, rewritten as never, undefined, true).system;
    expect(text).toContain("A report page gets made ONLY when the user explicitly asks");
    expect(text).not.toContain(REPORT_RULE_BY_SIZE);
  });
});

describe("what a worker hands back (inline first)", () => {
  const told = (inlineBlocks: boolean, role: "main" | "manager" | "bot" = "manager", engine: "claude" | "codex" | "agy" = "claude", delegation: string | null = null) =>
    desktopPrompts(botPrompts({ profile: profile(role), engine, inlineBlocks }), { ...profile(role), delegation }, engine, true, reportSections(tool), undefined, inlineBlocks).system;
  it("a bot with the guidance tells its workers to hand back the data and a re-runnable script path (never component JSON; the head shows it with a <card>), a page only on request or after the bot asked and the user agreed", () => {
    for (const role of ["manager", "bot"] as const) {
      const text = told(true, role);
      expect(text).toContain(INLINE_HANDOFF_SENTENCE);
      expect(INLINE_HANDOFF_SENTENCE).toMatch(/hands back the data \(numbers or rows, concise\) plus, when it had to be gathered, the path of a re-runnable read-only script/);
      expect(INLINE_HANDOFF_SENTENCE).toMatch(/never component JSON; you show it with a <card>/);
      expect(INLINE_HANDOFF_SENTENCE).not.toMatch(/ready-to-paste|inline-chart|inline-report-block/);
      expect(INLINE_HANDOFF_SENTENCE).toContain(".bot/card-scripts/<name>/");
      expect(INLINE_HANDOFF_SENTENCE).toMatch(/A page only if the user asked or agreed after you asked/);
      // It ends the Claude workers line (its own line of the prompt), after what is already there.
      expect(text.split("\n").find((line) => line.startsWith("- Hand all real work"))?.endsWith(` ${INLINE_HANDOFF_SENTENCE}`)).toBe(true);
    }
  });
  it("is told to nobody else: no guidance, the main bot, Codex, Antigravity and an onRequest bot get the prompt as it was", () => {
    expect(told(false)).not.toContain("A worker hands back");
    expect(told(true, "main")).not.toContain("A worker hands back");
    expect(told(true, "manager", "codex")).not.toContain("A worker hands back");
    expect(told(true, "manager", "agy")).not.toContain("A worker hands back");
    expect(told(true, "manager", "claude", "onRequest")).not.toContain("A worker hands back");
  });
  it("is about 70 tokens (about 320 characters)", () => {
    expect(INLINE_HANDOFF_SENTENCE.length).toBeLessThan(330);
  });
});

describe("the built-in components every bot has", () => {
  const folderOf = join(cardsFolder, "inline-report-block");
  it("botling.cards ships inline-chart, inline-report-block and the preview card with the built-in tag (and nothing else), the preview card placed after the blocks (Built-in order: 3); the chart is the user's folder copy plus that one line", () => {
    const lib = new ComponentLibrary(() => [cardsFolder]);
    expect(lib.builtInNames()).toEqual(["inline-chart", "inline-report-block", "網頁預覽卡片"]);
    expect(lib.builtIn("網頁預覽卡片")).toBe(true);
    for (const name of ["inline-chart", "inline-report-block"]) {
      expect(readFileSync(join(cardsFolder, name, "template.html"), "utf8")).toContain("ccb-kit");
      expect(lib.pinOnly(name)).toBe(false);
      expect(lib.summaries([name])).toContain(`<show name="${name}">`);
      expect(lib.summaries([name]).length).toBeLessThan(name === "inline-chart" ? 650 : 400); // the chart's catalog line names its six kinds (Maintainer's wording, 551 chars on 2026-11-19)
    }
    expect(readFileSync(join(cardsFolder, "inline-chart", "about.md"), "utf8")).toContain("## Data format (window.ccb.data)");
  });
  it("ships with botling.cards (template and about), in the library, a JSON component with a one-line summary", () => {
    expect(readFileSync(join(folderOf, "template.html"), "utf8")).toContain("ccb-kit");
    const lib = new ComponentLibrary(() => [cardsFolder]);
    expect(lib.names).toContain("inline-report-block");
    expect(lib.pinOnly("inline-report-block")).toBe(false);
    const line = lib.summaries(["inline-report-block"]);
    expect(line.length).toBeLessThan(400);
    expect(line).toContain('<show name="inline-report-block">');
    expect(readFileSync(join(folderOf, "about.md"), "utf8")).toContain("## Data format (window.ccb.data)");
  });

  function lib() {
    const root = join(tempDir("always"), "components");
    for (const name of ["table", "clock", "inline-report-block", ...Array.from({ length: 24 }, (_, i) => `c${i}`)]) {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, "template.html"), `<p>${name}</p>`);
      // Only inline-report-block carries the tag: the library, not a list in the app, says which components are built-in.
      writeFileSync(join(root, name, "about.md"), `${name} component.\nData: rows${name === "inline-report-block" ? "\nBuilt-in: yes" : ""}`);
    }
    return new ComponentLibrary(() => [root]);
  }
  function cards(list: string[] | null) {
    const library = lib();
    const saved: unknown[] = [];
    const owner: any = { profile: { folder: "/work/site" }, readOnly: false, store: { saveSetting: (_key: string, value: unknown) => { saved.push(value); } } };
    const host: any = { readOnly: false, records: [], updated() {} };
    const ctx: any = { options: { components: { library } }, id: "bot-1", owner, peers: [], store: owner.store };
    const bot = new BotCards(host, ctx);
    owner.cards = bot;
    bot.componentList = list;
    return { bot, library, saved };
  }

  it("is every bot's, on no list: a bot with a list, an empty list or none is told it as its own", () => {
    for (const list of [["table"], [], null]) {
      const { bot } = cards(list);
      expect(bot.ownComponents()).toContain("inline-report-block");
      const note = bot.componentNote();
      expect(note).toContain("- inline-report-block (JSON): ");
      // Not in the shared shelf (the "not yours yet" part), where the others are.
      expect(note.split("not yours yet")[1] ?? "").not.toContain("inline-report-block");
      expect(note).toContain("not yours yet");
    }
  });
  it("is not counted: 1 / 20 with one of its own, and Maintainer's limit is about the others", () => {
    const { bot } = cards(["table"]);
    expect(bot.componentNote()).toContain("Components in the chat: 1 / 20 yours");
    const full = cards(Array.from({ length: COMPONENT_LIMIT }, (_, i) => `c${i}`));
    expect(full.bot.ownComponents()).toHaveLength(COMPONENT_LIMIT + 1);
    expect(full.bot.componentNote()).toContain("Components in the chat: 20 / 20 yours");
    expect(countedComponents(["a", "inline-report-block", "b"], ["inline-report-block"])).toEqual(["a", "b"]);
    expect(countedComponents(["a", "inline-report-block", "b"], [])).toEqual(["a", "inline-report-block", "b"]);
  });
  it("is never added to a list by drawing it, and does not use up a place when the list is full", () => {
    const { bot, saved } = cards(["table"]);
    bot.drewComponents(["inline-report-block", "clock"]);
    expect(bot.componentList).toEqual(["table", "clock"]);
    expect(saved.at(-1)).toEqual(["table", "clock"]);
    const full = cards(Array.from({ length: COMPONENT_LIMIT - 1 }, (_, i) => `c${i}`));
    full.bot.drewComponents(["inline-report-block", "clock", "table"]);
    expect(full.bot.componentList).toContain("clock");
    expect(full.bot.componentList).not.toContain("table");
    expect(full.bot.componentList).not.toContain("inline-report-block");
  });
  it("one that sits on the list as well (put there before it was tagged) is not counted when drawing adds a component", () => {
    const { bot } = cards([...Array.from({ length: COMPONENT_LIMIT - 1 }, (_, i) => `c${i}`), "inline-report-block"]);
    bot.drewComponents(["clock"]);
    expect(bot.componentList).toContain("clock");
  });
  it("the Note's insert menu and the pin picker offer it", () => {
    const { bot } = cards(["table"]);
    expect(bot.noteComponents()!.components.find((entry) => entry.name === "inline-report-block")).toMatchObject({ offered: true });
    expect(bot.cardLibrary()!.offered).toContain("inline-report-block");
  });
  it("Maintainer: giving it is a yes that changes nothing, and it takes no place from the 20", () => {
    const library = lib();
    let list: string[] = Array.from({ length: COMPONENT_LIMIT }, (_, i) => `c${i}`);
    const bot = {
      id: "bot-1", profile: { name: "Main bot" },
      get components() { return list; },
      get ownComponentNames() { return library.names.filter((name) => list.includes(name) || library.builtIn(name)); },
      lastAsked: "", setComponentList(names: string[]) { list = names; }, queueNote() {}, appMessage() {}, appNotice() { return "n"; },
    } as never;
    const desk = new MaintainerDesk({ root: tempDir("always-desk"), maintainer: () => ({ queueNote() {} }) as never, mainBot: () => bot, bots: () => [bot], library, plugins: () => null, log: () => {} });
    expect(desk.giveComponent("inline-report-block", bot)).toBe(true);
    expect(list).toHaveLength(COMPONENT_LIMIT);
    expect(list).not.toContain("inline-report-block");
    // With a place left (19 of its own) a 20th is given, though its own list also holds the always-yours one (that is not counted).
    list = Array.from({ length: COMPONENT_LIMIT - 1 }, (_, i) => `c${i}`);
    expect(desk.giveComponent("table", bot)).toBe(true);
    expect(list).toContain("table");
    list = Array.from({ length: COMPONENT_LIMIT }, (_, i) => `c${i}`);
    // The 21st of the bot's own is still refused, and says 20 / 20 (not 21).
    expect(desk.giveComponent("table", bot)).toBe(false);
    expect(desk.askNote("table", "add it", true, bot)).toContain("already has 20 / 20 components");
  });
});

describe("settings.json inlineBlockGuidance reaches the bots' launch settings", () => {
  it("as written (a string or a list), and absent when it is not there", () => {
    expect(launchSettings({ inlineBlockGuidance: "all" } as never).inlineBlockGuidance).toBe("all");
    expect(launchSettings({ inlineBlockGuidance: ["/a"] } as never).inlineBlockGuidance).toEqual(["/a"]);
    expect(launchSettings({} as never).inlineBlockGuidance).toBeUndefined();
  });
});

describe("the component lines", () => {
  const names = ["table", "inline-report-block"];
  const library = { names, command: () => null, summaries: (of: string[]) => `- ${of[0]}: first line`, pinOnly: () => false, builtInNames: () => ["inline-report-block"] };
  it("count only the bot's own against the limit", () => {
    const k = componentKnowledgeFor(library, ["table", "inline-report-block"]);
    expect(knowledgeFull(k)).toContain("Components in the chat: 1 / 20 yours");
    const told = componentKnowledgeFor(library, ["table"]);
    expect(knowledgeChanges(k, told)).toContain("You have 1 / 20.");
  });
  it("say a lookup is not needed for examples the instructions carry, only to a bot that has them", () => {
    const sentence = "a component your instructions already carry examples for (the inline blocks rule) needs no lookup";
    expect(knowledgeFull(componentKnowledgeFor(library, ["table"], true))).toContain(sentence);
    // Only the kinds and types the examples show: any other is looked up first (2026-11-18: a bot guessed a waterfall's fields).
    expect(knowledgeFull(componentKnowledgeFor(library, ["table"], true))).toContain("for any other kind or type call app_component_usage first");
    expect(knowledgeFull(componentKnowledgeFor(library, ["table"], true))).not.toContain("the examples are enough");
    expect(knowledgeFull(componentKnowledgeFor(library, ["table"]))).not.toContain("needs no lookup");
    expect(knowledgeFull(componentKnowledgeFor(library, ["table"], false))).toBe(knowledgeFull(componentKnowledgeFor(library, ["table"])));
  });
  it("a Claude bot with app workers that reaches components by cards and has the guidance writes only <card>: no inline blocks, no example promise in its note; Maintainer, Codex and native-subagent bots keep both", () => {
    const here = folder();
    const make = (over: { engine?: string; workers?: boolean; id?: string }) => {
      const lib = new ComponentLibrary(() => [cardsFolder]);
      const owner: any = { profile: { folder: here, id: over.id ?? "bot-1" }, engine: over.engine ?? "claude", workers: { claudeWorkersOn: () => over.workers ?? true }, readOnly: false, store: { saveSetting() {} } };
      const host: any = { readOnly: false, records: [], updated() {} };
      const ctx: any = { options: { components: { library: lib }, launch: () => ({ subagentHourCache: false, inlineBlockGuidance: "all", componentsViaCards: true }) }, id: "bot-1", engine: over.engine ?? "claude", owner, peers: [], store: owner.store };
      const bot = new BotCards(host, ctx);
      owner.cards = bot;
      bot.componentList = [];
      return bot.componentNote();
    };
    const cardsOnly = make({});
    expect(cardsOnly).not.toContain("needs no lookup");
    expect(cardsOnly).not.toContain("- inline-chart");
    for (const keeps of [make({ id: "DEC0DE00-0000-4000-8000-00000000DEC0" }), make({ engine: "codex" }), make({ workers: false })]) {
      expect(keeps).toContain("needs no lookup");
      expect(keeps).toContain("- inline-chart");
    }
  });
  it("a bot's note follows settings.json inlineBlockGuidance (launch) and its project folder", () => {
    const make = (guidance: unknown, folder: string) => {
      const lib = new ComponentLibrary(() => [cardsFolder]);
      const owner: any = { profile: { folder }, readOnly: false, store: { saveSetting() {} } };
      const host: any = { readOnly: false, records: [], updated() {} };
      const ctx: any = { options: { components: { library: lib }, launch: () => ({ subagentHourCache: false, inlineBlockGuidance: guidance }) }, id: "bot-1", owner, peers: [], store: owner.store };
      const bot = new BotCards(host, ctx);
      owner.cards = bot;
      bot.componentList = [];
      return bot.componentNote();
    };
    const here = folder();
    expect(make("all", here)).toContain("needs no lookup");
    expect(make([here], here)).toContain("needs no lookup");
    expect(make(undefined, here)).not.toContain("needs no lookup");
    expect(make("off", here)).not.toContain("needs no lookup");
    expect(make([folder()], here)).not.toContain("needs no lookup");
  });
});

describe("the built-in tag: Maintainer decides, not the app", () => {
  let tick = 0;
  /** A component folder whose about.md is `about`; every write moves its mtime so `rescan` sees the change. */
  const put = (root: string, name: string, about: string) => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "template.html"), `<p>${name}</p>`);
    const file = join(root, name, "about.md");
    writeFileSync(file, about);
    const at = new Date(Date.now() + ++tick * 5_000);
    utimesSync(file, at, at);
  };
  const newRoot = (label: string) => join(tempDir(label), "components");

  it("builtInTag reads `Built-in: yes` (yes / true / on / 1, any case) and an optional whole-number `Built-in order:`", () => {
    expect(builtInTag("Chart card.\nBuilt-in: yes")).toEqual({ order: 0 });
    expect(builtInTag("Chart card.\n- Built-in: `Yes`\n- Built-in order: 7")).toEqual({ order: 7 });
    expect(builtInTag("Chart card.\nbuilt-in: true\nBuilt-in order: -2")).toEqual({ order: -2 });
    for (const word of ["on", "1"]) expect(builtInTag(`X.\nBuilt-in: ${word}`)).toEqual({ order: 0 });
    // A bad order is the default place, not a refusal of the tag.
    expect(builtInTag("X.\nBuilt-in: yes\nBuilt-in order: first")).toEqual({ order: 0 });
    expect(builtInTag("X.\nBuilt-in: yes\nBuilt-in order: 1.5")).toEqual({ order: 0 });
    // No tag, a no, or only the order line (it is not the tag), a name that merely mentions it: not built-in.
    expect(builtInTag("X.\nBuilt-in order: 3")).toBeNull();
    expect(builtInTag("X.\nBuilt-in: no")).toBeNull();
    expect(builtInTag("X.\nBuilt-in:")).toBeNull();
    expect(builtInTag("Every bot has it, built-in: yes, in the summary line only")).toBeNull();
    expect(builtInTag("")).toBeNull();
    // A pin-only status card (a Command, only the pin strip offers it) is never a bot's.
    expect(builtInTag("X.\nPin only: yes\nCommand: date\nBuilt-in: yes")).toBeNull();
  });

  it("the library derives the built-ins from the tag, in the plugin library as in a built-in plugin, placed by order then name", () => {
    const own = newRoot("tag-own"), shipped = newRoot("tag-shipped");
    put(shipped, "inline-chart", "Chart.\nBuilt-in: yes");
    put(shipped, "plain", "Plain.");
    put(own, "zeta", "Z.\nBuilt-in: yes\nBuilt-in order: 5");
    put(own, "alpha", "A.\nBuilt-in: yes\nBuilt-in order: 5");
    put(own, "first", "F.\nBuilt-in: yes\nBuilt-in order: -1");
    put(own, "status", "S.\nPin only: yes\nCommand: date\nBuilt-in: yes");
    put(own, "off", "O.\nBuilt-in: no");
    const lib = new ComponentLibrary(() => [own, shipped]);
    expect(lib.builtInNames()).toEqual(["first", "inline-chart", "alpha", "zeta"]);
    expect(lib.builtIn("inline-chart")).toBe(true);
    for (const name of ["plain", "off", "status", "missing"]) expect(lib.builtIn(name)).toBe(false);
    // Nothing is built-in without the tag: a library with no tag has none.
    const bare = newRoot("tag-bare");
    put(bare, "inline-report-block", "Report block.");
    expect(new ComponentLibrary(() => [bare]).builtInNames()).toEqual([]);
  });

  it("built-ins with the same order are placed by name, whichever was tagged first", () => {
    const root = newRoot("tag-tie");
    put(root, "zeta", "Z.\nBuilt-in: yes");
    put(root, "alpha", "A.");
    const lib = new ComponentLibrary(() => [root]);
    expect(lib.builtInNames()).toEqual(["zeta"]);
    put(root, "alpha", "A.\nBuilt-in: yes");
    expect(lib.rescan()).toBe(true);
    expect(lib.builtInNames()).toEqual(["alpha", "zeta"]);
  });

  it("the copy that wins decides: a plugin-library copy without the line untags the shipped one, removing it tags it again; both reach the bots through rescan", () => {
    const own = newRoot("tag-shadow"), shipped = newRoot("tag-shadow-built");
    put(shipped, "inline-chart", "Chart.\nBuilt-in: yes");
    const lib = new ComponentLibrary(() => [own, shipped]);
    expect(lib.builtIn("inline-chart")).toBe(true);
    put(own, "inline-chart", "Chart, Maintainer's own copy, not tagged.");
    expect(lib.rescan()).toBe(true);
    expect(lib.builtIn("inline-chart")).toBe(false);
    expect(lib.builtInNames()).toEqual([]);
    put(own, "inline-chart", "Chart, Maintainer's own copy.\nBuilt-in: yes\nBuilt-in order: 2");
    expect(lib.rescan()).toBe(true);
    expect(lib.builtInNames()).toEqual(["inline-chart"]);
    expect(lib.rescan()).toBe(false);
    // The shadow goes away: the shipped copy wins again, tagged (its about.md is another file, so what bots are told changed).
    rmSync(join(own, "inline-chart"), { recursive: true });
    expect(lib.rescan()).toBe(true);
    expect(lib.builtInNames()).toEqual(["inline-chart"]);
    // A component that goes away is no longer built-in, and is read again when it comes back, even with an about.md of the very same mtime.
    const kept = statSync(join(shipped, "inline-chart", "about.md")).mtime;
    rmSync(join(shipped, "inline-chart"), { recursive: true });
    expect(lib.rescan()).toBe(true);
    expect(lib.builtInNames()).toEqual([]);
    put(shipped, "inline-chart", "Chart.\nBuilt-in: yes");
    utimesSync(join(shipped, "inline-chart", "about.md"), kept, kept);
    expect(lib.rescan()).toBe(true);
    expect(lib.builtInNames()).toEqual(["inline-chart"]);
  });

  it("Maintainer's plugin guide says how to tag one, and that bots hear of a change in their next message", () => {
    const guide = pluginGuideFiles()["reference/components.md"];
    expect(guide).toContain("A `Built-in: yes` line (optional `Built-in order: 3`, lowest first)");
    expect(guide).toContain("bots hear of either in their next message");
  });

  it("a bot's component lines put the built-ins first in their order, the rest in the library's order, and count only the rest", () => {
    const root = newRoot("tag-lines");
    for (const name of ["a-own", "b-own", "late", "early"]) put(root, name, `${name} card.\n${name === "late" ? "Built-in: yes\nBuilt-in order: 9" : name === "early" ? "Built-in: yes\nBuilt-in order: 1" : ""}`);
    const lib = new ComponentLibrary(() => [root]);
    const k = componentKnowledgeFor(lib, ["a-own", "b-own", "late", "early"]);
    expect(k.own.map((entry) => entry.name)).toEqual(["early", "late", "a-own", "b-own"]);
    expect(k.builtIn).toEqual(["early", "late"]);
    expect(knowledgeFull(k)).toContain("Components in the chat: 2 / 20 yours");
    // Without a built-in the knowledge is what it always was (no `builtIn` field).
    expect(componentKnowledgeFor(new ComponentLibrary(() => [newRoot("tag-none")]), []).builtIn).toBeUndefined();
  });

  describe("cache: a tag change mid-session never rewrites what a bot was told first", () => {
    function session() {
      const root = newRoot("tag-session");
      put(root, "table", "Table card.");
      put(root, "chart", "Chart card.\nData: numbers");
      const library = new ComponentLibrary(() => [root]);
      const owner: any = { profile: { folder: "/work/site" }, readOnly: false, store: { saveSetting() {} } };
      const host: any = { readOnly: false, records: [], updated() {} };
      const ctx: any = { options: { components: { library } }, id: "bot-1", owner, peers: [], store: owner.store };
      const bot = new BotCards(host, ctx);
      owner.cards = bot;
      bot.componentList = ["table"];
      return { root, library, bot };
    }
    /** What the app does when Maintainer edits a component: the scan sees it, the bot's next message is marked. */
    const maintainerEdits = (library: ComponentLibrary, bot: BotCards) => { expect(library.rescan()).toBe(true); bot.componentsChanged(); };

    it("tagging mid-session reaches the bot as one appended 'what changed' note, untagging as another; the full list comes only with the next fresh session", () => {
      const { root, library, bot } = session();
      const first = bot.componentNote();
      expect(first).toContain("Components in the chat: 1 / 20 yours");
      expect(first).toContain("- table (JSON): ");
      expect(first.split("not yours yet")[1]).toContain("- chart: ");
      expect(bot.componentNote()).toBe("");

      put(root, "chart", "Chart card.\nData: numbers\nBuilt-in: yes");
      maintainerEdits(library, bot);
      const tagged = bot.componentNote();
      expect(tagged).toMatch(/^\(App: Components were updated; only what changed since you were last told, the rest is as before\. You have 1 \/ 20\.\)\nNew on your list:\n- chart \(JSON\): /);
      // Not the whole briefing again, and not a repeat of what it knew.
      expect(tagged).not.toContain("Components in the chat:");
      expect(tagged).not.toContain("- table");
      expect(bot.componentNote()).toBe("");

      put(root, "chart", "Chart card.\nData: numbers");
      maintainerEdits(library, bot);
      const untagged = bot.componentNote();
      expect(untagged).toContain("No longer yours (still in the shared library; ask Maintainer to get one back):\n- chart: ");
      expect(untagged).not.toContain("Components in the chat:");

      // Tagged again, then its next fresh session (a new briefing, as at a wake or a changed prompt): the whole list, with the tag as it is now.
      put(root, "chart", "Chart card.\nData: numbers\nBuilt-in: yes");
      maintainerEdits(library, bot);
      bot.forgetBriefed();
      const fresh = bot.componentNote();
      expect(fresh).toContain("Components in the chat: 1 / 20 yours");
      expect(fresh).toContain("- chart (JSON): ");
      expect(fresh).not.toContain("Components were updated");
    });

    it("a component tagged before the session is in its first note, as its own and not on the shelf; a later untag only appends", () => {
      const { root, library, bot } = session();
      put(root, "chart", "Chart card.\nBuilt-in: yes");
      library.rescan();
      const first = bot.componentNote();
      expect(first).toContain("- chart (JSON): ");
      expect(first.split("not yours yet")[1] ?? "").not.toContain("chart");
      put(root, "chart", "Chart card.");
      maintainerEdits(library, bot);
      const later = bot.componentNote();
      expect(later).toContain("No longer yours");
      expect(later).not.toContain("Components in the chat:");
      expect(bot.briefedComponents!.own.map((entry) => entry.name)).toEqual(["table"]);
    });

    it("no system prompt reads the library, so a tag cannot reach one (claude would start a new session when its prompt changes)", () => {
      const src = (file: string) => readFileSync(new URL(`../../src/core/${file}`, import.meta.url), "utf8");
      for (const file of ["prompts.ts", "inline-blocks.ts"]) expect(src(file), file).not.toMatch(/from "\.\/components\//);
    });
  });
});
