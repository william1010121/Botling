// Plugin slots (prompt architecture M2, design.md §3.2): a plugin contributes to a system text only through the slot lines it declares, one line each,
// within the slot's caps; the builder renders them (told to the bots of the entry's roles, on its engines, with the abilities it requires, in the
// order plugin then id) and nothing about them is matched or moved. The three built-in plugins that used to carry whole sections keep one line each
// and the details in their skills (B1).
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SLOT_CAPS } from "../../src/core/prompt-arch/schema";
import { botPrompts, CORE_SLOT_ENTRIES, desktopPrompts, withPluginSlots, type SlotEntry } from "../../src/core/prompts";
import { oneLine } from "../../src/core/plugins/contributions";
import { REPORT_SLOT } from "../report-section";

type Role = "main" | "manager" | "bot";
type Engine = "claude" | "codex" | "agy";
type Entry = SlotEntry & { plugin: string };
const profile = (role: Role) => ({ name: "P", role, folder: "/tmp/p", memoryPath: role === "main" ? "memory.md" : ".bot/memory.md", job: role === "bot" ? "News" : null });
const render = (role: Role, engine: Engine, slots: readonly SlotEntry[], workers = true) => desktopPrompts(botPrompts({ profile: profile(role), engine }), profile(role), engine, workers, slots);
const entry = (id: string, slot: Entry["slot"], extra: Partial<Entry> = {}): Entry => ({ plugin: "acme", id: `acme.${id}`, slot, line: `ACME-${id}`, roles: ["main", "manager", "bot"], ...extra });
const lines = (text: string) => text.split("\n");
const REPORT_TOOL = { command: "report-cmd", docs: "/x/report-blocks.md" };

const sectionOf = (text: string, name: string) => {
  const open = `<${name}>\n`, close = `\n</${name}>`;
  const start = text.indexOf(open);
  const end = text.indexOf(close, start);
  return start >= 0 && end >= 0 ? text.slice(start + open.length, end) : "";
};

describe("where a slot's lines go (v2 layout)", () => {
  it("reply.output goes in <reply>", () => {
    const text = render("manager", "claude", withPluginSlots([entry("out", "reply.output")])).system;
    expect(lines(sectionOf(text, "reply"))).toContain("ACME-out");
  });
  it("actions.tags goes in <actions>, the core's line before a plugin's", () => {
    const text = render("manager", "claude", withPluginSlots([entry("tag", "actions.tags")])).system;
    const actionLines = lines(sectionOf(text, "actions"));
    const coreAt = actionLines.indexOf(`- ${CORE_SLOT_ENTRIES[0]!.line}`);
    const tagAt = actionLines.indexOf("- ACME-tag");
    expect(coreAt).toBeGreaterThan(-1);
    expect(tagAt).toBe(coreAt + 1);
  });
  it("state.extra goes in <state>", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      const text = render("manager", engine, withPluginSlots([entry("state", "state.extra")])).system;
      expect(lines(sectionOf(text, "state")), engine).toContain("ACME-state");
    }
  });
  it("Antigravity and the main bot each get their eligible slot lines once, in their sections", () => {
    const agy = render("manager", "agy", withPluginSlots([entry("tag", "actions.tags"), entry("out", "reply.output")])).system;
    for (const mark of ["ACME-tag", "ACME-out"]) expect(lines(agy).filter((line) => line.includes(mark)), mark).toHaveLength(1);
    const main = render("main", "claude", withPluginSlots([entry("out", "reply.output"), entry("tag", "actions.tags")])).system;
    for (const mark of ["ACME-tag", "ACME-out"]) expect(lines(main).filter((line) => line.includes(mark)), mark).toHaveLength(1);
  });
  it("an app-managed worker is told the reply.output lines of its role (the engine of a worker is not the text's), and no other slot", () => {
    const slots = withPluginSlots([entry("out", "reply.output", { roles: ["manager"] }), entry("tag", "actions.tags"), entry("state", "state.extra"), entry("botonly", "reply.output", { roles: ["bot"] })]);
    const manager = render("manager", "claude", slots);
    expect(manager.codexWorkerSystem).toContain("ACME-out");
    expect(manager.codexWorkerSystem).not.toContain("ACME-botonly");
    expect(manager.codexWorkerSystem).not.toContain("ACME-tag");
    expect(manager.codexWorkerSystem).not.toContain("ACME-state");
    expect(render("bot", "claude", slots).codexWorkerSystem).toContain("ACME-botonly");
  });
});

describe("which lines a text is told", () => {
  it("the bots of the entry's roles, and no others", () => {
    const slots = withPluginSlots([entry("m", "reply.output", { roles: ["main"] }), entry("b", "reply.output", { roles: ["bot"] }), entry("mb", "reply.output", { roles: ["manager", "bot"] })]);
    const told = (role: Role) => lines(render(role, "claude", slots).system).filter((line) => line.startsWith("ACME-"));
    expect(told("main")).toEqual(["ACME-m"]);
    expect(told("manager")).toEqual(["ACME-mb"]);
    expect(told("bot")).toEqual(["ACME-b", "ACME-mb"]);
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
    const told = lines(render("manager", "claude", slots).system).filter((line) => /^[a-d]x*$/.test(line)).map((line) => line[0]);
    // 240 + 240 = 480; the next 120 would make 600, which fits (the total is a cap, not a limit below it); the last 20 does not.
    expect(told).toEqual(["a", "b", "c"]);
    const text = render("manager", "claude", slots).system;
    expect(text).not.toContain("x".repeat(241));
    expect(text).not.toContain("\none\n");
    expect(text).not.toContain("one\ntwo");
  });
  it("the caps are the design's (§3.2): reply.output 400/800, actions.tags 240/1200, state.extra 240/600", () => {
    expect(SLOT_CAPS).toEqual({ "reply.output": { entry: 400, total: 800 }, "actions.tags": { entry: 240, total: 1_200 }, "state.extra": { entry: 240, total: 600 } });
  });
  it("each guard of a line alone: a line over the entry cap, a two-line text and a blank one are left out, a line exactly at the cap is told", () => {
    for (const [slot, cap] of [["state.extra", 240], ["actions.tags", 240], ["reply.output", 400]] as const) {
      const told = (line: string) => render("manager", "claude", withPluginSlots([entry("only", slot, { line })])).system;
      const atCap = `AT${"x".repeat(cap - 2)}`;
      const prefix = slot === "actions.tags" ? "- " : "";
      expect(told(atCap), `${slot} at the cap`).toContain(`${prefix}${atCap}`);
      expect(told(`OVER${"x".repeat(cap - 3)}`), `${slot} over the cap`).not.toContain("OVERx");
      expect(told("TWOA\nTWOB"), `${slot} two lines`).not.toContain("TWOA");
      expect(told("TWOC\rTWOD"), `${slot} carriage return`).not.toContain("TWOC");
      expect(told("   "), `${slot} blank`).not.toContain("- \n");
      expect(lines(told("   ")).filter((line) => line.trim() === "-"), `${slot} blank`).toEqual([]);
    }
  });
  it("the slot's total, per slot: the entries that fit the total are told in order, the first that does not fit ends the list", () => {
    const fill = (slot: "reply.output" | "actions.tags", length: number, count: number) => Array.from({ length: count }, (_, index) => entry(`e${index}`, slot, { line: `E${index}${"x".repeat(length - 2)}` }));
    const told = (slots: Entry[], slot: "reply.output" | "actions.tags") =>
      lines(render("manager", "claude", withPluginSlots(slots)).system)
        .filter((line) => (slot === "actions.tags" ? /^- E\dx+$/.test(line) : /^E\dx+$/.test(line)))
        .map((line) => line.replace(/^- /, "")[1]);
    // reply.output: 2 x 400 = 800 fits, a third does not.
    expect(told(fill("reply.output", 400, 3), "reply.output")).toEqual(["0", "1"]);
    // actions.tags: the core's whiteboard line counts in the total; 240-character entries fill what is left of 1200.
    const core = CORE_SLOT_ENTRIES.filter((line) => line.slot === "actions.tags" && line.roles.includes("manager")).reduce((sum, line) => sum + line.line.length, 0);
    const room = Math.floor((1_200 - core) / 240);
    expect(room).toBeGreaterThan(0);
    expect(told(fill("actions.tags", 240, room + 2), "actions.tags")).toEqual(Array.from({ length: room }, (_, index) => String(index)));
  });
  it("what a worker is told filters reply.output by the worker's own engine/capabilities (L-023) and role", () => {
    const slots = withPluginSlots([
      entry("codexonly", "reply.output", { engines: ["codex"] }), entry("cards", "reply.output", { requires: ["components"] }),
      entry("managers", "reply.output", { roles: ["manager"] }), entry("botonly", "reply.output", { roles: ["bot"] }),
    ]);
    const codexWorker = render("manager", "claude", slots).codexWorkerSystem;
    expect(codexWorker).toContain("ACME-codexonly");
    expect(codexWorker).toContain("ACME-cards");
    expect(codexWorker).toContain("ACME-managers");
    expect(codexWorker).not.toContain("ACME-botonly");
    // Antigravity worker has no components and is not codex (L-023).
    const agyWorker = render("manager", "agy", slots).codexWorkerSystem;
    expect(agyWorker).not.toContain("ACME-codexonly");
    expect(agyWorker).not.toContain("ACME-cards");
    expect(agyWorker).toContain("ACME-managers");
    expect(agyWorker).not.toContain("ACME-botonly");
    // The head's own text does apply them.
    expect(render("manager", "claude", slots).system).not.toContain("ACME-codexonly");
    expect(render("manager", "agy", slots).system).not.toContain("ACME-cards");
  });
  it("work.rules is the orchestration plugin's: a plugin's line naming it is not told", () => {
    const text = render("manager", "claude", [...CORE_SLOT_ENTRIES, { ...entry("rules", "reply.output"), slot: "work.rules" as never, line: "ACME-rules" }]).system;
    expect(text).not.toContain("ACME-rules");
  });
});

describe("flags.reportCommand: the report line is emitted in <reply> only when resolved and eligible", () => {
  const report = (extra: Partial<Entry> = {}): Entry => ({ plugin: "botling.report", id: REPORT_SLOT.id, slot: "reply.output", line: REPORT_SLOT.line, roles: REPORT_SLOT.roles, tool: REPORT_TOOL, ...extra });
  const REPORT_MARK = "A report page is built from a ReportSpec v2 JSON";

  it("with a resolved report command the report slot line appears in <reply> for every role and engine", () => {
    for (const engine of ["claude", "codex", "agy"] as const) for (const role of ["main", "manager", "bot"] as const) {
      const reply = sectionOf(render(role, engine, withPluginSlots([report()])).system, "reply");
      expect(reply, `${role} ${engine}`).toContain(REPORT_MARK);
    }
  });
  it("without a resolved report command (or with wrong slot/role) no resolved report command is emitted in <reply>", () => {
    for (const slots of [[], [report({ tool: undefined })], [report({ slot: "actions.tags" })], [report({ roles: ["main"] })]]) {
      const reply = sectionOf(render("manager", "claude", withPluginSlots(slots as Entry[])).system, "reply");
      expect(reply).not.toContain(REPORT_TOOL.command);
    }
  });
  it("a report line that is left out (over its cap, past the slot's total, on another engine, needing components on Antigravity) is not emitted", () => {
    const filler = (id: string, length: number) => entry(id, "reply.output", { plugin: "aaa", id: `aaa.${id}`, line: `F${"x".repeat(length - 1)}` });
    const left: [string, Entry[], Engine][] = [
      ["over the entry cap", [report({ line: `R${"x".repeat(REPORT_SLOT.line.length + 400)}` })], "claude"],
      ["past the slot's total", [filler("one", 400), filler("two", 400), report()], "claude"],
      ["another engine", [report({ engines: ["codex"] })], "claude"],
      ["needs components on Antigravity", [report({ requires: ["components"] })], "agy"],
    ];
    for (const [name, slots, engine] of left) {
      expect(sectionOf(render("manager", engine, withPluginSlots(slots)).system, "reply"), name).not.toContain(REPORT_MARK);
    }
    expect(sectionOf(render("manager", "claude", withPluginSlots([filler("one", 400), report({ plugin: "zzz" })])).system, "reply")).toContain(REPORT_MARK);
    expect(sectionOf(render("manager", "codex", withPluginSlots([report({ engines: ["codex"] })])).system, "reply")).toContain(REPORT_MARK);
  });
  it("the core ask-only page rule stays in every system text whether or not the report plugin is installed", () => {
    for (const slots of [withPluginSlots([]), withPluginSlots([report()])]) {
      const text = render("manager", "claude", slots).system;
      expect(text).toContain("a page is made only when the user asked or agreed (invariant 6)");
      expect(text).toContain("Nothing is published, installed, removed or sent outside this chat unless the user asked for it or agreed when you asked.");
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
  it("a cut with no space to cut at goes to the cap, and drops only a placeholder that is left open", () => {
    // An open placeholder at the end of the cut is dropped, and nothing else (no space to fall back to).
    expect(oneLine(`${"y".repeat(235)}{{command}}`, 240)).toEqual({ line: `${"y".repeat(235)}…`, changed: true });
    // A placeholder the cut holds whole stays.
    const whole = oneLine(`${"y".repeat(200)}{{command}}${"z".repeat(100)}`, 240);
    expect(whole.line).toContain("{{command}}");
    expect(whole.line).toHaveLength(240);
    // A space in the first half of the cap is no place to cut at: the cut goes on to the cap.
    const early = oneLine(`a ${"y".repeat(300)}`, 240);
    expect(early.line).toBe(`a ${"y".repeat(237)}…`);
    // A space in the second half is.
    const late = oneLine(`${"y".repeat(200)} ${"z".repeat(100)}`, 240);
    expect(late.line).toBe(`${"y".repeat(200)}…`);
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
