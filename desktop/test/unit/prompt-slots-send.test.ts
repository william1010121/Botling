// The slot lines plugins give, end to end through the real CoreSend (prompt architecture M2 fix round): `promptSlots()` hands each entry's engines and abilities on to the
// builder (so the whiteboard line a plugin gives still stays out of Antigravity's text), and an entry whose command cannot be resolved is dropped whole (no literal
// "{{command}}" reaches a bot). The stub host has only what `prompts()` reads, the way scripts/dump-prompt.mjs builds one; the entries come from the shipped manifests.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../helpers";
import { CoreSend } from "../../src/core/server/send";
import { HAND_WRITTEN_PAGE, REPORT_FIRST_PAGE } from "../../src/core/prompts";
import { makeHeads } from "../../src/core/heads";
import { Layout } from "../../src/core/store/workspace";

const manifest = (name: string) => JSON.parse(readFileSync(new URL(`../../builtin-plugins/${name}/package.json`, import.meta.url), "utf8")).ccb.contributes;
type Slot = { id: string; slot: string; line: string; roles: string[]; engines?: string[]; requires?: string[]; command?: string; skill?: string };
type Command = { id: string; script: string; flag: string; docs?: string };

const report = manifest("botling.report");
const whiteboard = manifest("botling.whiteboard");
const REPORT_ENTRY = report.promptSlots[0] as Slot;
const WHITEBOARD_ENTRY = whiteboard.promptSlots[0] as Slot;
const REPORT_COMMAND = report.agentCommands[0] as Command;

const slotEntries = [
  ...report.promptSlots.map((entry: Slot) => ({ kind: "promptSlot", plugin: "botling.report", ...entry })),
  ...whiteboard.promptSlots.map((entry: Slot) => ({ kind: "promptSlot", plugin: "botling.whiteboard", ...entry })),
];
const commands = [{ plugin: "botling.report", id: REPORT_COMMAND.id, folder: "/plugins/botling.report", script: "/plugins/botling.report/report.cjs", flag: REPORT_COMMAND.flag, docs: "/plugins/botling.report/skills/report/report-blocks.md" }];

const profile = { id: "mgr", name: "P", role: "manager" as const, avatar: "", folder: "/tmp/p", memoryPath: ".bot/memory.md", storeDir: "/tmp/p/.bot", tools: [], job: null, problem: null, instructions: null };

/** A CoreSend on a stub host: `run` answers the command's line (null: it cannot be resolved), `known` the commands the plugins list. */
function send(run: (command: unknown) => string | null, known: unknown[] = commands, settings?: Record<string, unknown>) {
  const dataDir = tempDir("prompt-slots-send");
  if (settings) writeFileSync(Layout.settings(dataDir), JSON.stringify(settings));
  const host = {
    options: { dataDir, languages: ["en"], plugins: null, runCommand: run, pluginOverrides: null },
    profiles: [],
    plugins: { agentCommands: () => known, promptSlots: () => slotEntries, registry: { plugin: () => undefined } },
  };
  class Stub extends CoreSend {
    commandGuide(command: { plugin: string }) { return join("/data/plugin-guides", command.plugin, "report-blocks.md"); }
  }
  return new Stub(host as never);
}
const lines = (text: string) => text.split("\n");
const resultsRule = (text: string) => lines(text).find((line) => line.includes("Results meant for the user")) ?? "";

describe("CoreSend.promptSlots(): what an entry's engines and abilities do on the way to the text", () => {
  it("forwards engines and requires: the whiteboard line the plugin gives is told to Claude and Codex heads, never to Antigravity's", () => {
    const core = send(() => "report-cmd");
    const given = core.promptSlots().find((entry: { id: string }) => entry.id === WHITEBOARD_ENTRY.id)!;
    expect(given).toMatchObject({ engines: WHITEBOARD_ENTRY.engines, requires: WHITEBOARD_ENTRY.requires, slot: "actions.tags" });
    for (const engine of ["claude", "codex"] as const) expect(lines(core.prompts(profile as never, engine).system), engine).toContain(`- ${WHITEBOARD_ENTRY.line}`);
    expect(core.prompts(profile as never, "agy").system).not.toContain(WHITEBOARD_ENTRY.line);
  });
  it("an entry with neither keeps neither (the report line is for every engine)", () => {
    const given = send(() => "report-cmd").promptSlots().find((entry: { id: string }) => entry.id === REPORT_ENTRY.id)!;
    expect(given).not.toHaveProperty("engines");
    expect(given).not.toHaveProperty("requires");
    expect((given as { tool?: unknown }).tool).toEqual({ command: "report-cmd", docs: "/data/plugin-guides/botling.report/report-blocks.md" });
    for (const engine of ["claude", "codex", "agy"] as const) expect(send(() => "report-cmd").prompts(profile as never, engine).system, engine).toContain("runs report-cmd spec.json");
    expect(send(() => "report-cmd").prompts(profile as never, "claude").system).toContain("A report page is built from a ReportSpec v2 JSON");
  });
  it("an entry whose command cannot be resolved is dropped whole: no line, no literal placeholder, no report slot", () => {
    for (const [name, core] of [["the command runs to nothing", send(() => null)], ["the plugin lists no such command", send(() => "report-cmd", [])]] as const) {
      expect(core.promptSlots().map((entry: { id: string }) => entry.id), name).not.toContain(REPORT_ENTRY.id);
      expect(core.prompts(profile as never, "claude").system, name).not.toContain("A report page is built from a ReportSpec v2 JSON");
      for (const engine of ["claude", "codex", "agy"] as const) {
        const system = core.prompts(profile as never, engine).system;
        expect(system, `${name} ${engine}`).not.toContain("{{command}}");
        expect(system, `${name} ${engine}`).not.toContain("{{docs}}");
        expect(system, `${name} ${engine}`).not.toContain("load the report skill (botling.report)");
      }
    }
  });
  it("an entry without a command is kept as it is, whatever the commands answer", () => {
    expect(send(() => null).promptSlots().map((entry: { id: string }) => entry.id)).toContain(WHITEBOARD_ENTRY.id);
  });

  it("forwards heads.engines to v2 Codex prompts so Codex+Claude emits <handoff to=\"claude\"> and Codex+Agy omits it", () => {
    const core = send(() => "report-cmd", commands, { promptLayout: { v2: "all" } });
    const section = (name: string, text: string) => text.slice(text.indexOf(`<${name}>\n`), text.indexOf(`</${name}>`));
    const withClaude = core.prompts(profile as never, "codex", makeHeads(["claude", "codex"])).system;
    expect(withClaude.startsWith("<role>\n")).toBe(true);
    expect(section("engine", withClaude)).toContain(`<handoff to="claude">`);
    expect(section("work", withClaude)).toContain("This bot supports Claude and Codex");
    const withAgy = core.prompts(profile as never, "codex", makeHeads(["codex", "agy"])).system;
    expect(withAgy.startsWith("<role>\n")).toBe(true);
    expect(section("engine", withAgy)).not.toContain(`<handoff to="claude">`);
    expect(section("work", withAgy)).toContain("This bot supports Codex and Antigravity");
    expect(section("work", withAgy)).toContain(`<handoff to="agy"`);
  });
});
