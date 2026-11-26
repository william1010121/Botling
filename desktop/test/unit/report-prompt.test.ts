// The report page line (2.0 only; prompt architecture M2: one line of the slot reply.output, the rest in botling.report's skill): every bot, the main
// bot and Codex workers are told to build report pages as ReportSpec v2 with the app's report command, right after the results rule, whose hand-written
// page is then for other pages only (reports go the ReportSpec way: Math, 2026-11-06); nothing else changes.
// Without the command (headless tests) nothing is added.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { botPrompts, desktopPrompts, codexLocalReportRule, codexWorkerInstructions, shellQuote, type ReportTool } from "../../src/core/prompts";
import { REPORT_SLOT, reportPageLine, reportSlots } from "../report-section";

const tool: ReportTool = { command: "env -u ELECTRON_RUN_AS_NODE '/Applications/Botling 2.app/Contents/MacOS/Botling 2' --render-report", docs: "/Applications/Botling 2.app/Contents/Resources/report/report-blocks.md" };
const profile = (role: "main" | "manager" | "bot") => ({ name: "P", role, folder: "/tmp/p", memoryPath: role === "main" ? "memory.md" : ".bot/memory.md", job: role === "bot" ? "News" : null });

describe("the report page rule as botling.report gives it", () => {
  const paths = ["/tmp/p/artifacts", "/tmp/p/.bot/artifacts", "/x/My Project's/.bot/artifacts", "<your artifacts folder>"];
  const tools: ReportTool[] = [tool, { command: "ELECTRON_RUN_AS_NODE=1 '/usr/bin/node' '/a b/report.cjs'", docs: "/a b/it's/report-blocks.md" }];
  it("is the manifest's one line, with the command, the guide and the artifacts folder filled in, for any of them", () => {
    for (const t of tools) for (const artifacts of paths) {
      expect(reportPageLine(t, artifacts)).toBe(`- A report page is built from a ReportSpec v2 JSON, not written as HTML by hand: before writing one, load the report skill (botling.report); it reads ${shellQuote(t.docs)} for the format and runs ${t.command} spec.json ${shellQuote(`${artifacts}/<english-name>.html`)} (--slides for a 16:9 deck), then fixes what the command reports.`);
    }
  });
  for (const role of ["main", "manager", "bot"] as const) {
    it(`puts the report line in <reply> and leaves the rest of the v2 sections unchanged, for a ${role}`, () => {
      const plain = botPrompts({ profile: profile(role), engine: "claude" });
      const got = desktopPrompts(plain, profile(role), "claude", true, reportSlots(tool));
      const bare = desktopPrompts(plain, profile(role));
      const line = reportPageLine(tool, "<artifacts folder>").slice(2);
      expect(got.system.split("\n")).toContain(line);
      expect(bare.system).not.toContain(line);
      expect(got.system.split("\n").filter((l) => l !== line).join("\n")).toBe(bare.system);
      expect(got.codexWorkerSystem.split("\n")).toContain(line);
      expect(got.codexWorkerSystem.split("\n").filter((l) => l !== line).join("\n")).toBe(bare.codexWorkerSystem);
    });
  }
  it("the manifest's slot, command and skill agree, and the guide is shell-quoted", () => {
    expect(REPORT_SLOT).toMatchObject({ slot: "reply.output", command: "botling.report.render", skill: "botling.report:report" });
    expect(REPORT_SLOT.line.length).toBeLessThanOrEqual(400);
    expect(reportPageLine(tool, "/x")).toContain(`it reads ${shellQuote(tool.docs)} for the format`);
  });
});

describe("the report page rule", () => {
  for (const role of ["main", "manager", "bot"] as const) {
    for (const engine of ["claude", "codex"] as const) {
      it(`sits in <reply> for a ${role} (${engine}) and keeps the rest unchanged`, () => {
        const plain = botPrompts({ profile: profile(role), engine });
        const ours = desktopPrompts(plain, profile(role), engine, true, reportSlots(tool));
        const bare = desktopPrompts(plain, profile(role), engine, true);
        const line = reportPageLine(tool, "<artifacts folder>").slice(2);
        const reply = ours.system.slice(ours.system.indexOf("<reply>\n"), ours.system.indexOf("</reply>"));
        expect(reply.split("\n")).toContain(line);
        expect(ours.system.split("\n").filter((l) => l !== line).join("\n")).toBe(bare.system);
        expect(ours.codexWorkerSystem.split("\n")).toContain(line);
        expect(line).toContain(`${tool.command} spec.json '<artifacts folder>/<english-name>.html' (--slides`);
        expect(line).toContain(`it reads '${tool.docs}'`);
      });
    }
  }

  it("names the skill to load and leaves publishing to the results rule", () => {
    const line = reportPageLine(tool, "/x/artifacts");
    expect(line).toContain("load the report skill (botling.report)");
    expect(line).not.toMatch(/Artifact tool|claude\.ai|results rule/);
    expect(line.split("\n")).toHaveLength(1);
  });

  for (const engine of ["claude", "codex", "agy"] as const) {
    it(`keeps the ask-only page invariant in core and the one-line report slot in <reply> (${engine})`, () => {
      for (const role of ["main", "manager", "bot"] as const) {
        const ours = desktopPrompts(botPrompts({ profile: profile(role), engine }), profile(role), engine, true, reportSlots(tool));
        expect(ours.system).toContain("a page is made only when the user asked or agreed (invariant 6)");
        expect(ours.system).toContain("A report page is built from a ReportSpec v2 JSON, not written as HTML by hand");
        expect(ours.system).not.toMatch(/never on your own|never paste the report body|Do you want this as a report page/);
      }
    });
  }

  it("keeps the rest of the plugin's former text in its skill, which the line sends the bot to", () => {
    const skill = readFileSync(new URL("../../builtin-plugins/botling.report/skills/report/SKILL.md", import.meta.url), "utf8");
    expect(skill).toMatch(/A report page is made ONLY when the user explicitly asks for a report or a page, or after you asked in the chat/);
    expect(skill).toContain("never on your own, however long or visual the result is");
    expect(skill).toContain("The page opens with one sentence that answers the user's question");
    expect(skill).toContain("never by writing HTML");
    expect(skill).toMatch(/read `report-blocks.md` in this folder/);
    expect(skill).toContain("`{ok, errors, warnings, htmlPath, link}`");
    expect(skill).toContain("(at most twice)");
    expect(skill).toContain("add `--slides` for a 16:9 deck, `--force` to replace a page");
    expect(skill).toContain("The chat reply carries only a brief conclusion and the link");
    expect(skill).toContain("Run the report command your instructions name, exactly as quoted (");
    expect(skill).toContain("never paste the report body into chat");
  });

  it("adds nothing when the app has no report command", () => {
    const plain = botPrompts({ profile: profile("bot") });
    expect(desktopPrompts(plain, profile("bot"), "claude", true, reportSlots(null)).system).toBe(desktopPrompts(plain, profile("bot")).system);
  });
});

describe("the report page line as a shell command", () => {
  it.skipIf(spawnSync("zsh", ["-f", "-c", "true"]).error !== undefined)("keeps a spaced command path and a spaced artifacts path one argument each under zsh", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, realpathSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { execFileSync } = await import("node:child_process");
    const base = realpathSync(mkdtempSync(join(tmpdir(), "report line ")));
    const app = join(base, "Botling 2.app", "Contents", "MacOS");
    mkdirSync(app, { recursive: true });
    const binary = join(app, "Botling 2");
    writeFileSync(binary, `#!/bin/sh\n${process.execPath.replaceAll(" ", "\\ ")} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"\n`);
    chmodSync(binary, 0o755);
    const quoted = `'${binary.replaceAll("'", "'\\''")}'`;
    const artifacts = join(base, "My Project's", ".bot", "artifacts");
    const line = reportPageLine({ command: `${quoted} --render-report`, docs: join(base, "Botling 2.app", "Contents", "Resources", "report", "report-blocks.md") }, artifacts);
    const found = / and runs (.*) spec\.json (.*) \(--slides/.exec(line)!;
    const command = `${found[1]} spec.json ${found[2]}`.replace("<english-name>", "a b");
    const argv = JSON.parse(execFileSync("zsh", ["-f", "-c", command], { encoding: "utf8" }));
    expect(argv).toEqual(["--render-report", "spec.json", join(artifacts, "a b.html")]);
    expect(line).toContain(`it reads '${join(base, "Botling 2.app", "Contents", "Resources", "report", "report-blocks.md")}'`);
  });
});


describe("report writing guidance", () => {
  // The prompt line only says how a report is built and which skill to load; the writing rules it used to carry live in the guide the skill reads before every spec.
  const guide = readFileSync(new URL("../../docs/report-blocks.md", import.meta.url), "utf8");
  it("keeps the prompt line to one short line and sends the bot to the skill and the guide for every rule", () => {
    const line = reportPageLine(tool, "/x/artifacts");
    expect(line.length).toBeLessThan(600);
    expect(line).toContain(`it reads ${shellQuote(tool.docs)} for the format`);
    expect(line).toContain("load the report skill (botling.report)");
    for (const moved of ["ASD-STE100", "mechanical confidence", "first page carries", "flow plus a table"]) expect(line).not.toContain(moved);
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

describe("natural Markdown reply guidance reaches every engine", () => {
  for (const engine of ["claude", "codex", "agy"] as const) {
    it(`uses natural Markdown guidance without the retired 3-sentence/plain-prose limits (${engine})`, () => {
      for (const role of ["bot", "manager"] as const) {
        const ours = desktopPrompts(botPrompts({ profile: profile(role), engine }), profile(role), engine, true, reportSlots(tool)).system;
        expect(ours).toContain("Write naturally in Markdown (headings, lists, tables, code blocks");
        expect(ours).not.toContain("Plain prose, no headings");
        expect(ours).not.toMatch(/at most 3 short plain sentences|≤3 short sentences/i);
      }
    });
  }

  it("puts the reply guidance in <reply> before the delegation policy in <work> on Antigravity", () => {
    const system = desktopPrompts(botPrompts({ profile: profile("bot"), engine: "agy" }), profile("bot"), "agy", true, reportSlots(tool)).system;
    expect(system).toContain("Write naturally in Markdown");
    expect(system.indexOf("<reply>")).toBeGreaterThan(-1);
    expect(system.indexOf("<reply>")).toBeLessThan(system.indexOf("<work>"));
    expect(system.indexOf("Write naturally in Markdown")).toBeLessThan(system.indexOf("Coordinator with no local shell/file tools"));
  });
});
