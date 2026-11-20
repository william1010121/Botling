// Routines in the prompt. Every engine's coordinator has app_routines (2026-11-11), so every bot is told the same rule:
// use app_routines; the legacy routines.cron still runs and may still be edited, but the tool comes first. A script or
// monitor a bot starts can still wake it with a one-shot "@once Alert" line in routines.cron (swordgale, 2026-11-09).
import { describe, expect, it } from "vitest";
import { botPrompts, desktopPrompts, routinesRule } from "../../src/core/prompts";

const profile = (role: "main" | "manager" | "bot") => ({ id: `${role}-id`, name: "P", role, folder: "/p/repo", memoryPath: role === "main" ? "memory.md" : ".bot/memory.md", job: null, instructions: null });
const system = (engine: "claude" | "codex" | "agy", role: "main" | "manager" | "bot" = "manager") =>
  desktopPrompts(botPrompts({ profile: profile(role), engine, language: "en" }), profile(role), engine).system;

describe("the routines rule (B11: syntax in app_routines tool description, concise rule in <state>)", () => {
  it("tells every engine the same concise app_routines rule in <state> and keeps routinesRule intact", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      const text = system(engine);
      expect(text, engine).toContain("goes through app_routines; its description has the details. Confirm a routine only after the tool succeeded.");
      expect(text, engine).not.toMatch(/On Codex, use app_routines|Codex uses app_routines instead|For one-time scheduling on Claude/);
    }
    const rule = routinesRule("/p/repo/.bot/routines.cron");
    expect(rule).toMatch(/^- Routines: [^\n]*app_routines/);
    expect(rule).toContain("kind=watch");
    expect(rule).toContain("prefer app_routines");
  });
  it("lists each bot's routines.cron file as its own in <bot>", () => {
    expect(system("claude")).toContain(".bot/routines.cron");
    expect(system("codex")).toContain(".bot/routines.cron");
    expect(system("agy")).toContain(".bot/routines.cron");
    expect(system("claude", "main")).toContain("routines.cron");
  });
});
