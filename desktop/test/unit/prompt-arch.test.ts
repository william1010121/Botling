// Structure of the composed prompts (prompt architecture M1, design.md §2, §4). Two kinds of check:
//  - the builder's own invariants fail: ids are unique, a layout names only fragments that exist, a manifest says exactly where each fragment's text
//    sits in the composed text;
//  - how well a text follows the schema is only REPORTED (section order, which of the eight sections a text has, size against a budget, fragments no
//    context ever uses): the legacy layout keeps today's order on purpose, so these numbers are the baseline M4 (the v2 layout) is measured against.
//    They never fail a run; read them in the test output.
import { describe, expect, it, vi } from "vitest";
import { KINDS } from "../helpers/prompt-matrix";
import { ALL_FRAGMENTS, composeSystem, composeWorker, makeContext, normalize, LEGACY_AGY_SYSTEM, LEGACY_SYSTEM, LEGACY_WORKER, fragmentById, type NormalInput } from "../../src/core/prompt-arch";
import { botPrompts, CORE_SLOT_ENTRIES, desktopPrompts } from "../../src/core/prompts";
import { DEFAULT_ORCHESTRATION_RULES } from "../../src/core/orchestration/default-rules";
import type { Composed, SectionId } from "../../src/core/prompt-arch/types";
import type { Engine } from "../../src/core/heads";

vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => true }));

const SCHEMA_ORDER: SectionId[] = ["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"];
/** A soft budget per composed system text, in characters (report only). */
const BUDGET = 40_000;
const ENGINES: Engine[] = ["claude", "codex", "agy"];

function input(kind: (typeof KINDS)[number], engine: Engine): NormalInput {
  return normalize({
    profile: { name: kind.maintainer ? "Maintainer" : kind.name, role: kind.role, folder: kind.folder, memoryPath: kind.memoryPath, job: kind.job, instructions: "Prefer small diffs.", ...(kind.id ? { id: kind.id } : {}), ...(kind.parent ? { parent: kind.parent } : {}) },
    engine, parentName: kind.parent ? "botling" : null,
  });
}
function contexts() {
  const out: { name: string; ctx: ReturnType<typeof makeContext> }[] = [];
  for (const kind of KINDS) {
    for (const engine of ENGINES) {
      const base = input(kind, engine);
      out.push({ name: `${kind.name}/${engine}`, ctx: makeContext(base) });
      out.push({ name: `${kind.name}/${engine}+desktop`, ctx: makeContext(base, { profile: { role: kind.role, ...(kind.id ? { id: kind.id } : {}), ...(kind.parent ? { parent: kind.parent } : {}), folder: kind.folder }, engine, claudeWorkers: true, slots: CORE_SLOT_ENTRIES, rules: DEFAULT_ORCHESTRATION_RULES, inlineBlocks: false }) });
    }
  }
  return out;
}

describe("the builder", () => {
  it("has one fragment per id, and every layout names fragments that exist", () => {
    const ids = ALL_FRAGMENTS.map((fragment) => fragment.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const layout of [LEGACY_SYSTEM, LEGACY_AGY_SYSTEM, LEGACY_WORKER]) {
      expect(layout.filter((id) => !fragmentById(id))).toEqual([]);
      expect(new Set(layout).size).toBe(layout.length);
    }
    expect(ALL_FRAGMENTS.filter((fragment) => !SCHEMA_ORDER.includes(fragment.section))).toEqual([]);
  });

  it("says exactly where each fragment's text sits in the composed text", () => {
    const check = (composed: Composed, layout: readonly string[], context: string) => {
      let previousEnd = -1;
      let layoutAt = -1;
      for (const entry of composed.manifest) {
        const at = layout.indexOf(entry.id);
        expect(at, `${context}: ${entry.id} follows the layout`).toBeGreaterThan(layoutAt);
        layoutAt = at;
        expect(entry.start, `${context}: ${entry.id} starts after the one before`).toBeGreaterThan(previousEnd);
        previousEnd = entry.end;
        expect(composed.text.slice(entry.start, entry.end), `${context}: ${entry.id}`).toBe(fragmentById(entry.id)!.text(contextFor.get(context)!));
      }
      expect(previousEnd).toBe(composed.text.length);
    };
    const contextFor = new Map<string, ReturnType<typeof makeContext>>();
    for (const { name, ctx } of contexts()) {
      contextFor.set(`${name} system`, ctx);
      contextFor.set(`${name} worker`, ctx);
      check(composeSystem(ctx), ctx.engine === "agy" ? LEGACY_AGY_SYSTEM : LEGACY_SYSTEM, `${name} system`);
      check(composeWorker(ctx), LEGACY_WORKER, `${name} worker`);
    }
  });
});

describe("desktopPrompts composes again from what botPrompts was given", () => {
  const profile = { name: "botling", role: "manager" as const, folder: "/p/repo", memoryPath: ".bot/memory.md", job: null, instructions: null, id: "mgr-id" };
  const base = botPrompts({ profile, inlineBlocks: true });
  it("refuses prompts botPrompts did not make (a copy, a hand-made object): it never patches a text it cannot compose", () => {
    expect(() => desktopPrompts({ ...base }, profile)).toThrow(/botPrompts/);
    expect(() => desktopPrompts({ ...base, system: `${base.system}\nextra` }, profile)).toThrow(/botPrompts/);
  });
  it("takes its own result again and gives the same text (composed once, not layered twice)", () => {
    const once = desktopPrompts(base, profile);
    expect(once.system).not.toBe(base.system);
    expect(desktopPrompts(once, profile)).toEqual(once);
  });
  it("a text without the results line takes the reply.output lines at its end, in the order plugin then id, however they arrive (an Antigravity main bot)", () => {
    const main = { name: "Main bot", role: "main" as const, folder: "/home/u", memoryPath: "memory.md", job: null, instructions: null, id: "main-id" };
    const first = { plugin: "acme", id: "acme.first", slot: "reply.output" as const, roles: ["main" as const], line: "FIRST results line." };
    const second = { plugin: "acme", id: "acme.second", slot: "reply.output" as const, roles: ["main" as const], line: "SECOND results line." };
    for (const slots of [[first, second], [second, first]]) {
      const system = desktopPrompts(botPrompts({ profile: main, engine: "agy" }), main, "agy", true, slots).system;
      expect(system.endsWith("\n- FIRST results line.\n- SECOND results line.")).toBe(true);
    }
  });
});

describe("how the legacy layout follows the schema (report only)", () => {
  it("reports section order, section presence, size and unused fragments", () => {
    const used = new Set<string>();
    const rows: string[] = [];
    let outOfOrder = 0;
    for (const { name, ctx } of contexts()) {
      const composed = composeSystem(ctx);
      const sections = composed.manifest.map((entry) => entry.section);
      for (const entry of composed.manifest) used.add(entry.id);
      for (const entry of composeWorker(ctx).manifest) used.add(entry.id);
      const missing = SCHEMA_ORDER.filter((section) => !sections.includes(section));
      const backwards = sections.filter((section, index) => index > 0 && SCHEMA_ORDER.indexOf(section) < SCHEMA_ORDER.indexOf(sections[index - 1]!)).length;
      outOfOrder += backwards;
      rows.push(`${name.padEnd(34)} ${String(composed.text.length).padStart(6)} chars${composed.text.length > BUDGET ? " OVER BUDGET" : ""}  sections missing: ${missing.join(",") || "-"}  steps back in schema order: ${backwards}`);
    }
    const unused = ALL_FRAGMENTS.filter((fragment) => !used.has(fragment.id)).map((fragment) => fragment.id);
    // Report mode: print, never fail. (The matrix test is what holds the bytes.)
    console.info(`prompt-arch structure (legacy layout, budget ${BUDGET} chars):\n${rows.join("\n")}\ntotal steps back in schema order: ${outOfOrder}\nfragments no context here uses: ${unused.join(", ") || "none"}`);
    expect(rows.length).toBeGreaterThan(0);
  });
});
