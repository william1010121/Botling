// Result pages after the report plugin was removed (2026-12-15, the user): no bot, main bot, worker or Codex worker is told about
// a report skill, a report build command or Botling's report shell; a page is the hand-written single file of the results rule.
// The reply and evidence guidance that does not depend on that plugin still reaches every engine.
import { describe, expect, it } from "vitest";
import { botPrompts, codexLocalReportRule, codexWorkerInstructions, desktopPrompts } from "../../src/core/prompts";

const profile = (role: "main" | "manager" | "bot") => ({ name: "P", role, folder: "/tmp/p", memoryPath: role === "main" ? "memory.md" : ".bot/memory.md", job: role === "bot" ? "News" : null });
const ENGINES = ["claude", "codex", "agy"] as const;
const REMOVED = ["report skill", "build command", "--build-report", "botling.report", "Botling's shell", "ReportSpec"];

describe("no prompt names the removed report plugin", () => {
  for (const engine of ENGINES) {
    it(`a ${engine} main bot, manager and bot, and their Codex workers, are not told about it`, () => {
      for (const role of ["main", "manager", "bot"] as const) {
        const ours = desktopPrompts(botPrompts({ profile: profile(role), engine }), profile(role), engine, true);
        for (const text of [ours.system, ours.codexWorkerSystem]) for (const word of REMOVED) expect(text, `${role} ${word}`).not.toContain(word);
      }
    });
  }

  it("a local page is the hand-written single file, and a result page still answers the question first", () => {
    const system = desktopPrompts(botPrompts({ profile: profile("bot"), engine: "codex" }), profile("bot"), "codex", true).system;
    expect(system).toContain("single HTML file");
    expect(codexLocalReportRule("/x/artifacts")).toContain('a single file with its styles inline, starting with <!doctype html><meta charset="utf-8">');
    for (const word of REMOVED) expect(codexLocalReportRule("/x/artifacts")).not.toContain(word);
  });
});

describe("report writing guidance", () => {
  it("separates internal evidence from user prose while preserving preview checks and scope", () => {
    const local = codexLocalReportRule("/x/artifacts");
    const worker = codexWorkerInstructions(profile("bot"), "en");
    expect(local).toContain("preview commands, tool names, and decode checks in the internal evidence handback");
    expect(local).toContain("failed check that affects the conclusion or decision, with its practical effect");
    expect(local).toContain("validate the saved report in production PagePreview/WKWebView through ccb-preview:");
    expect(local).toContain("never fabricate replacement images or claim unperformed checks passed");
    expect(worker).toContain("Distinguish observed evidence from inference; keep internal test/preview notes separate from user prose.");
    expect(worker).toContain("verify via ccb-preview:");
    expect(worker).toContain("In research/design-only work, edit no source files");
    expect(worker).toContain("without explicit user authorization relayed by the coordinator");
  });
});

describe("natural Markdown reply guidance reaches every engine", () => {
  for (const engine of ENGINES) {
    it(`uses natural Markdown guidance without the retired 3-sentence/plain-prose limits (${engine})`, () => {
      for (const role of ["bot", "manager"] as const) {
        const ours = desktopPrompts(botPrompts({ profile: profile(role), engine }), profile(role), engine, true).system;
        expect(ours).toContain("Write naturally in Markdown (headings, lists, tables unless an app note asks for visual replies, code blocks");
        expect(ours).not.toContain("Plain prose, no headings");
        expect(ours).not.toMatch(/at most 3 short plain sentences|≤3 short sentences/i);
      }
    });
  }

  it("puts the reply guidance in <reply> before the delegation policy in <work> on Antigravity", () => {
    const system = desktopPrompts(botPrompts({ profile: profile("bot"), engine: "agy" }), profile("bot"), "agy", true).system;
    expect(system).toContain("Write naturally in Markdown");
    expect(system.indexOf("<reply>")).toBeGreaterThan(-1);
    expect(system.indexOf("<reply>")).toBeLessThan(system.indexOf("<work>"));
    expect(system.indexOf("Write naturally in Markdown")).toBeLessThan(system.indexOf("Coordinator with no local shell/file tools"));
  });
});
