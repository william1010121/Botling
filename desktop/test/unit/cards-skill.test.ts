// @vitest-environment node
// PR 1 (Layer 3): botling.cards on-demand skill + 1-line actions.tags promptSlot (Claude/Codex only, excluded on Antigravity)
// and app_component_usage list mode (omitted name / "" / "*") vs specific component lookup.
import { beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { desktop, tempDir } from "../helpers";
import { appTools } from "../../src/core/app-tools/registry";
import { BotWorkers } from "../../src/core/bot/workers";
import { ComponentLibrary } from "../../src/core/components/library";
import { DEFAULT_ORCHESTRATION_RULES } from "../../src/core/orchestration/default-rules";
import { agentContributions } from "../../src/core/plugins/agent-contributions";
import { ofKind } from "../../src/core/plugins/contributions";
import { claudePluginName, claudeSkillFolders } from "../../src/core/plugins/engine-skills";
import { checkPlugin } from "../../src/core/plugins/manifest";
import { PluginRegistry } from "../../src/core/plugins/registry";
import { MemorySecretStore } from "../../src/core/plugins/secrets";
import { composeSystem, makeContext, normalize } from "../../src/core/prompt-arch";
import { SLOT_CAPS } from "../../src/core/prompt-arch/schema";
import type { DesktopLayer, SlotEntry } from "../../src/core/prompt-arch/types";
import { withPluginSlots } from "../../src/core/prompts";
import type { Engine } from "../../src/core/heads";

const EXPECTED_SLOT_LINE = "Custom chat cards, interactive components, or Board dashboards: when the user asks for one, or a component on your list already fits a status or progress update; load the cards skill (botling.cards) before using <show>, <component>, or <suggest-component>.";

let built = "";
beforeAll(async () => {
  const { buildBuiltinPlugins } = await import(join(desktop, "build-builtin-plugins.mjs"));
  built = await buildBuiltinPlugins({ outdir: join(tempDir("cards-skill-build"), "builtin-plugins"), only: ["botling.cards"] });
}, 60_000);

function registryWithCards(): PluginRegistry {
  const dir = tempDir("cards-skill-reg");
  return new PluginRegistry(join(dir, "plugins"), join(dir, "plugins.json"), new MemorySecretStore(), built);
}

function cardsSlotEntries(registry: PluginRegistry): (SlotEntry & { plugin: string })[] {
  return ofKind(registry.contributions(), "promptSlot").map((entry) => ({
    id: entry.id,
    plugin: entry.plugin,
    slot: entry.slot,
    line: entry.line,
    roles: entry.roles,
    ...(entry.engines ? { engines: entry.engines } : {}),
    ...(entry.requires ? { requires: entry.requires } : {}),
  }));
}

function composeFor(role: "main" | "manager" | "bot", engine: Engine, slots: readonly SlotEntry[]): string {
  const profile = role === "main"
    ? { id: "main", name: "main", role: "main" as const, folder: "/tmp/main", memoryPath: "memory.md", job: null }
    : role === "manager"
      ? { id: "proj-1", name: "Proj", role: "manager" as const, folder: "/tmp/proj", memoryPath: ".bot/memory.md", job: null }
      : { id: "bot-1", name: "Worker", role: "bot" as const, folder: "/tmp/proj", memoryPath: ".bot/bots/bot-1/memory.md", job: "Help out" };
  const input = normalize({ profile, engine, rules: DEFAULT_ORCHESTRATION_RULES });
  const layer: DesktopLayer = {
    profile,
    engine,
    claudeWorkers: true,
    slots,
    rules: DEFAULT_ORCHESTRATION_RULES,
  };
  return composeSystem(makeContext(input, layer)).text;
}

describe("botling.cards skill and promptSlots", () => {
  it("ships skills/cards/SKILL.md and reference.md and passes checkPlugin", () => {
    const folder = join(built, "botling.cards");
    expect(checkPlugin(folder, "builtIn")).toEqual([]);
    const skillMd = readFileSync(join(folder, "skills", "cards", "SKILL.md"), "utf8");
    const refMd = readFileSync(join(folder, "skills", "cards", "reference.md"), "utf8");
    expect(skillMd + refMd).not.toMatch(/inline-chart|inline-report-block/);
    expect(skillMd).toMatch(/^---\nname: cards\ndescription: ".+"\n---\n/);
    for (const token of ["app_component_usage", "<show", "<component", "<suggest-component>"]) {
      expect(skillMd).toContain(token);
      expect(refMd).toContain(token);
    }
    for (const token of ["Command:", "Refresh:", "Sizes:", "Icon:", "網頁預覽卡片"]) {
      expect(refMd).toContain(token);
    }
  });

  it("registers the cards skill for Claude/Codex engines and removes it when disabled", () => {
    const registry = registryWithCards();
    const contributions = agentContributions(registry);
    expect(contributions.skills.filter((s) => s.plugin === "botling.cards")).toEqual([
      { plugin: "botling.cards", name: "cards", dir: join(built, "botling.cards", "skills", "cards") },
    ]);
    const roots = registry.skillRoots().filter((r) => r.plugin === "botling.cards");
    expect(roots).toEqual([{ plugin: "botling.cards", root: join(built, "botling.cards", "skills"), claude: false }]);
    expect(claudePluginName("botling.cards")).toBe("botling-cards");

    const claudeDirs = claudeSkillFolders(roots, tempDir("cards-claude-skills"));
    expect(claudeDirs).toHaveLength(1);
    expect(existsSync(join(claudeDirs[0]!, "skills", "cards", "SKILL.md"))).toBe(true);

    registry.setEnabled("botling.cards", false);
    expect(agentContributions(registry).skills.filter((s) => s.plugin === "botling.cards")).toEqual([]);
    expect(cardsSlotEntries(registry).filter((s) => s.plugin === "botling.cards")).toEqual([]);
  });

  it("loads the 1-line actions.tags promptSlot for Claude & Codex (all roles) and excludes Antigravity via requires: ['components']", () => {
    const registry = registryWithCards();
    const slotEntries = ofKind(registry.contributions(), "promptSlot").filter((e) => e.plugin === "botling.cards");
    expect(slotEntries).toEqual([
      {
        kind: "promptSlot",
        plugin: "botling.cards",
        id: "botling.cards.skill",
        slot: "actions.tags",
        line: EXPECTED_SLOT_LINE,
        roles: ["main", "manager", "bot"],
        requires: ["components"],
        skill: "botling.cards:cards",
      },
    ]);
    expect(EXPECTED_SLOT_LINE.length).toBeLessThanOrEqual(SLOT_CAPS["actions.tags"].entry);
    expect(EXPECTED_SLOT_LINE).not.toMatch(/[\r\n]/);

    const slots = withPluginSlots(cardsSlotEntries(registry));
    for (const role of ["main", "manager", "bot"] as const) {
      for (const engine of ["claude", "codex"] as const) {
        const text = composeFor(role, engine, slots);
        const actions = text.slice(text.indexOf("<actions>"), text.indexOf("</actions>"));
        expect(actions, `${engine} ${role}`).toContain(EXPECTED_SLOT_LINE);
      }
      const agyText = composeFor(role, "agy", slots);
      expect(agyText, `agy ${role}`).not.toContain(EXPECTED_SLOT_LINE);
      expect(agyText, `agy ${role}`).not.toContain("botling.cards");
    }

    // Disabling botling.cards drops the slot line from Claude/Codex prompts too.
    registry.setEnabled("botling.cards", false);
    const disabledSlots = withPluginSlots(cardsSlotEntries(registry));
    expect(composeFor("manager", "claude", disabledSlots)).not.toContain(EXPECTED_SLOT_LINE);
  });
});

describe("app_component_usage schema and list mode", () => {
  function makeLibrary(entries: Record<string, string>): ComponentLibrary {
    const root = join(tempDir("cards-usage-lib"), "components");
    mkdirSync(root, { recursive: true });
    for (const [name, about] of Object.entries(entries)) {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, "template.html"), `<p>${name}</p>`);
      writeFileSync(join(root, name, "about.md"), about);
    }
    return new ComponentLibrary(() => [root]);
  }

  function makeWorkers(lib: ComponentLibrary | null, own: string[]): BotWorkers {
    return new BotWorkers({
      cards: {
        context: lib ? { library: lib } : null,
        ownComponents: () => own,
      },
    } as never, {} as never);
  }

  it("makes name optional in Claude's app_component_usage schema while keeping Codex/agy schemas unchanged", () => {
    const claudeTool = appTools("claude").find((t) => t.name === "app_component_usage")!;
    expect(claudeTool.inputSchema.required).toBeUndefined();
    expect(claudeTool.description).not.toContain("<show");
    expect(claudeTool.description).toMatch(/omit name or pass "\*"/);

    for (const provider of ["codex", "agy"] as const) {
      const tool = appTools(provider).find((t) => t.name === "app_component_usage")!;
      expect(tool.inputSchema.required).toEqual(["name"]);
    }
  });

  it("lists own (built-ins ordered first) and shared components in 1-line summaries when name is omitted, empty, or '*'", () => {
    const lib = makeLibrary({
      "chart-fixture": "Chart card.\nBuilt-in: yes\nBuilt-in order: 1",
      "report-fixture": "Report block.\nBuilt-in: yes\nBuilt-in order: 2",
      "inline-chart": "Imported old chart.\nBuilt-in: yes",
      "inline-report-block": "Imported old report.\nBuilt-in: yes",
      "table": "Data table.\nData: rows",
      "clock": "Live clock.\nCommand: date +%H:%M",
      "shared-json": "Shared JSON card.\nData: value",
      "shared-cmd": "Shared command card.\nCommand: echo ok",
      "choices": "Core choices protocol.",
      "cpu-pin": "CPU meter.\nCommand: uptime\nPin only: yes",
    });
    const workers = makeWorkers(lib, ["chart-fixture", "report-fixture", "inline-chart", "inline-report-block", "table", "clock"]);
    const expected = {
      own: [
        "- chart-fixture (JSON): Chart card.",
        "- report-fixture (JSON): Report block.",
        "- clock (command): Live clock.",
        "- table (JSON): Data table.",
      ],
      shared: [
        "- shared-cmd (command): Shared command card.",
        "- shared-json (JSON): Shared JSON card.",
      ],
      note: 'Shared components are not on your list yet: ask Maintainer with <component name="...">add it to my list</component> before you show one, or call app_component_usage with its name to inspect its usage.',
    };

    for (const name of ["inline-chart", "inline-report-block"]) {
      expect(() => workers.componentUsage({ name }, "coordinator")).toThrow(/No component named/);
    }
    for (const args of [{}, { name: undefined }, { name: null }, { name: "" }, { name: "   " }, { name: "*" }, { name: " * " }]) {
      const result = workers.componentUsage(args, "coordinator");
      expect(result).toEqual(expected);
      const allLines = [...(result.own as string[]), ...(result.shared as string[])].join("\n");
      expect(allLines).not.toContain("choices");
      expect(allLines).not.toContain("cpu-pin");
    }
  });

  it("handles empty library and own-only library cleanly, and resists prototype-key component names (CS-01)", () => {
    const empty = makeWorkers(makeLibrary({}), []);
    expect(empty.componentUsage({}, "coordinator")).toEqual({
      own: [],
      shared: [],
      note: "No components in the library yet.",
    });

    const ownOnly = makeWorkers(makeLibrary({ constructor: "Ctor card.", toString: "ToString card." }), ["constructor"]);
    expect(ownOnly.componentUsage({ name: "*" }, "coordinator")).toEqual({
      own: ["- constructor (JSON): Ctor card."],
      shared: ["- toString (JSON): ToString card."],
      note: 'Shared components are not on your list yet: ask Maintainer with <component name="...">add it to my list</component> before you show one, or call app_component_usage with its name to inspect its usage.',
    });

    const allOwned = makeWorkers(makeLibrary({ table: "Table card." }), ["table"]);
    expect(allOwned.componentUsage({}, "coordinator")).toEqual({
      own: ["- table (JSON): Table card."],
      shared: [],
    });
  });

  it("keeps exact specific component lookup behavior and enforces coordinator, library, and type guards", () => {
    const lib = makeLibrary({
      table: "Data table.\nData: rows",
      clock: "Live clock.\nCommand: date +%H:%M",
      "cpu-pin": "CPU.\nCommand: uptime\nPin only: yes",
    });
    const workers = makeWorkers(lib, ["table"]);

    expect(workers.componentUsage({ name: "table" }, "coordinator")).toEqual({
      name: "table",
      yours: true,
      command: null,
      usage: "- table: Data table.\n  Data: rows",
    });
    expect(workers.componentUsage({ name: "CLOCK" }, "coordinator")).toEqual({
      name: "clock",
      yours: false,
      command: "date +%H:%M",
      usage: "- clock: Live clock.\n  Command: date +%H:%M",
      note: 'Not on your list yet: ask Maintainer with <component name="clock">add it to my list</component> before you show it.',
    });
    expect(() => workers.componentUsage({ name: "missing" }, "coordinator")).toThrow(/No component named "missing"/);
    expect(() => workers.componentUsage({ name: "cpu-pin" }, "coordinator")).toThrow(/No component named "cpu-pin"/);

    // Guards: non-coordinator caller, missing library, non-string name.
    for (const args of [{}, { name: "*" }, { name: "table" }]) {
      expect(() => workers.componentUsage(args, "worker")).toThrow(/Only the bot itself reads component usage/);
    }
    const noLib = makeWorkers(null, []);
    for (const args of [{}, { name: "*" }, { name: "table" }]) {
      expect(() => noLib.componentUsage(args, "coordinator")).toThrow(/component library is not available/);
    }
    for (const bad of [{ name: 123 }, { name: {} }, { name: true }, { name: ["table"] }]) {
      expect(() => workers.componentUsage(bad, "coordinator")).toThrow(/Component name must be a string/);
    }
  });
});
