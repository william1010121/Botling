import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SLOT_CAPS } from "../../src/core/prompt-arch/schema";
import { REPORT_SLOT } from "../report-section";

describe("report package content", () => {
  it("ships the contribution used in the host prompt matrix", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../builtin-plugins/botling.report/package.json", import.meta.url), "utf8"));
    expect(manifest.ccb.contributes.promptSlots).toEqual([REPORT_SLOT]);
  });

  it("ships the free-form skill, guide, shell, ML appendix, and kit with the policy rules preserved", () => {
    const folder = new URL("../../builtin-plugins/botling.report/skills/report/", import.meta.url);
    const skill = readFileSync(new URL("SKILL.md", folder), "utf8");
    expect(skill).toMatch(/A report page is made ONLY when the user explicitly asks for a report or a page, or after you asked in the chat/);
    expect(skill).toContain("never on your own, however long or visual the result is");
    expect(skill).toContain("Choose a structure for the topic using the guide");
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
    // Policy the free-form switch must not change: without a yes the result stays in chat (no inline report block), and delivery
    // goes through the results rule (Artifact unless sensitive / local), never a fixed file:// link.
    expect(skill).toContain("Without that, keep it in chat as text");
    expect(skill).not.toContain("inline-report-block");
    expect(skill).not.toMatch(/inline (report )?block/i);
    expect(skill).toContain("as the results rule says");
    expect(skill).not.toContain("file://");
    expect(skill).toContain("Run the report command your instructions name, exactly as quoted (");
    expect(skill).toContain("never paste the report body into chat");
    for (const rel of ["guide.md", "ml-experiments.md", "shell.html", "kit/mkfig.py", "kit/shot.py", "kit/diagram.mjs"]) {
      expect(existsSync(new URL(rel, folder)), rel).toBe(true);
    }
    const freeGuide = readFileSync(new URL("guide.md", folder), "utf8");
    expect(freeGuide).toContain("--diagram");
    expect(freeGuide).toContain("環形圖或單一堆疊長條，並在標題或圖中央標出總量");
    expect(freeGuide).toContain("從起點經各項增量累積到終點或高點，用瀑布圖");
    expect(freeGuide).toContain("優先用甘特圖");
    expect(freeGuide).toContain("標出任務起訖與相依關係");
    expect(freeGuide).toContain("切勿編造精確日期");
    expect(freeGuide).toContain("shot.py");
    expect(freeGuide).toContain("ml-experiments.md");
    expect(freeGuide).toContain("架構或概念");
    expect(freeGuide).toContain("進度或決策");
    expect(freeGuide).toContain("實驗結果");
    expect(freeGuide).toContain("最多兩句圖說");
    expect(freeGuide).toContain("每節可見正文超過 120 字");
    expect(freeGuide).toContain("全頁超過 600 字");
    expect(freeGuide).toContain("數字卡的標籤或數字欄超過 40 字");
    expect(freeGuide).toContain('class="more"');
    expect(freeGuide).toContain("$$");
    expect(freeGuide).toContain("絕不臆測歸因");
    expect(freeGuide).toContain("分開已驗證的事實與推論");
    expect(freeGuide).toContain("不宣稱沒做過的驗證");
    expect(freeGuide).toContain("省略例行免責聲明");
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
