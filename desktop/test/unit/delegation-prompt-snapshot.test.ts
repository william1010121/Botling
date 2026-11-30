// What the coordinator is told about delegation, per engine, with and without an app worktree. The bytes are hash-pinned for every
// role, engine, worktree and heads choice by prompt-matrix.test.ts (test/fixtures/prompt-matrix.json, re-recorded on purpose only,
// because a changed character gives every bot a new session); this file keeps the rules that must hold whatever the wording is:
// which delegation tools each engine is told about (capability gating, L-023), and where the worktree is named.
import { describe, expect, it, vi } from "vitest";
vi.mock("../../src/core/agent/agy-capabilities", async (original) => ({ ...await original<any>(), agyWorkerRuntimeEnabled: () => true }));
import { botPrompts, desktopPrompts } from "../../src/core/prompts";
import { DELEGATION_CAPS } from "../../src/core/prompts/delegation";
import { appTools } from "../../src/core/app-tools/registry";

const FOLDER = "/p/repo", TREE = "/w/repo-fix";
type Engine = "claude" | "codex" | "agy";
const profile = (role: "main" | "manager" | "bot") => ({ id: `${role}-id`, name: "P", role, folder: FOLDER, memoryPath: ".bot/memory.md", job: role === "bot" ? "Read news" : null, instructions: "X" });

function system(engine: Engine, role: "main" | "manager" | "bot", tree: string | null, appWorkers = true): string {
  const p = profile(role);
  return desktopPrompts(botPrompts({ profile: p, engine, heads: null, language: "en", workingFolder: tree }), p, engine, appWorkers).system;
}

/** The delegation tools each engine's coordinator is told about, and the ones it must never be told about. */
const TOOLS: Record<Engine, { told: string[]; never: string[] }> = {
  claude: { told: ["app_handoff", "app_task_result", "app_send_message", "app_cancel_task", "Files touched"], never: ["app_task_checkpoint", "app_reconcile_report"] },
  codex: { told: ["app_handoff", "app_task_result", "app_send_message", "app_task_checkpoint", "Files touched"], never: ["app_cancel_task", "app_reconcile_report", "Agent tool"] },
  agy: { told: ["app_handoff", "app_send_message", "app_cancel_task", "app_task_checkpoint", "app_reconcile_report", "Files touched"], never: ["app_task_result", "Agent tool"] },
};

describe("the delegation prompt, engine by engine", () => {
  for (const engine of ["claude", "codex", "agy"] as const) for (const role of ["main", "manager", "bot"] as const) {
    it(`${engine}/${role}: told the tools its engine has, and none it lacks`, () => {
      const text = system(engine, role, null);
      for (const word of TOOLS[engine].told) expect(text, word).toContain(word);
      for (const word of TOOLS[engine].never) expect(text, word).not.toContain(word);
      expect(text).not.toContain(TREE);
    });
  }

  it("Claude without app workers delegates to its own Agent tool, not to app_handoff", () => {
    const native = system("claude", "manager", null, false);
    expect(native).toContain("Agent tool");
    expect(native).not.toContain("app_handoff");
    expect(native).not.toContain("app_cancel_task");
  });

  for (const engine of ["claude", "codex", "agy"] as const) it(`${engine}: with an app worktree the prompt names it, and workers are not told to make their own`, () => {
    const folder = system(engine, "manager", null);
    const tree = system(engine, "manager", TREE);
    expect(tree).toContain(TREE);
    expect(tree).toContain(FOLDER);
    expect(tree).toMatch(/Do not tell workers to create their own git worktrees/);
    expect(folder).not.toMatch(/Do not tell workers to create their own git worktrees/);
    expect(tree).not.toBe(folder);
  });
});

// DELEGATION_CAPS.appTools gates which delegation tools the prompt names, but it does not change the v2 prompt text of every engine, so the hash
// matrix cannot see it drift. It must stay the delegation family of the tools the engine's coordinator is really given (L-023).
describe("the delegation capability table names the tools the engine really has", () => {
  const FAMILY = /^app_(handoff|send_message|cancel_task|task_checkpoint|reconcile_report|routines|monitor_\w+)$/;
  for (const engine of ["claude", "codex", "agy"] as const) it(engine, () => {
    const given = appTools(engine).map((tool) => tool.name).filter((name) => FAMILY.test(name));
    expect([...DELEGATION_CAPS[engine].appTools].sort()).toEqual(given.sort());
  });
});


it.each(["claude", "codex", "agy"] as const)("%s uses the shared inline visual reply rule", (engine) => {
  const reply = system(engine, "manager", null).split("<reply>")[1]?.split("</reply>")[0];
  expect(reply).toContain("comparison, trend, composition or distribution");
  expect(reply).toContain("never invent data");
  expect(reply).toContain("at most three charts");
  const example = /```plotly\n([^\n]+)\n```/.exec(reply ?? "");
  expect(JSON.parse(example?.[1] ?? "null")).toMatchObject({ data: [{ type: "bar" }], layout: { title: { text: "Counts by group" } } });
  const block = /```block\n([^\n]+)\n```/.exec(reply ?? "");
  expect(JSON.parse(block?.[1] ?? "null")).toMatchObject({
    type: "timeline", unit: "day", title: "Release (ESTIMATED)",
    items: [{ label: "Build", start: 0, end: 2 }, { label: "Review", start: 2, end: 3, after: ["Build"] }],
  });
});
