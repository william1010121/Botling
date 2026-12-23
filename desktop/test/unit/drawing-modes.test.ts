// Visual replies' two refinements, 精美 (polished: pictures worth keeping go to an Opus worker) and 簡報圖 (slides): the
// per-turn note, the guard on a worker-report turn, the saved choice, and the drawing methods the chart reader serves.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BotSettingsView, Command } from "../../src/contract";
import { Bot } from "../../src/core/bot";
import { chartForKind, chartMcpNote } from "../../src/core/chart-skill";
import { takeHandover, writeHandover } from "../../src/core/hot-swap";
import type { ProcessLedger } from "../../src/core/process/ledger";
import { ruleAsNote } from "../../src/core/prompt-arch/notes";
import { GRAPHIC_REPLY_RULE, visualReplyNote } from "../../src/core/prompt-arch/words";
import { botPrompts } from "../../src/core/prompts";
import { mainProfile } from "../../src/core/store/workspace";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

/** The visual-replies note as it was before the two switches: with both off nothing may change by one byte. */
const BEFORE = [
  "For this reply only, when html_render is available: the user turned on visual replies, and this note overrides the reply rules about tables and charts.",
  "The html_render cards carry the answer and the text around them only supports them, so design each card with care, and where the content has a shape (a layout, steps, what maps to what) draw that shape rather than setting text in boxes.",
  'Use one card or several, as the content needs, each on its own <render id="ID"/> line wherever it helps, up to the whole reply as one card.',
  "Design layout and style freely to fit the content.",
  "Put numbers, comparisons, flows and timelines in html_render cards rather than Markdown tables, even when a table would do; a table inside a card is fine.",
  "Take colors from the theme variables so each card reads in both light and dark; never hard-code a page background.",
  "Check each card with html_preview, then attach it by giving html_render the preview code rather than writing the card again.",
  "A decision still ends with a <choices> block in text; keep code and commands in text so they can be copied.",
].join(" ");

const bundled = resolve("common-skills/bundled");
const bots: Bot[] = [];
afterEach(async () => { for (const bot of bots.splice(0)) await bot.shutdown({ tidy: false }).catch(() => {}); });

function world(engine = "claude", saved: Record<string, unknown> = {}) {
  const folder = tempDir("drawing-modes"), profile = mainProfile(folder);
  mkdirSync(profile.storeDir, { recursive: true });
  const file = join(profile.storeDir, "bot.json");
  writeFileSync(file, JSON.stringify({ engine, model: "m", heads: { engines: [engine], answerWith: engine }, ...saved }));
  const make = () => {
    const bot = new Bot({ profile, deferStartup: true, ledger: fake<ProcessLedger>({ record() {}, forget() {} }), bundledSkillsRoot: bundled,
      headConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
      prompts: (e, heads) => botPrompts({ profile, engine: e, heads }),
      emit() {}, log() {}, idleMs: 600000, approvalTimeoutMs: 1000, interruptGraceMs: 10 });
    bots.push(bot);
    vi.spyOn(bot.workers, "relayIfCallInWork").mockImplementation(() => {});
    return bot;
  };
  return { profile, file, make };
}
const prompt = (bot: Bot, report = false) => {
  const turn = bot.newTurn(report ? "app" : "user", "words", null);
  if (report) turn.report = true;
  return bot.compose(turn, false);
};
const VISUAL = "the user turned on visual replies";
const HANDOFF = "through app_handoff (engine claude, model opus, effort high)";

describe("the per-turn note", () => {
  it("is byte for byte the old one with both switches off, in a user turn and a report turn", () => {
    expect(GRAPHIC_REPLY_RULE).toBe(BEFORE);
    expect(visualReplyNote()).toBe(BEFORE);
    expect(visualReplyNote({ report: true, skillFolder: "/skills/chart" })).toBe(BEFORE);
    const bot = world().make();
    bot.configure({ graphicMode: true });
    expect(prompt(bot)).toContain(ruleAsNote(BEFORE));
    expect(prompt(bot, true)).toContain(ruleAsNote(BEFORE));
    expect(bot.headRun.graphicRule()).toBe(ruleAsNote(BEFORE));
  });

  it.each([false, true])("slides alone (report turn: %s): the slide style and its file, no free form, no hand-off", report => {
    const note = visualReplyNote({ slides: true, report, skillFolder: "/app res/chart" });
    expect(note).toContain("presentation slides");
    expect(note).toContain("few words on a card");
    expect(note).toContain("references/slides.md");
    expect(note).toContain('its folder is "/app res/chart"');
    expect(note).not.toContain("Design layout and style freely");
    expect(note).not.toContain("only supports them");
    expect(note).not.toMatch(/app_handoff|Opus|polished/);
  });

  it("polished alone: the switch asks for Opus, names the worker's file and the output, and falls back to drawing it itself", () => {
    const note = visualReplyNote({ polished: true, skillFolder: "/app res/chart" });
    for (const part of ["their request for Opus", HANDOFF, '"/app res/chart/references/polished.md"', "botling-bundled:chart", "one output HTML file in your artifacts folder",
      "Small everyday cards you still draw yourself", "is not available, draw the picture yourself", "never hand the same drawing out again", "Design layout and style freely"]) expect(note).toContain(part);
    expect(note).not.toContain("slides.md");
  });

  it("both on: the worker reads both files", () => {
    const note = visualReplyNote({ polished: true, slides: true, skillFolder: "/skills/chart" });
    expect(note).toContain('"/skills/chart/references/polished.md" and "/skills/chart/references/slides.md"');
    expect(note).toContain("presentation slides");
    expect(note).toContain(HANDOFF);
    expect(note).not.toContain("Design layout and style freely");
  });

  it("without a known folder it still names the files of the chart skill", () => {
    expect(visualReplyNote({ polished: true })).toContain("the chart skill's references/polished.md");
  });

  it("each sentence is said once in every combination", () => {
    for (const slides of [false, true]) for (const polished of [false, true]) for (const report of [false, true]) {
      const sentences = visualReplyNote({ slides, polished, report, skillFolder: "/s" }).split(/(?<=\.) /);
      expect(new Set(sentences).size).toBe(sentences.length);
    }
  });
});

describe.each(["claude", "codex", "agy"])("the bot on %s", engine => {
  it("adds nothing until visual replies are on, then reads the switches as each turn goes out", () => {
    const bot = world(engine).make();
    bot.configure({ polishedMode: true, slidesMode: true });
    const off = prompt(bot);
    for (const part of [VISUAL, "polished", "slides", "app_handoff"]) expect(off).not.toContain(part);
    expect(bot.headRun.graphicRule()).toBeNull();
    bot.configure({ graphicMode: true });
    expect(prompt(bot)).toContain(HANDOFF);
    bot.configure({ polishedMode: false });
    expect(prompt(bot)).toContain("presentation slides");
    expect(prompt(bot)).not.toContain("app_handoff");
    bot.configure({ slidesMode: false });
    expect(prompt(bot)).toContain(ruleAsNote(BEFORE));
    bot.configure({ polishedMode: true, graphicMode: false });
    for (const part of [VISUAL, "app_handoff"]) expect(prompt(bot)).not.toContain(part);
  });

  it("a report turn attaches the finished picture and does not hand the drawing out again", () => {
    const bot = world(engine).make();
    bot.configure({ graphicMode: true, polishedMode: true });
    // The note a Codex or Antigravity head puts on the report turn it starts itself, and Delivery.compose's on the others.
    for (const note of [bot.headRun.graphicRule()!, prompt(bot, true)]) {
      expect(note).toContain("this turn brings a worker's report");
      expect(note).toContain("open its HTML file with html_preview and attach it with html_render, and do not hand that drawing out again");
      expect(note).not.toContain("A picture worth keeping you do not draw yourself");
    }
    expect(prompt(bot)).not.toContain("this turn brings a worker's report");
  });
});

describe("a worker's report turn is known as one", () => {
  it("a Claude worker's report reaches compose marked, whether it goes at once or was queued", () => {
    const bot = world().make();
    bot.configure({ graphicMode: true, polishedMode: true });
    bot.turns.turn = bot.newTurn("user", "busy", null);
    expect(bot.workers.workerReport("the report", "t1", 1)).toBe(true);
    const queued = bot.queue.at(-1)!;
    expect(queued).toMatchObject({ origin: "app", report: true });
    expect(bot.compose(queued, false)).toContain("this turn brings a worker's report");
    bot.turns.turn = null;
    bot.queue.length = 0;
  });

  it("stays marked through the core swap's handover file", () => {
    const dir = tempDir("drawing-modes-swap");
    const queued = { words: "report", userId: null, origin: "app", report: true as const };
    writeHandover(dir, [{ botId: "b", engine: "claude", sessionId: null, continue: false, queued: [queued, { words: "w", userId: null, origin: "app" }] }]);
    const [first, second] = takeHandover(dir)!.entries[0]!.queued;
    expect(first!.report).toBe(true);
    expect(second).not.toHaveProperty("report");
  });
});

describe("the saved choice", () => {
  it("old data loads as off and leaves the views as they were", () => {
    const bot = world("claude", { graphicMode: true }).make();
    expect([bot.settings.polishedMode, bot.settings.slidesMode]).toEqual([false, false]);
    for (const view of [bot.view(), bot.settingsView()]) {
      expect(view).not.toHaveProperty("polishedMode");
      expect(view).not.toHaveProperty("slidesMode");
    }
  });

  it("a value that is not true is off", () => {
    const bot = world("claude", { polishedMode: "yes", slidesMode: 1 }).make();
    expect([bot.settings.polishedMode, bot.settings.slidesMode]).toEqual([false, false]);
  });

  it("is saved per bot, survives a restart and a visual-replies off and on, and adds no divider", async () => {
    const { make, file, profile } = world();
    let bot = make();
    const command = { type: "bot.configure", botId: profile.id, polishedMode: true, slidesMode: true };
    expect(Command.safeParse(command).success).toBe(true);
    expect(Command.safeParse({ ...command, slidesMode: "true" }).success).toBe(false);
    bot.configure({ polishedMode: true, slidesMode: true });
    expect(bot.records.filter(row => row.role === "divider")).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ polishedMode: true, slidesMode: true });
    await bot.shutdown({ tidy: false });
    bot = make();
    expect(BotSettingsView.parse(bot.settingsView())).toMatchObject({ polishedMode: true, slidesMode: true });
    bot.configure({ graphicMode: true });
    bot.configure({ graphicMode: false });
    expect(bot.view()).toMatchObject({ polishedMode: true, slidesMode: true });
    bot.configure({ slidesMode: false });
    expect(bot.view()).not.toHaveProperty("slidesMode");
  });
});

describe("the drawing methods are files the chart reader serves", () => {
  it.each(["polished", "slides"])("references/%s.md by its selector", name => {
    const { chart } = chartForKind(bundled, "recipe");
    if (chart === "index") throw new Error("expected a reader");
    expect(chart.has(`method:${name}`)).toBe(true);
    expect(chart.read(`method:${name}`)).toBe(readFileSync(join(bundled, "chart", "references", `${name}.md`), "utf8"));
    expect(chartMcpNote("app_component_usage", "chart", "chart:")).toContain(`"chart:method:${name}" (references/${name}.md)`);
  });
});
