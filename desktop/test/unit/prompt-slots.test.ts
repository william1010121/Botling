// Plugin slots (prompt architecture M2, design.md §3.2): a plugin contributes to a system text only through the slot lines it declares, one line each,
// within the slot's caps; the builder renders them (told to the bots of the entry's roles, on its engines, with the abilities it requires, in the
// order plugin then id) and nothing about them is matched or moved. The three built-in plugins that used to carry whole sections keep one line each
// and the details in their skills (B1).
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SLOT_CAPS } from "../../src/core/prompt-arch/schema";
import { botPrompts, CORE_SLOT_ENTRIES, desktopPrompts, HAND_WRITTEN_PAGE, REPORT_FIRST_PAGE, withPluginSlots, type SlotEntry } from "../../src/core/prompts";
import { oneLine } from "../../src/core/plugins/contributions";
import { REPORT_SLOT } from "../report-section";

type Role = "main" | "manager" | "bot";
type Engine = "claude" | "codex" | "agy";
type Entry = SlotEntry & { plugin: string };
const profile = (role: Role) => ({ name: "P", role, folder: "/tmp/p", memoryPath: role === "main" ? "memory.md" : ".bot/memory.md", job: role === "bot" ? "News" : null });
const render = (role: Role, engine: Engine, slots: readonly SlotEntry[], workers = true) => desktopPrompts(botPrompts({ profile: profile(role), engine }), profile(role), engine, workers, slots);
const entry = (id: string, slot: Entry["slot"], extra: Partial<Entry> = {}): Entry => ({ plugin: "acme", id: `acme.${id}`, slot, line: `ACME-${id}`, roles: ["main", "manager", "bot"], ...extra });
const lines = (text: string) => text.split("\n");
const at = (text: string, needle: string) => lines(text).findIndex((line) => line.includes(needle));
const REPORT_TOOL = { command: "report-cmd", docs: "/x/report-blocks.md" };

describe("where a slot's lines go (the legacy layout, until the v2 one)", () => {
  it("reply.output goes right after the results rule, as list items", () => {
    const text = render("manager", "claude", withPluginSlots([entry("out", "reply.output")])).system;
    const results = at(text, "Results meant for the user");
    expect(results).toBeGreaterThan(0);
    expect(lines(text)[results + 1]).toBe("- ACME-out");
  });
  it("actions.tags goes after the <show> lines (the bot's own card-scripts line first), the core's line before a plugin's", () => {
    const text = render("manager", "claude", withPluginSlots([entry("tag", "actions.tags")])).system;
    const tag = at(text, "ACME-tag");
    expect(lines(text)[tag - 1]).toBe(`- ${CORE_SLOT_ENTRIES[0]!.line}`);
    expect(lines(text)[tag - 2]).toMatch(/^ {2}Preprocess scripts you write for your own cards/);
    expect(lines(text)[tag]).toBe("- ACME-tag");
  });
  it("state.extra goes right after the Note rule", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      const text = render("manager", engine, withPluginSlots([entry("state", "state.extra")])).system;
      const state = at(text, "ACME-state");
      expect(state, engine).toBeGreaterThan(0);
      expect(lines(text)[state - 1], engine).toContain(".bot/note.md");
      expect(lines(text)[state], engine).toBe("- ACME-state");
    }
  });
  it("a text with no <show> line (Antigravity's) or no results rule line gets the lines at the end, once", () => {
    const agy = render("manager", "agy", withPluginSlots([entry("tag", "actions.tags"), entry("out", "reply.output")])).system;
    for (const mark of ["ACME-tag", "ACME-out"]) expect(lines(agy).filter((line) => line.includes(mark)), mark).toHaveLength(1);
    const main = render("main", "claude", withPluginSlots([entry("out", "reply.output"), entry("tag", "actions.tags")])).system;
    for (const mark of ["ACME-tag", "ACME-out"]) expect(lines(main).filter((line) => line.includes(mark)), mark).toHaveLength(1);
  });
  it("an app-managed worker is told the reply.output lines of its role (the engine of a worker is not the text's), and no other slot", () => {
    const slots = withPluginSlots([entry("out", "reply.output", { roles: ["manager"] }), entry("tag", "actions.tags"), entry("state", "state.extra"), entry("botonly", "reply.output", { roles: ["bot"] })]);
    const manager = render("manager", "claude", slots);
    expect(manager.codexWorkerSystem).toContain("- ACME-out");
    expect(manager.codexWorkerSystem).not.toContain("ACME-botonly");
    expect(manager.codexWorkerSystem).not.toContain("ACME-tag");
    expect(manager.codexWorkerSystem).not.toContain("ACME-state");
    expect(render("bot", "claude", slots).codexWorkerSystem).toContain("- ACME-botonly");
  });
});

describe("which lines a text is told", () => {
  it("the bots of the entry's roles, and no others", () => {
    const slots = withPluginSlots([entry("m", "reply.output", { roles: ["main"] }), entry("b", "reply.output", { roles: ["bot"] }), entry("mb", "reply.output", { roles: ["manager", "bot"] })]);
    const told = (role: Role) => lines(render(role, "claude", slots).system).filter((line) => line.startsWith("- ACME-"));
    expect(told("main")).toEqual(["- ACME-m"]);
    expect(told("manager")).toEqual(["- ACME-mb"]);
    expect(told("bot")).toEqual(["- ACME-b", "- ACME-mb"]);
  });
  it("only the engines it names, and `requires: components` never reaches Antigravity (L-023)", () => {
    const slots = withPluginSlots([entry("codex", "actions.tags", { engines: ["codex"] }), entry("cards", "actions.tags", { requires: ["components"] }), entry("any", "actions.tags")]);
    const told = (engine: Engine) => lines(render("manager", engine, slots).system).filter((line) => line.startsWith("- ACME-"));
    expect(told("claude")).toEqual(["- ACME-any", "- ACME-cards"]);
    expect(told("codex")).toEqual(["- ACME-any", "- ACME-cards", "- ACME-codex"]);
    expect(told("agy")).toEqual(["- ACME-any"]);
  });
  it("in the order plugin, then id, whatever order they arrive in; the core's own (no plugin) first", () => {
    const slots = withPluginSlots([
      { ...entry("b", "actions.tags"), plugin: "zeta", id: "zeta.b" }, entry("z", "actions.tags"), { ...entry("a", "actions.tags"), plugin: "zeta", id: "zeta.a" }, entry("a", "actions.tags"),
    ]);
    const text = render("manager", "claude", slots).system;
    const order = lines(text).filter((line) => /^- (ACME|<whiteboard)/.test(line)).map((line) => line.slice(2, 12));
    expect(order).toEqual(["<whiteboar", "ACME-a", "ACME-z", "ACME-a", "ACME-b"]);
  });
  it("only a line that is one line within its slot's entry cap, and only while the slot's total holds (the first that does not fit ends the list)", () => {
    const cap = SLOT_CAPS["state.extra"];
    expect(cap).toEqual({ entry: 240, total: 600 });
    const full = (id: string, length: number) => entry(id, "state.extra", { line: `${id}${"x".repeat(length - id.length)}` });
    const slots = withPluginSlots([full("a", 240), full("b", 240), full("c", 120), full("d", 20), entry("long", "state.extra", { line: "x".repeat(241) }), entry("two", "state.extra", { line: "one\ntwo" }), entry("blank", "state.extra", { line: "  " })]);
    const told = lines(render("manager", "claude", slots).system).filter((line) => /^- [a-d]x*$/.test(line)).map((line) => line[2]);
    // 240 + 240 = 480; the next 120 would make 600, which fits (the total is a cap, not a limit below it); the last 20 does not.
    expect(told).toEqual(["a", "b", "c"]);
    const text = render("manager", "claude", slots).system;
    expect(text).not.toContain(`- ${"x".repeat(241)}`);
    expect(text).not.toContain("- one");
    expect(text).not.toContain("one\ntwo");
  });
  it("work.rules is the orchestration plugin's: a plugin's line naming it is not told", () => {
    const text = render("manager", "claude", [...CORE_SLOT_ENTRIES, { ...entry("rules", "reply.output"), slot: "work.rules" as never, line: "ACME-rules" }]).system;
    expect(text).not.toContain("ACME-rules");
  });
});

describe("flags.reportCommand: the report line told is what turns the page rule to the ReportSpec way", () => {
  const report = (extra: Partial<Entry> = {}): Entry => ({ plugin: "botling.report", id: REPORT_SLOT.id, slot: "reply.output", line: REPORT_SLOT.line, roles: REPORT_SLOT.roles, tool: REPORT_TOOL, ...extra });
  const results = (role: Role, engine: Engine, slots: readonly SlotEntry[]) => lines(render(role, engine, slots).system).find((line) => line.includes("Results meant for the user")) ?? "";

  it("with the line told (a resolved command) the results rule names the hand-written page as any other page", () => {
    // The main bot of Claude or Codex makes no pages: its prompt has no results rule with the page sentences, so the swap has no place there.
    for (const engine of ["claude", "codex", "agy"] as const) for (const role of ["main", "manager", "bot"] as const) {
      if (role === "main" && engine !== "agy") continue;
      expect(results(role, engine, withPluginSlots([report()])), `${role} ${engine}`).toContain(REPORT_FIRST_PAGE);
      expect(results(role, engine, withPluginSlots([report()])), `${role} ${engine}`).not.toContain(HAND_WRITTEN_PAGE);
    }
  });
  it("without it (no plugin, no resolved command, another id, another slot, another role) the results rule keeps the hand-written page", () => {
    for (const slots of [[], [report({ tool: undefined })], [report({ id: "acme.page" })], [report({ slot: "actions.tags" })], [report({ roles: ["main"] })]]) {
      expect(results("manager", "claude", withPluginSlots(slots as Entry[]))).toContain(HAND_WRITTEN_PAGE);
      expect(results("manager", "claude", withPluginSlots(slots as Entry[]))).not.toContain(REPORT_FIRST_PAGE);
    }
  });
  it("the page sentences are the core's in both cases: the plugin's line only says how a report is built", () => {
    for (const slots of [withPluginSlots([]), withPluginSlots([report()])]) {
      const rule = results("manager", "claude", slots);
      expect(rule).toContain("Every result page, the local fallback included, is one report built from a ReportSpec v2 JSON with the report command.");
      expect(rule).toContain("stays short in chat.");
    }
  });
});

describe("the third-party text the old promptSections carried, as one line (B2: cut and warned this release, refused the next)", () => {
  it("collapses white space to one line, drops a list marker, keeps a short line as it is", () => {
    expect(oneLine("  First.\n  Second.  ", 240)).toEqual({ line: "First. Second.", changed: true });
    expect(oneLine("- Listed", 240)).toEqual({ line: "Listed", changed: false });
    expect(oneLine("  Plain  ", 240)).toEqual({ line: "Plain", changed: false });
  });
  it("cuts at a word to the cap and ends with an ellipsis, never inside a placeholder, never over the cap", () => {
    for (const cap of [240, 400]) {
      const long = oneLine(`${"word ".repeat(200)}end`, cap);
      expect(long.changed).toBe(true);
      expect(long.line.length).toBeLessThanOrEqual(cap);
      expect(long.line.endsWith("…")).toBe(true);
      expect(long.line).not.toMatch(/ …$/);
    }
    const straddle = oneLine(`${"x ".repeat(115)}{{command}} tail words`, 240);
    expect(straddle.line).not.toContain("{{");
    expect(straddle.line.length).toBeLessThanOrEqual(240);
    expect(oneLine(`${"y".repeat(300)}`, 240).line).toHaveLength(240);
  });
});

describe("the three built-in plugins keep one line each, and the detail in their skill (B1)", () => {
  const plugins = [
    { name: "botling.report", skill: "report", slot: "reply.output" },
    { name: "botling.whiteboard", skill: "whiteboard", slot: "actions.tags" },
    { name: "botling.pin-area", skill: "pin-area", slot: "actions.tags" },
  ] as const;
  for (const { name, skill, slot } of plugins) {
    const folder = new URL(`../../builtin-plugins/${name}/`, import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL("package.json", folder), "utf8")).ccb.contributes;
    it(`${name}: declares promptSlots (no promptSections), one line within the cap, naming its own skill, which ships with the plugin`, () => {
      expect(manifest.promptSections).toBeUndefined();
      expect(manifest.promptSlots).toHaveLength(1);
      const entry = manifest.promptSlots[0];
      expect(entry.slot).toBe(slot);
      expect(entry.line).not.toMatch(/[\r\n]/);
      expect(entry.line.length).toBeLessThanOrEqual(SLOT_CAPS[slot as "reply.output"].entry);
      expect(entry.id.startsWith(`${name}.`)).toBe(true);
      expect(entry.skill).toBe(`${name}:${skill}`);
      // The line tells the bot which skill to load.
      expect(entry.line).toContain(`${skill} skill (${name})`);
      expect(manifest.skills).toBe("skills");
      expect(existsSync(new URL(`skills/${skill}/SKILL.md`, folder))).toBe(true);
      expect(readFileSync(new URL(`skills/${skill}/SKILL.md`, folder), "utf8")).toMatch(new RegExp(`^---\\nname: ${skill}\\n`));
    });
  }
  it("the whiteboard and pin-area skills hold what the prompt no longer says (formats, sizes, when to use)", () => {
    const whiteboard = readFileSync(new URL("../../builtin-plugins/botling.whiteboard/skills/whiteboard/SKILL.md", import.meta.url), "utf8");
    expect(whiteboard).toContain("<whiteboard");
    expect(whiteboard).toMatch(/1x1/);
    expect(whiteboard).toMatch(/2x1/);
    expect(whiteboard).toContain("command=");
    const pin = readFileSync(new URL("../../builtin-plugins/botling.pin-area/skills/pin-area/SKILL.md", import.meta.url), "utf8");
    expect(pin).toContain("<pin-card");
    expect(pin).toContain("<pin-say");
    expect(pin).toMatch(/run\|wait\|done|run, wait|`run`/);
  });
});
