import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script
import { dumpPrompt, manifestOf, parseArgs, sectionsOf } from "../../scripts/dump-prompt.mjs";

// desktop/scripts/dump-prompt.mjs: the exact system text of a bot, through the real CoreSend.prompts(), without writing under the data folder.
const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

describe("parseArgs", () => {
  it("takes a bot and an engine", () => {
    const o = parseArgs(["Demo", "--engine", "codex", "--manifest"]);
    expect(o.bot).toBe("Demo");
    expect(o.engine).toBe("codex");
    expect(o.mode).toBe("manifest");
  });
  it("refuses a missing bot, an unknown engine and an unknown option", () => {
    expect(() => parseArgs([])).toThrow(/which bot/);
    expect(() => parseArgs(["x", "--engine", "gpt"])).toThrow(/engine/);
    expect(() => parseArgs(["x", "--nope"])).toThrow(/unknown option/);
    expect(parseArgs(["--list"]).list).toBe(true);
  });
});

describe("--layout", () => {
  it("takes legacy or v2 (also from BOTLING_PROMPT_LAYOUT), and refuses anything else", () => {
    expect(parseArgs(["x"]).layout ?? null).toBe(process.env.BOTLING_PROMPT_LAYOUT || null);
    expect(parseArgs(["x", "--layout", "v2"]).layout).toBe("v2");
    expect(parseArgs(["x", "--layout", "legacy"]).layout).toBe("legacy");
    expect(() => parseArgs(["x", "--layout", "v3"])).toThrow(/legacy or v2/);
    expect(() => parseArgs(["x", "--layout"])).toThrow(/needs a value/);
  });
});

describe("sectionsOf", () => {
  const v2 = (sizes: number[]) => ["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"].map((name, i) => `<${name}>\n${"x".repeat(sizes[i])}\n</${name}>`).join("\n\n");
  it("gives the characters inside each section of a v2 text", () => {
    expect(sectionsOf(v2([1, 2, 3, 4, 5, 6, 7, 8]))).toEqual([["role", 1], ["invariants", 2], ["reply", 3], ["work", 4], ["state", 5], ["actions", 6], ["engine", 7], ["bot", 8]].map(([name, chars]) => ({ name, chars })));
  });
  it("is null for a legacy text, and for a text that does not close its section", () => {
    expect(sectionsOf("You are \"main\".\n- a rule\n- <role> in a line")).toBeNull();
    expect(sectionsOf("<role>\nno end")).toBeNull();
  });
});

describe("manifestOf", () => {
  const text = "Intro line\n- first rule\n  continued here\n- second rule\n\nTail";
  it("cuts the text into blocks with offsets that add up", () => {
    const m = manifestOf(text);
    expect(m.chars).toBe(text.length);
    expect(m.blocks.length).toBeGreaterThanOrEqual(3);
    for (const b of m.blocks) expect(text.slice(b.start, b.start + b.chars).length).toBe(b.chars);
    expect(m.blocks.find((b: { head: string }) => b.head.includes("first rule"))).toBeTruthy();
  });
  it("is pure: the same text gives the same manifest and hash", () => {
    expect(manifestOf(text)).toEqual(manifestOf(text));
    expect(manifestOf(text).sha256).not.toBe(manifestOf(`${text}!`).sha256);
  });
});

describe("dumpPrompt", () => {
  let data: string;
  // Every item's kind, size, content hash and link target (L-016): a write, a new folder or a touched file all show.
  const snapshot = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir, { recursive: true }).map(String).sort().map((name) => {
    const path = join(dir, name), st = lstatSync(path);
    return [name, st.isSymbolicLink() ? `link ${readlinkSync(path)}` : st.isDirectory() ? "dir" : `file ${st.size} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`];
  }));
  beforeAll(() => {
    // No "main" folder on purpose: loadProfiles would make it, and a read-only dump must not.
    data = mkdtempSync(join(tmpdir(), "dump-prompt-"));
    writeFileSync(join(data, "projects.json"), "[]");
    writeFileSync(join(data, "settings.json"), JSON.stringify({ languageChoice: "en" }));
  });
  afterAll(() => rmSync(data, { recursive: true, force: true }));
  it("assembles the main bot's system text through the real prompts() and writes nothing under the data folder", async () => {
    const before = snapshot(data);
    const out = await dumpPrompt({ bot: "main", engine: "claude", data, root: REPO });
    expect(out.prompts.system.length).toBeGreaterThan(1000);
    expect(out.prompts.system).toContain('<card title="'); // CARD_TAG_RULE, put in by CoreSend.prompts()
    expect(out.manifest.system.chars).toBe(out.prompts.system.length);
    expect(out.manifest.system.blocks.length).toBeGreaterThan(5);
    expect(out.settings.language).toBe("en");
    expect(snapshot(data)).toEqual(before);
    expect(Object.keys(before).sort()).toEqual(["projects.json", "settings.json"]);
  }, 60_000);
  it("answers an unknown bot with an error, still writing nothing", async () => {
    const before = snapshot(data);
    const out = await dumpPrompt({ bot: "no-such-bot", engine: "claude", data, root: REPO });
    expect(out.error).toBe("not found");
    expect(snapshot(data)).toEqual(before);
  }, 60_000);
});

describe("dumpPrompt with the v2 layout", () => {
  let data: string, project: string;
  const snapshot = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir, { recursive: true }).map(String).sort().map((name) => {
    const path = join(dir, name), st = lstatSync(path);
    return [name, st.isSymbolicLink() ? `link ${readlinkSync(path)}` : st.isDirectory() ? "dir" : `file ${st.size} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`];
  }));
  beforeAll(() => {
    data = mkdtempSync(join(tmpdir(), "dump-prompt-v2-"));
    project = join(data, "demo-project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(data, "projects.json"), JSON.stringify([{ avatar: "square", id: "11111111-1111-4111-8111-111111111111", folder: `file://${project}/`, name: "Demo" }]));
    writeFileSync(join(data, "settings.json"), JSON.stringify({ languageChoice: "en" }));
  });
  afterAll(() => rmSync(data, { recursive: true, force: true }));

  it("--layout v2 writes the project head in eight sections (and turns the card guidance on); legacy is the default", async () => {
    const legacy = await dumpPrompt({ bot: "Demo", engine: "claude", data, root: REPO, plugins: false });
    expect(legacy.sections).toBeNull();
    expect(legacy.prompts.system.startsWith("<role>")).toBe(false);
    const v2 = await dumpPrompt({ bot: "Demo", engine: "claude", data, root: REPO, plugins: false, layout: "v2" });
    expect(v2.sections.map((section: { name: string }) => section.name)).toEqual(["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"]);
    expect(v2.prompts.system.startsWith("<role>\n")).toBe(true);
    expect(v2.prompts.system).toContain("Name: Demo");
    expect(v2.prompts.system.length).toBeLessThan(legacy.prompts.system.length);
    // --layout legacy wins over settings.json.
    writeFileSync(join(data, "settings.json"), JSON.stringify({ languageChoice: "en", inlineBlockGuidance: "all", promptLayout: { v2: [project] } }));
    const fromSettings = await dumpPrompt({ bot: "Demo", engine: "claude", data, root: REPO, plugins: false });
    expect(fromSettings.sections).not.toBeNull();
    expect((await dumpPrompt({ bot: "Demo", engine: "claude", data, root: REPO, plugins: false, layout: "legacy" })).sections).toBeNull();
  }, 120_000);

  it("M5: main and maintainer dump cleanly in both legacy and v2 (eight sections, read-only), while non-Claude main/maintainer keep legacy", async () => {
    writeFileSync(join(data, "settings.json"), JSON.stringify({ languageChoice: "en" }));
    const before = snapshot(data);
    const mainLegacy = await dumpPrompt({ bot: "main", engine: "claude", data, root: REPO, plugins: false, layout: "legacy" });
    const mainV2 = await dumpPrompt({ bot: "main", engine: "claude", data, root: REPO, plugins: false, layout: "v2" });
    expect(mainLegacy.sections).toBeNull();
    expect(mainV2.sections.map((section: { name: string }) => section.name)).toEqual(["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"]);
    expect(mainV2.prompts.system).toContain('<card title="');
    expect(mainV2.prompts.system).not.toContain("<show");
    expect(mainV2.prompts.system.length).toBeLessThan(mainLegacy.prompts.system.length);

    const maintLegacy = await dumpPrompt({ bot: "maintainer", engine: "claude", data, root: REPO, plugins: false, layout: "legacy" });
    const maintV2 = await dumpPrompt({ bot: "maintainer", engine: "claude", data, root: REPO, plugins: false, layout: "v2" });
    expect(maintLegacy.sections).toBeNull();
    expect(maintV2.sections.map((section: { name: string }) => section.name)).toEqual(["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"]);
    expect(maintV2.prompts.system).not.toContain("<card");
    expect(maintV2.prompts.system).toContain('<show name="inline-report-block">');
    expect(maintV2.prompts.system).toContain("botling-maintainer");
    expect(maintV2.prompts.system.length).toBeLessThan(maintLegacy.prompts.system.length * 0.5);

    // Non-Claude main and Maintainer keep their legacy text whatever layout is asked for.
    expect((await dumpPrompt({ bot: "main", engine: "codex", data, root: REPO, plugins: false, layout: "v2" })).sections).toBeNull();
    expect((await dumpPrompt({ bot: "main", engine: "agy", data, root: REPO, plugins: false, layout: "v2" })).sections).toBeNull();
    expect((await dumpPrompt({ bot: "maintainer", engine: "codex", data, root: REPO, plugins: false, layout: "v2" })).sections).toBeNull();
    expect((await dumpPrompt({ bot: "maintainer", engine: "agy", data, root: REPO, plugins: false, layout: "v2" })).sections).toBeNull();
    // Dumping main and maintainer wrote nothing under data (no maintainer-skills materialized on dump).
    expect(snapshot(data)).toEqual(before);
  }, 120_000);

  it("M6 roles (--role worker|card-worker|editor|summarizer, --spec-locked) render v2 sections and write nothing", async () => {
    expect(parseArgs(["--role", "editor"]).role).toBe("editor");
    expect(parseArgs(["--role", "summarizer"]).role).toBe("summarizer");
    expect(parseArgs(["Demo", "--role", "worker", "--engine", "codex", "--spec-locked"]).specLocked).toBe(true);
    expect(() => parseArgs(["Demo", "--role", "unknown"])).toThrow(/role/);

    const claudeWorker = await dumpPrompt({ bot: "Demo", role: "worker", engine: "claude", data, root: REPO, plugins: false, layout: "v2" });
    expect(claudeWorker.sections.map((s: { name: string }) => s.name)).toEqual(["role", "invariants", "reply", "work", "actions", "engine", "bot"]);
    expect(claudeWorker.prompts.system).toContain(`Working folder: ${project}`);

    const codexLocked = await dumpPrompt({ bot: "Demo", role: "worker", engine: "codex", specLocked: true, data, root: REPO, plugins: false, layout: "v2" });
    expect(codexLocked.sections.map((s: { name: string }) => s.name)).toEqual(["role", "invariants", "reply", "work", "actions", "engine", "bot"]);
    expect(codexLocked.prompts.system).toContain("spec/ is changed only by the strong model");

    const cardWorker = await dumpPrompt({ bot: "Demo", role: "card-worker", data, root: REPO, plugins: false, layout: "v2" });
    expect(cardWorker.sections.map((s: { name: string }) => s.name)).toEqual(["role", "invariants", "reply", "work", "engine", "bot"]);
    expect(cardWorker.prompts.system).not.toContain("Files touched");

    const editor = await dumpPrompt({ role: "editor", data, root: REPO, plugins: false, layout: "v2" });
    expect(editor.sections.map((s: { name: string }) => s.name)).toEqual(["role", "invariants", "reply", "work", "engine", "bot"]);

    const summarizer = await dumpPrompt({ role: "summarizer", data, root: REPO, plugins: false, layout: "v2", language: "en" });
    expect(summarizer.sections.map((s: { name: string }) => s.name)).toEqual(["role", "invariants", "reply"]);
  }, 120_000);

  it("M7: Codex and Antigravity heads dump all eight v2 sections under --layout v2 and stay legacy under --layout legacy", async () => {
    writeFileSync(join(data, "settings.json"), JSON.stringify({ languageChoice: "en" }));
    const before = snapshot(data);
    for (const engine of ["codex", "agy"] as const) {
      const legacy = await dumpPrompt({ bot: "Demo", engine, data, root: REPO, plugins: false, layout: "legacy" });
      expect(legacy.sections, `${engine} legacy`).toBeNull();
      expect(legacy.prompts.system.startsWith("<role>"), `${engine} legacy prefix`).toBe(false);
      const v2 = await dumpPrompt({ bot: "Demo", engine, data, root: REPO, plugins: false, layout: "v2" });
      expect(v2.sections.map((section: { name: string }) => section.name), `${engine} v2 sections`).toEqual(["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"]);
      expect(v2.prompts.system.startsWith("<role>\n"), `${engine} v2 prefix`).toBe(true);
      expect(v2.prompts.system, `${engine} v2 name`).toContain("Name: Demo");
      expect(v2.prompts.system.length, `${engine} v2 shorter`).toBeLessThan(legacy.prompts.system.length);
    }
    expect(snapshot(data)).toEqual(before);
  }, 120_000);
});
