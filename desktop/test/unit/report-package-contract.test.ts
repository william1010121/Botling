import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SLOT_CAPS } from "../../src/core/prompt-arch/schema";
import { REPORT_SLOT } from "../report-section";

describe("report package content", () => {
  const guide = readFileSync(new URL("../../docs/report-blocks.md", import.meta.url), "utf8");
  it("ships the contribution used in the host prompt matrix", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../builtin-plugins/botling.report/package.json", import.meta.url), "utf8"));
    expect(manifest.ccb.contributes.promptSlots).toEqual([REPORT_SLOT]);
  });

  it("ships the free-form skill, guide, shell, ML appendix, and kit with the policy rules preserved", () => {
    const folder = new URL("../../builtin-plugins/botling.report/skills/report/", import.meta.url);
    const skill = readFileSync(new URL("SKILL.md", folder), "utf8");
    expect(skill).toMatch(/A report page is made ONLY when the user explicitly asks for a report or a page, or after you asked in the chat/);
    expect(skill).toContain("never on your own, however long or visual the result is");
    expect(skill).toContain("The page opens with one sentence that answers the user's question");
    expect(skill).toContain("free-form HTML");
    expect(skill).not.toContain("ReportSpec");
    expect(skill).toContain("guide.md");
    expect(skill).toContain("ml-experiments.md");
    expect(skill).toContain("--build-report");
    expect(skill).toContain("--diagram");
    expect(skill).toContain("mkfig.py");
    expect(skill).toContain("shot.py");
    expect(skill).toContain("(at most twice)");
    expect(skill).toContain("The chat reply carries only a brief conclusion and the link");
    // Policy the free-form switch must not change: the inline-block alternative and delivery through the results rule
    // (Artifact unless sensitive / local), never a fixed file:// link.
    expect(skill).toContain("Without that, the result stays in chat as text (or as inline blocks, below)");
    expect(skill).toContain('goes into ONE inline report block in the chat reply (`<show name="inline-report-block">`) and needs no page');
    expect(skill).toContain("as the results rule says");
    expect(skill).not.toContain("file://");
    expect(skill).toContain("Run the report command your instructions name, exactly as quoted (");
    expect(skill).toContain("never paste the report body into chat");
    for (const rel of ["guide.md", "ml-experiments.md", "shell.html", "kit/mkfig.py", "kit/shot.py", "kit/diagram.mjs"]) {
      expect(existsSync(new URL(rel, folder)), rel).toBe(true);
    }
    const freeGuide = readFileSync(new URL("guide.md", folder), "utf8");
    expect(freeGuide).toContain("白名單");
    expect(freeGuide).toContain("--diagram");
    expect(freeGuide).toContain("shot.py");
    expect(freeGuide).toContain("ml-experiments.md");
  });

  it("keeps in the guide every writing rule the prompt line used to carry", () => {
    expect(guide).toContain("ASD-STE100-informed plain language");
    expect(guide).toMatch(/Active voice, direct verbs/);
    expect(guide).toContain("consistent terms");
    expect(guide).toContain("keep a cause and its effect in one sentence");
    expect(guide).not.toContain("30 Chinese characters");
    expect(guide).toContain("The first page holds five things");
    expect(guide).toContain("writing guidelines, not renderer checks or formal ASD-STE100 compliance for Chinese");
    expect(guide).toContain("Keep useful technical names");
    expect(guide).toContain("gets one plain sentence or everyday analogy the first time it appears");
    expect(guide).toContain("Every number has a reference point and a meaning");
    for (const kind of ["status", "experiment", "investigation", "explainer"]) expect(guide).toContain(`### ${kind}`);
  });

  it("explains uncertainty without inventing confidence or hiding failed checks", () => {
    expect(guide).toContain("Separate verified facts from pending inferences");
    expect(guide).toContain("Do not assign mechanical confidence percentages");
    expect(guide).toContain("Omit routine defensive boilerplate");
    expect(guide).toContain("material uncertainty and failed checks");
    expect(guide).toContain("Never conceal defects or claim unperformed validation");
    expect(guide).toContain("prefer a flowchart plus a table of evidence");
    expect(guide).toContain("test commands, and preview-tool details in the internal handback");
    expect(guide).toContain("no long paths, hashes or logs in prose");
  });
});

describe("generated report writing guide", () => {
  it("ships reasoned uncertainty and causal explanations without mechanical probability bands", async () => {
    // The generator belongs to the optional report sources. Load it for this integration check.
    const generator = new URL("../../reports/v2/promptdoc.ts", import.meta.url);
    const { promptDoc } = await import(generator.href);
    const generated = promptDoc();
    const shipped = readFileSync(new URL("../../docs/report-blocks.md", import.meta.url), "utf8");
    expect(shipped).toBe(generated);
    expect(shipped).toContain("Separate verified facts from pending inferences");
    expect(shipped).toContain("Give the reason for each inference and state what remains unchecked");
    expect(shipped).toContain("Do not assign mechanical confidence percentages");
    expect(shipped).not.toMatch(/Uncertainty with words \+ %|likelihood words \+ %|95–99|80–95|55–80|45–55|20–45|5–20/);
    expect(shipped).toContain("prefer a flowchart plus a table of evidence");
    expect(shipped).toContain("Distinguish observed links from pending inferences");
    expect(shipped).toContain("ASD-STE100-informed plain language");
    expect(shipped).toContain("keep a cause and its effect in one sentence");
    expect(shipped).not.toContain("30 Chinese characters");
    expect(shipped).toContain("not renderer checks or formal ASD-STE100 compliance for Chinese");
    expect(shipped).toContain("State material uncertainty and failed checks that affect the decision");
    expect(shipped).toContain("Never conceal defects or claim unperformed validation");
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
