import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script
import { bundle, dumpPrompt, manifestOf, parseArgs, sectionsOf } from "../../scripts/dump-prompt.mjs";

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
  it("accepts v2 (or omitted) and refuses legacy or unknown layouts since M8", () => {
    expect(parseArgs(["x"]).layout ?? null).toBe(process.env.BOTLING_PROMPT_LAYOUT || null);
    expect(parseArgs(["x", "--layout", "v2"]).layout).toBe("v2");
    expect(() => parseArgs(["x", "--layout", "legacy"])).toThrow(/retired in M8/);
    expect(() => parseArgs(["x", "--layout", "v3"])).toThrow(/must be v2/);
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
    expect(out.sections.map((section: { name: string }) => section.name)).toEqual(["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"]);
    expect(out.manifest.system.chars).toBe(out.prompts.system.length);
    expect(out.manifest.system.blocks.length).toBeGreaterThan(5);
    expect(out.settings.language).toBe("en");
    expect(snapshot(data)).toEqual(before);
    expect(Object.keys(before).sort()).toEqual(["projects.json", "settings.json"]);
  }, 60_000);
  it("frames a turn as the app does: the visual-replies note (bot/delivery.ts) and Claude's html tools, for the bench", async () => {
    const built = await bundle(REPO);
    try {
      const framing = built.module.framing();
      expect(framing.graphicNote).toMatch(/^\(App: For this reply only, when html_render is available/);
      expect(framing.htmlTools.map((t: { name: string }) => t.name).sort()).toEqual(["html_preview", "html_render"]);
      expect(framing.note({ id: "00000000-0000-4000-8000-000000000000", run: 1, kind: "report", name: "worker", message: "SLOT", files: [] })).toContain("SLOT");
    } finally { built.cleanup(); }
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

  it("emits v2 eight sections by default for the project head (with or without --layout v2)", async () => {
    const def = await dumpPrompt({ bot: "Demo", engine: "claude", data, root: REPO, plugins: false });
    expect(def.sections.map((section: { name: string }) => section.name)).toEqual(["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"]);
    expect(def.prompts.system.startsWith("<role>\n")).toBe(true);
    expect(def.prompts.system).toContain("Name: Demo");
    const v2 = await dumpPrompt({ bot: "Demo", engine: "claude", data, root: REPO, plugins: false, layout: "v2" });
    expect(v2.sections.map((section: { name: string }) => section.name)).toEqual(["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"]);
    expect(v2.prompts.system).toContain("Write naturally in Markdown");
    expect(v2.prompts.system).not.toContain("<card");
  }, 120_000);

  it("M5/M8: main and maintainer dump all eight v2 sections across every engine (read-only)", async () => {
    writeFileSync(join(data, "settings.json"), JSON.stringify({ languageChoice: "en", inlineBlockGuidance: "all" }));
    const before = snapshot(data);
    const mainV2 = await dumpPrompt({ bot: "main", engine: "claude", data, root: REPO, plugins: false });
    expect(mainV2.sections.map((section: { name: string }) => section.name)).toEqual(["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"]);
    expect(mainV2.prompts.system).not.toContain("<card");
    expect(mainV2.prompts.system).not.toContain("<show");
    expect(mainV2.prompts.system).toContain("Write naturally in Markdown");

    const maintV2 = await dumpPrompt({ bot: "maintainer", engine: "claude", data, root: REPO, plugins: false });
    expect(maintV2.sections.map((section: { name: string }) => section.name)).toEqual(["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"]);
    expect(maintV2.prompts.system).not.toContain("<card");
    expect(maintV2.prompts.system).toContain("<give-component");
    expect(maintV2.prompts.system).toContain("botling-maintainer");

    // Non-Claude main and Maintainer also emit all eight v2 sections since M8.
    for (const bot of ["main", "maintainer"]) {
      for (const engine of ["codex", "agy"]) {
        const out = await dumpPrompt({ bot, engine, data, root: REPO, plugins: false });
        expect(out.sections.map((s: { name: string }) => s.name), `${bot}/${engine}`).toEqual(["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"]);
      }
    }
    expect(snapshot(data)).toEqual(before);
  }, 120_000);

  it("M6 roles (--role worker|editor|summarizer) render v2 sections and write nothing", async () => {
    expect(parseArgs(["--role", "editor"]).role).toBe("editor");
    expect(parseArgs(["--role", "summarizer"]).role).toBe("summarizer");
    expect(parseArgs(["Demo", "--role", "worker", "--engine", "codex"]).role).toBe("worker");
    expect(() => parseArgs(["Demo", "--role", "unknown"])).toThrow(/role/);

    const claudeWorker = await dumpPrompt({ bot: "Demo", role: "worker", engine: "claude", data, root: REPO, plugins: false, layout: "v2" });
    expect(claudeWorker.sections.map((s: { name: string }) => s.name)).toEqual(["role", "invariants", "reply", "work", "actions", "engine", "bot"]);
    expect(claudeWorker.prompts.system).toContain(`Working folder: ${project}`);

    const codexWorker = await dumpPrompt({ bot: "Demo", role: "worker", engine: "codex", data, root: REPO, plugins: false, layout: "v2" });
    expect(codexWorker.sections.map((s: { name: string }) => s.name)).toEqual(["role", "invariants", "reply", "work", "actions", "engine", "bot"]);

    const editor = await dumpPrompt({ role: "editor", data, root: REPO, plugins: false, layout: "v2" });
    expect(editor.sections.map((s: { name: string }) => s.name)).toEqual(["role", "invariants", "reply", "work", "engine", "bot"]);

    const summarizer = await dumpPrompt({ role: "summarizer", data, root: REPO, plugins: false, layout: "v2", language: "en" });
    expect(summarizer.sections.map((s: { name: string }) => s.name)).toEqual(["role", "invariants", "reply"]);
  }, 120_000);

  it("M7/M8: Codex and Antigravity heads dump all eight v2 sections by default", async () => {
    writeFileSync(join(data, "settings.json"), JSON.stringify({ languageChoice: "en" }));
    const before = snapshot(data);
    for (const engine of ["codex", "agy"] as const) {
      const v2 = await dumpPrompt({ bot: "Demo", engine, data, root: REPO, plugins: false });
      expect(v2.sections.map((section: { name: string }) => section.name), `${engine} v2 sections`).toEqual(["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"]);
      expect(v2.prompts.system.startsWith("<role>\n"), `${engine} v2 prefix`).toBe(true);
      expect(v2.prompts.system, `${engine} v2 name`).toContain("Name: Demo");
    }
    expect(snapshot(data)).toEqual(before);
  }, 120_000);
});
