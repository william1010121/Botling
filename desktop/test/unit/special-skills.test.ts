// M8b: special skills, the skills one bot is given by name besides the common set (src/core/special-skills.ts; settings.json `botSkills`).
// What these tests pin:
//  - the setting: by folder (project bot or bot of its own, never its sub bots) and by id; a malformed or unsafe value is none;
//  - the skills are found in the sources in order, only with a SKILL.md; the Claude plugin folder is made for the bot that has them and no other;
//  - the text: the special skills are the very last lines of a v2 text, everything before them is byte for byte the text without them, and without
//    skills (or in any other layout or engine) nothing about them is in the text;
//  - the common skill default is ego-browser and clean-flowchart and nothing else.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { composeSystem, makeContext, normalize } from "../../src/core/prompt-arch";
import { SPECIAL_SKILLS_CLAUDE_PLUGIN, specialSkillsText } from "../../src/core/prompt-arch/words";
import { botPrompts, CORE_SLOT_ENTRIES, desktopPrompts } from "../../src/core/prompts";
import { DEFAULT_ORCHESTRATION_RULES } from "../../src/core/orchestration/default-rules";
import { COMMON_SKILLS_DEFAULT, claudePluginName } from "../../src/core/plugins/engine-skills";
import { CoreSend } from "../../src/core/server/send";
import { SPECIAL_SKILLS_MAX, SPECIAL_SKILLS_PLUGIN, resolveSpecialSkills, specialSkillDirs, specialSkillNames, specialSkillSources, specialSkillsStamp } from "../../src/core/special-skills";

vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => true }));

const roots: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "botling-special-skills-")); roots.push(dir); return dir; };
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });
const skill = (root: string, name: string) => { mkdirSync(join(root, name), { recursive: true }); writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n`); return join(root, name); };

describe("the botSkills setting", () => {
  const folder = temp();
  const raw = { botSkills: { [folder]: ["colab-ops"], "SUB-ID": ["ego-browser", "colab-ops"] } };
  it("a folder key is the project bot (or the bot of its own) working there; an id key is that one bot, a sub bot too", () => {
    expect(specialSkillNames(raw, { id: "PROJECT-ID", folder })).toEqual(["colab-ops"]);
    expect(specialSkillNames(raw, { id: "SUB-ID", folder, parent: "PROJECT-ID" })).toEqual(["ego-browser", "colab-ops"]);
    // A sub bot shares the project's folder but is not given the project bot's skills by it.
    expect(specialSkillNames(raw, { id: "OTHER-SUB", folder, parent: "PROJECT-ID" })).toEqual([]);
    expect(specialSkillNames(raw, { id: "OTHER", folder: temp() })).toEqual([]);
  });
  it("a symlink to the folder is the folder; a relative key never matches", () => {
    const link = join(temp(), "link");
    symlinkSync(folder, link);
    expect(specialSkillNames({ botSkills: { [link]: ["colab-ops"] } }, { id: "A", folder })).toEqual(["colab-ops"]);
    expect(specialSkillNames({ botSkills: { colab: ["colab-ops"] } }, { id: "A", folder: "colab" })).toEqual([]);
  });
  it("none without the setting, and none from a malformed one", () => {
    for (const value of [undefined, null, 7, "colab-ops", ["colab-ops"], { [folder]: "colab-ops" }, { [folder]: { 0: "colab-ops" } }]) {
      expect(specialSkillNames(value === undefined ? {} : { botSkills: value }, { id: "A", folder }), JSON.stringify(value)).toEqual([]);
    }
    expect(specialSkillNames(undefined, { id: "A", folder })).toEqual([]);
  });
  it("only folder-name-safe names, once each, at most SPECIAL_SKILLS_MAX; keys that are built-ins are no key (CS-01)", () => {
    const many = Array.from({ length: SPECIAL_SKILLS_MAX + 5 }, (_, i) => `skill-${i}`);
    expect(specialSkillNames({ botSkills: { A: ["../etc", "a/b", ".", "..", "", " x", "a b", "x\ny", 3, null, "ok", "ok", "Ok.v2_1"] } }, { id: "A" })).toEqual(["ok", "Ok.v2_1"]);
    expect(specialSkillNames({ botSkills: { A: many } }, { id: "A" })).toHaveLength(SPECIAL_SKILLS_MAX);
    for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect(specialSkillNames({ botSkills: {} }, { id }), id).toEqual([]);
  });
  it("a folder key and an id key for the same bot are one list", () => {
    expect(specialSkillNames({ botSkills: { A: ["one", "two"], [folder]: ["two", "three"] } }, { id: "A", folder })).toEqual(["one", "two", "three"]);
  });
});

describe("finding the skills", () => {
  it("looks in the sources in order and needs a folder with a SKILL.md (a link to one counts; its real folder is given)", () => {
    const first = temp(), second = temp(), outside = temp();
    skill(first, "in-first"); skill(second, "in-first"); skill(second, "in-second");
    mkdirSync(join(first, "no-skill-file"));
    const real = skill(outside, "owner-folder");
    symlinkSync(real, join(second, "linked"));
    const found = resolveSpecialSkills(["in-first", "in-second", "linked", "no-skill-file", "missing", "../x"], [first, second]);
    expect(found.map((entry) => entry.name)).toEqual(["in-first", "in-second", "linked"]);
    expect(found[0]!.folder).toBe(join(first, "in-first"));
    expect(found[2]!.folder.endsWith("owner-folder")).toBe(true);
  });
  it("the sources are the app's own folder, then the user's Claude skills, then ~/.agents/skills", () => {
    expect(specialSkillSources("/data", {}, "/home/u")).toEqual(["/data/special-skills", "/home/u/.claude/skills", "/home/u/.agents/skills"]);
    expect(specialSkillSources("/data", { CLAUDE_CONFIG_DIR: " /cfg " }, "/home/u")[1]).toBe("/cfg/skills");
  });
  it("the stamp names each skill and where it is, so a change restarts the head", () => {
    expect(specialSkillsStamp([])).toEqual([]);
    expect(specialSkillsStamp([{ name: "a", folder: "/x/a" }])).toEqual(["special:a=/x/a"]);
  });
});

describe("the Claude plugin folder of a bot's special skills", () => {
  it("is a plugin named botling-special whose skills are links to the found folders, one folder per bot", () => {
    const data = temp(), sources = temp();
    const colab = skill(sources, "colab-ops");
    const [dir, ...rest] = specialSkillDirs(data, "BOT-A", [{ name: "colab-ops", folder: colab }]);
    expect(rest).toEqual([]);
    expect(dir).toBe(join(data, "plugin-skills", "special", "BOT-A", "claude", SPECIAL_SKILLS_PLUGIN));
    expect(JSON.parse(readFileSync(join(dir!, ".claude-plugin", "plugin.json"), "utf8")).name).toBe(SPECIAL_SKILLS_CLAUDE_PLUGIN);
    expect(readFileSync(join(dir!, "skills", "colab-ops", "SKILL.md"), "utf8")).toContain("name: colab-ops");
    expect(specialSkillDirs(data, "BOT-B", [])).toEqual([]);
    expect(existsSync(join(data, "plugin-skills", "special", "BOT-B"))).toBe(false);
  });
  it("the prompt's plugin name is the one Claude gives the plugin", () => {
    expect(claudePluginName(SPECIAL_SKILLS_PLUGIN)).toBe(SPECIAL_SKILLS_CLAUDE_PLUGIN);
  });
  it("a skill taken out of the setting loses its link (only links are removed), and a bot with none gets no folder", () => {
    const data = temp(), sources = temp();
    const a = skill(sources, "a"), b = skill(sources, "b");
    specialSkillDirs(data, "BOT", [{ name: "a", folder: a }, { name: "b", folder: b }]);
    const root = join(data, "plugin-skills", "special", "BOT", "skills");
    writeFileSync(join(root, "keep.txt"), "mine");
    expect(readdirSync(root).sort()).toEqual(["a", "b", "keep.txt"]);
    expect(specialSkillDirs(data, "BOT", [{ name: "a", folder: a }])).toHaveLength(1);
    expect(readdirSync(root).sort()).toEqual(["a", "keep.txt"]);
    expect(specialSkillDirs(data, "BOT", [])).toEqual([]);
    expect(readdirSync(root)).toEqual(["keep.txt"]);
    // The owner's folder is never touched by a removal.
    expect(lstatSync(a).isDirectory()).toBe(true);
  });
  it("an id that is not a safe path part gets nothing", () => {
    const data = temp();
    const a = skill(temp(), "a");
    for (const id of ["..", "a/b", "", null, undefined, "x y"]) expect(specialSkillDirs(data, id as never, [{ name: "a", folder: a }]), String(id)).toEqual([]);
    expect(existsSync(join(data, "plugin-skills"))).toBe(false);
  });
});

describe("only the bot that has them gets them (CoreSend.agentWiring)", () => {
  const data = temp();
  const colabFolder = temp(), otherFolder = temp();
  skill(join(data, "special-skills"), "colab-ops");
  const registry = { claudeParts: () => [], plugins: [], skillRoots: () => [], contributions: () => [], secretEnvironments: () => [] };
  const settings = { botSkills: { [colabFolder]: ["colab-ops", "not-installed"] } };
  const fake = { plugins: { registry, agentCommands: () => [] }, options: { dataDir: data }, skillPlace: CoreSend.prototype.skillPlace, settingsFile: () => settings, specialSkills: CoreSend.prototype.specialSkills };
  const wire = (bot?: { id: string; folder: string; parent?: string | null }) => CoreSend.prototype.agentWiring.call(fake as never, bot);

  it("the colab bot's dirs end with its special skills; every other bot, a sub bot of it, and a call without a bot have none", () => {
    const colab = wire({ id: "COLAB-ID", folder: colabFolder });
    expect(colab.dirs).toEqual([join(data, "plugin-skills", "special", "COLAB-ID", "claude", SPECIAL_SKILLS_PLUGIN)]);
    expect(readdirSync(join(colab.dirs[0]!, "skills"))).toEqual(["colab-ops"]);
    expect(wire({ id: "OTHER-ID", folder: otherFolder }).dirs).toEqual([]);
    expect(wire({ id: "COLAB-SUB", folder: colabFolder, parent: "COLAB-ID" }).dirs).toEqual([]);
    expect(wire().dirs).toEqual([]);
    expect(existsSync(join(data, "plugin-skills", "special", "OTHER-ID"))).toBe(false);
  });
  it("the special folder comes after the common one and the plugins' own, so those dirs are the same as for a bot without special skills", () => {
    const common = join(data, "common-skills");
    skill(common, "ego-browser");
    const without = wire({ id: "OTHER-ID", folder: otherFolder }).dirs, withSpecial = wire({ id: "COLAB-ID", folder: colabFolder }).dirs;
    expect(without).toHaveLength(1);
    expect(withSpecial.slice(0, without.length)).toEqual(without);
    expect(withSpecial).toHaveLength(without.length + 1);
    // Codex's and Antigravity's roots are shared by every bot: nothing special in them.
    expect(wire({ id: "COLAB-ID", folder: colabFolder }).skillRoots).toEqual(wire({ id: "OTHER-ID", folder: otherFolder }).skillRoots);
  });
});

describe("the text", () => {
  const profile = { name: "colab", role: "manager" as const, folder: "/p/colab", memoryPath: ".bot/memory.md", job: null, instructions: "Prefer small diffs.\nKeep tests quick.", id: "mgr-id" };
  const base = botPrompts({ profile, inlineBlocks: true });
  const text = (specialSkills?: readonly string[], layout: "legacy" | "v2" = "v2", engine: "claude" | "codex" = "claude") =>
    desktopPrompts(engine === "claude" ? base : botPrompts({ profile, inlineBlocks: true, engine }), { ...profile, ...(specialSkills ? { specialSkills } : {}) }, engine, true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES, true, layout).system;
  const CLOSE = "\n</bot>";

  it("is absent when there are no special skills (none, an empty list, or another layout or engine)", () => {
    const plain = text();
    expect(text([])).toBe(plain);
    expect(plain).not.toContain("special skills");
    expect(plain).not.toContain(SPECIAL_SKILLS_CLAUDE_PLUGIN);
    expect(text(["colab-ops"], "legacy")).toBe(text(undefined, "legacy"));
    expect(text(["colab-ops"], "v2", "codex")).toBe(text(undefined, "v2", "codex"));
  });
  it("is the last thing in the text: after <bot>'s facts and the user's instructions, inside the last section", () => {
    const withSkills = text(["colab-ops"]);
    expect(withSkills.endsWith(`${specialSkillsText(["colab-ops"])}${CLOSE}`)).toBe(true);
    expect(withSkills.lastIndexOf("## Your special skills")).toBeGreaterThan(withSkills.indexOf("The user's instructions for this bot:"));
    expect(withSkills.lastIndexOf("<bot>")).toBeLessThan(withSkills.indexOf("## Your special skills"));
    expect(withSkills.match(/## Your special skills/g)).toHaveLength(1);
    expect(withSkills).toContain(`${SPECIAL_SKILLS_CLAUDE_PLUGIN}:<name>`);
    expect(withSkills).toContain("- colab-ops");
    const ctx = makeContext(normalize({ profile, inlineBlocks: true }), { profile: { ...profile, specialSkills: ["colab-ops"] }, engine: "claude", claudeWorkers: true, slots: CORE_SLOT_ENTRIES, rules: DEFAULT_ORCHESTRATION_RULES, inlineBlocks: true, layout: "v2" });
    const manifest = composeSystem(ctx).manifest;
    expect(manifest.at(-1)).toMatchObject({ id: "v2.bot-skills", section: "bot" });
    expect(manifest.slice(0, -1).every((entry) => entry.end <= manifest.at(-1)!.start)).toBe(true);
  });
  it("leaves everything before it byte for byte the text without special skills (the cacheable prefix), for one skill and for several", () => {
    const plain = text();
    expect(plain.endsWith(CLOSE)).toBe(true);
    const prefix = plain.slice(0, -CLOSE.length);
    for (const names of [["colab-ops"], ["colab-ops", "ego-browser", "clean-flowchart"]]) {
      const withSkills = text(names);
      expect(withSkills.startsWith(`${prefix}\n`), names.join()).toBe(true);
      expect(withSkills.slice(prefix.length)).toBe(`\n${specialSkillsText(names)}${CLOSE}`);
    }
    // Whatever the skills are, the part before <bot> is the same.
    expect(text(["a"]).slice(0, text(["a"]).indexOf("\n<bot>\n"))).toBe(plain.slice(0, plain.indexOf("\n<bot>\n")));
  });
  it("names only skill-folder-safe names, one per line", () => {
    const out = specialSkillsText(["ok", "bad name", "x\n- injected", "../up", "fine.v2"]);
    expect(out.split("\n").slice(2)).toEqual(["- ok", "- fine.v2"]);
  });
});

describe("the common skill default", () => {
  it("is ego-browser and clean-flowchart, and nothing else", () => {
    expect([...COMMON_SKILLS_DEFAULT]).toEqual(["ego-browser", "clean-flowchart"]);
  });
  it("is what scripts/seed-common-skills.sh puts in <data>/common-skills (and no other skill name)", () => {
    const script = readFileSync(join(__dirname, "..", "..", "scripts", "seed-common-skills.sh"), "utf8");
    for (const name of COMMON_SKILLS_DEFAULT) expect(script).toContain(`/${name}`);
    expect([...new Set([...script.matchAll(/"\$target\/([A-Za-z0-9._-]+)"/g)].map((match) => match[1]))].sort()).toEqual([...COMMON_SKILLS_DEFAULT].sort());
  });
});
