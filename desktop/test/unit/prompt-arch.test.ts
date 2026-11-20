// Full-matrix structural & invariant tests for the v2 prompt architecture (M8, design.md §4.3):
//   - Builder invariants: unique fragment ids, valid layout lists, exact manifest byte ranges.
//   - Exact section order (<role> → <invariants> → <reply> → <work> → <state> → <actions> → <engine> → <bot>) & zero text outside tags.
//   - Section & total character budgets across all kinds × engines × flags.
//   - Zero duplicate or near-duplicate sentences (word 5-gram Jaccard >= 0.8) across sections.
//   - Zero dead fragments (every registered fragment in ALL_FRAGMENTS renders in >= 1 valid context).
//   - L-023 capability probes (<card, <show, app_handoff, Artifact tool, where.mjs) across Claude/Codex/Agy/Maintainer/workers.
//   - T0 static-prefix byte-identical before <bot> across distinct bots/paths.
//   - Component catalog never enters system text; plugin slot rejection rejects unknown/disallowed slots.
//   - Ratcheting absolutes cap outside <invariants> (protects held-out-validated <reply> prose while preventing drift).
import { describe, expect, it, vi } from "vitest";
import {
  ALL_FRAGMENTS,
  V2_AGY_WORKER_SECTIONS,
  V2_CODEX_WORKER_SECTIONS,
  V2_SECTIONS,
  composeAgyWorker,
  composeCardWorker,
  composeClaudeWorker,
  composeCodexWorker,
  composeComponentEditorV2,
  composeSummarizer,
  composeSystem,
  composeWorker,
  fragmentById,
  makeContext,
  normalize,
  type NormalInput,
} from "../../src/core/prompt-arch";
import { MAINTAINER_PROMPT_ID } from "../../src/core/prompt-arch/words";
import {
  V2_AGY_HEAD_BUDGET,
  V2_AGY_WORKER_BUDGET,
  V2_CARD_WORKER_BUDGET,
  V2_CLAUDE_WORKER_BUDGET,
  V2_CODEX_HEAD_BUDGET,
  V2_CODEX_WORKER_BUDGET,
  V2_EDITOR_BUDGET,
  V2_HEAD_BUDGET,
  V2_MAIN_BUDGET,
  V2_MAIN_SECTION_BUDGETS,
  V2_MAINTAINER_BUDGET,
  V2_MAINTAINER_SECTION_BUDGETS,
  V2_SECTION_BUDGETS,
  V2_SUMMARIZER_BUDGET,
} from "../../src/core/prompt-arch/schema";
import type { ContextKind, DesktopLayer, PromptContext, SectionId } from "../../src/core/prompt-arch/types";
import { botPrompts, CORE_SLOT_ENTRIES, desktopPrompts } from "../../src/core/prompts";
import { DEFAULT_ORCHESTRATION_RULES, type OrchestrationRules } from "../../src/core/orchestration/default-rules";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkPlugin } from "../../src/core/plugins/manifest";
import { tempDir } from "../helpers";
import type { Engine } from "../../src/core/heads";

let mockAgyWorkers = true;
vi.mock("../../src/core/agent/agy-capabilities", () => ({
  agyWorkerRuntimeEnabled: () => mockAgyWorkers,
}));

const SCHEMA_ORDER: readonly SectionId[] = ["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"];
const ENGINES: readonly Engine[] = ["claude", "codex", "agy"];
const HEAD_KINDS: readonly ContextKind[] = ["projectHead", "ownBot", "subBot", "mainBot", "maintainer"];

function makeProfile(kind: ContextKind, suffix = "1") {
  if (kind === "mainBot") return { id: "main", name: "main", role: "main" as const, folder: `/tmp/m-${suffix}`, memoryPath: "memory.md", job: null };
  if (kind === "maintainer") return { id: MAINTAINER_PROMPT_ID, name: "Maintainer", role: "manager" as const, folder: `/tmp/plugins-${suffix}`, memoryPath: ".bot/memory.md", job: null };
  if (kind === "subBot") return { id: `sub-${suffix}`, name: `Sub${suffix}`, role: "bot" as const, parent: `p-${suffix}`, folder: `/tmp/p-${suffix}`, memoryPath: `.bot/sub-bots/sub-${suffix}/memory.md`, job: `Watch sub ${suffix}` };
  if (kind === "ownBot") return { id: `bot-${suffix}`, name: `Own${suffix}`, role: "bot" as const, folder: `/tmp/p-${suffix}`, memoryPath: `.bot/bots/bot-${suffix}/memory.md`, job: `Watch own ${suffix}` };
  return { id: `p-${suffix}`, name: `Proj${suffix}`, role: "manager" as const, folder: `/tmp/p-${suffix}`, memoryPath: ".bot/memory.md", job: null };
}

function makeMatrixCtx(opts: {
  kind: ContextKind;
  engine: Engine;
  inlineBlocks: boolean;
  claudeWorkers: boolean;
  delegation: "always" | "onRequest";
  withHeads: boolean;
  suffix?: string;
  instructions?: string | null;
  instructionsFile?: string | null;
  plugin?: string;
  customRules?: boolean;
  specialSkills?: readonly string[];
  slots?: DesktopLayer["slots"];
}): PromptContext {
  const prof = makeProfile(opts.kind, opts.suffix ?? "1");
  const rules = opts.customRules
    ? { ...DEFAULT_ORCHESTRATION_RULES, claudeLine: () => [{ id: "x", kind: "P" as const, text: "Custom orchestration line." }] }
    : DEFAULT_ORCHESTRATION_RULES;
  const input: NormalInput = normalize({
    profile: { ...prof, instructions: opts.instructions ?? null },
    language: "en",
    results: "artifactUnlessSensitive",
    engine: opts.engine,
    inlineBlocks: opts.inlineBlocks,
    heads: opts.withHeads ? { engines: ["claude", "codex"], handoffs: true, limits: { discussion: 2, review: 2, handoffs: 4 } } : null,
    workingFolder: opts.kind === "projectHead" && opts.withHeads ? `/tmp/wt-${opts.suffix ?? "1"}` : null,
    parentName: opts.kind === "subBot" ? `Proj${opts.suffix ?? "1"}` : null,
    rules,
  });
  const desktop: DesktopLayer = {
    profile: {
      ...prof,
      delegation: opts.delegation,
      ...(opts.instructionsFile ? { instructionsFile: opts.instructionsFile } : {}),
      ...(opts.plugin ? { plugin: opts.plugin } : {}),
      ...(opts.specialSkills ? { specialSkills: opts.specialSkills } : {}),
    },
    engine: opts.engine,
    claudeWorkers: opts.claudeWorkers,
    slots: opts.slots ?? [{ id: "botling.report.page", slot: "reply.output", line: "Report page via {{command}} (docs {{docs}}).", roles: ["main", "manager", "bot"], tool: { command: "rpt", docs: "/d/r.md" } }],
    rules,
    inlineBlocks: opts.inlineBlocks,
    maintainer: opts.kind === "maintainer" ? { checkCommand: "chk", shotCommand: "shot", siteToolsFolder: "/tmp/site-tools" } : null,
  };
  return makeContext(input, desktop);
}

const SECTION_RE = /<(role|invariants|reply|work|state|actions|engine|bot)>\n([\s\S]*?)\n<\/\1>/g;

function parseSections(text: string): { sections: { id: SectionId; body: string }[]; stray: string } {
  const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  const body = fm ? text.slice(fm[0].length) : text;
  const sections: { id: SectionId; body: string }[] = [];
  let match: RegExpExecArray | null;
  SECTION_RE.lastIndex = 0;
  while ((match = SECTION_RE.exec(body)) !== null) {
    sections.push({ id: match[1] as SectionId, body: match[2]! });
  }
  const stray = body.replace(SECTION_RE, "").trim();
  return { sections, stray };
}

function sentencesOf(text: string): string[] {
  return text
    .replace(/<example>[\s\S]*?<\/example>/g, "")
    .split(/(?:\.\s+|;\s+|\n+)/)
    .map((s) => s.replace(/[`"'\u2018\u2019\u201c\u201d]/g, "").replace(/\s+/g, " ").trim().toLowerCase())
    .filter((s) => s.length >= 20);
}

function fiveGrams(sentence: string): Set<string> {
  const words = sentence.split(/[^a-z0-9_<>-]+/).filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i <= words.length - 5; i++) out.add(words.slice(i, i + 5).join(" "));
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

const ABSOLUTE_RE = /\b(never|must|always|only)\b/gi;
function absolutesOutsideInvariants(text: string): number {
  const body = text.replace(/<invariants>[\s\S]*?<\/invariants>/g, "").replace(/<example>[\s\S]*?<\/example>/g, "");
  return (body.match(ABSOLUTE_RE) ?? []).length;
}

describe("the v2 builder invariants", () => {
  it("has unique fragment ids, every layout names existing fragments, and every fragment sits in its declared section", () => {
    const ids = ALL_FRAGMENTS.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const layout of [V2_SECTIONS, V2_CODEX_WORKER_SECTIONS, V2_AGY_WORKER_SECTIONS]) {
      const seen = new Set<string>();
      for (const { section, fragments } of layout) {
        expect(SCHEMA_ORDER).toContain(section);
        for (const id of fragments) {
          const frag = fragmentById(id);
          expect(frag, `missing fragment ${id}`).toBeDefined();
          expect(frag!.section, `${id} declared section matches layout section`).toBe(section);
          expect(seen.has(id), `duplicate layout entry ${id}`).toBe(false);
          seen.add(id);
        }
      }
    }
    expect(ALL_FRAGMENTS.filter((f) => !SCHEMA_ORDER.includes(f.section))).toEqual([]);
    expect(typeof MAINTAINER_PROMPT_ID).toBe("string");
    expect(MAINTAINER_PROMPT_ID.length).toBeGreaterThan(0);
    expect(makeProfile("maintainer").id).toBe(MAINTAINER_PROMPT_ID);
  });

  it("manifest slices match rendered fragment text verbatim across heads and workers", () => {
    for (const kind of HEAD_KINDS) {
      for (const engine of ENGINES) {
        const ctx = makeMatrixCtx({ kind, engine, inlineBlocks: engine !== "agy", claudeWorkers: true, delegation: "always", withHeads: false });
        const composed = composeSystem(ctx);
        let prevEnd = -1;
        for (const entry of composed.manifest) {
          expect(entry.start).toBeGreaterThan(prevEnd);
          prevEnd = entry.end;
          expect(composed.text.slice(entry.start, entry.end)).toBe(fragmentById(entry.id)!.text(ctx));
        }
        const worker = composeWorker(ctx);
        let wPrev = -1;
        for (const entry of worker.manifest) {
          expect(entry.start).toBeGreaterThan(wPrev);
          wPrev = entry.end;
          expect(worker.text.slice(entry.start, entry.end)).toBe(fragmentById(entry.id)!.text(ctx));
        }
      }
    }
  });
});

describe("desktopPrompts composition contract", () => {
  const profile = { name: "botling", role: "manager" as const, folder: "/p/repo", memoryPath: ".bot/memory.md", job: null, instructions: null, id: "mgr-id" };
  const base = botPrompts({ profile, inlineBlocks: true });

  it("refuses prompts botPrompts did not make (never patches a hand-made object)", () => {
    expect(() => desktopPrompts({ ...base }, profile)).toThrow(/botPrompts/);
    expect(() => desktopPrompts({ ...base, system: `${base.system}\nextra` }, profile)).toThrow(/botPrompts/);
  });

  it("is idempotent when given its own result again", () => {
    const once = desktopPrompts(base, profile, "claude", true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES, true);
    expect(desktopPrompts(once, profile, "claude", true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES, true)).toEqual(once);
  });

  it("orders reply.output plugin slot lines deterministically by plugin then id inside <reply>", () => {
    const main = { name: "Main bot", role: "main" as const, folder: "/home/u", memoryPath: "memory.md", job: null, instructions: null, id: "main-id" };
    const first = { plugin: "acme", id: "acme.first", slot: "reply.output" as const, roles: ["main" as const], line: "FIRST results line." };
    const second = { plugin: "acme", id: "acme.second", slot: "reply.output" as const, roles: ["main" as const], line: "SECOND results line." };
    const a = desktopPrompts(botPrompts({ profile: main, engine: "agy" }), main, "agy", true, [first, second]).system;
    const b = desktopPrompts(botPrompts({ profile: main, engine: "agy" }), main, "agy", true, [second, first]).system;
    expect(a).toBe(b);
    const replyBody = parseSections(a).sections.find((s) => s.id === "reply")!.body;
    expect(replyBody.indexOf("FIRST results line.")).toBeGreaterThan(-1);
    expect(replyBody.indexOf("SECOND results line.")).toBeGreaterThan(replyBody.indexOf("FIRST results line."));
  });

  it("sets customRules when only onRequestLine is overridden on an onRequest Claude bot (and ignores it when delegation is always)", () => {
    const onRequestOnlyRules: OrchestrationRules = {
      ...DEFAULT_ORCHESTRATION_RULES,
      onRequestLine: () => [{ id: "custom.or", kind: "P" as const, text: "Custom on-request delegation rule." }],
    };
    const prof = makeProfile("projectHead", "or");
    const make = (delegation: "always" | "onRequest", rules: OrchestrationRules = onRequestOnlyRules) => {
      const input = normalize({ profile: { ...prof, instructions: null }, language: "en", engine: "claude", inlineBlocks: true, rules });
      const desktop: DesktopLayer = { profile: { ...prof, delegation }, engine: "claude", claudeWorkers: true, slots: [], rules, inlineBlocks: true, maintainer: null };
      return makeContext(input, desktop);
    };

    const customOnReq = make("onRequest");
    expect(customOnReq.flags.onRequest).toBe(true);
    expect(customOnReq.flags.customRules).toBe(true);
    expect(composeSystem(customOnReq).text).toContain("Custom on-request delegation rule.");

    const alwaysCtx = make("always");
    expect(alwaysCtx.flags.onRequest).toBe(false);
    expect(alwaysCtx.flags.customRules).toBe(false);
    expect(composeSystem(alwaysCtx).text).not.toContain("Custom on-request delegation rule.");

    const defaultOnReq = make("onRequest", DEFAULT_ORCHESTRATION_RULES);
    expect(defaultOnReq.flags.onRequest).toBe(true);
    expect(defaultOnReq.flags.customRules).toBe(false);
  });
});

describe("§4.3 full-matrix structural, budget, dedup, dead-fragment, L-023 and T0 invariants", () => {
  it("enforces exact section order, zero stray text, budgets, zero cross-section duplicates (5-gram Jaccard >= 0.8), and L-023 probes across the full matrix", () => {
    for (const agyW of [false, true]) {
      mockAgyWorkers = agyW;
      for (const kind of HEAD_KINDS) {
        for (const engine of ENGINES) {
          if (engine !== "agy" && agyW) continue;
          for (const inlineBlocks of engine === "agy" ? [false] : [false, true]) {
            for (const claudeWorkers of engine === "claude" ? [true, false] : [true]) {
              for (const delegation of engine === "claude" && kind !== "mainBot" ? (["always", "onRequest"] as const) : (["always"] as const)) {
                for (const withHeads of [false, true]) {
                  const ctx = makeMatrixCtx({ kind, engine, inlineBlocks, claudeWorkers, delegation, withHeads });
                  const res = composeSystem(ctx);
                  const label = `${kind}/${engine}/blk=${inlineBlocks}/cw=${claudeWorkers}/del=${delegation}/heads=${withHeads}/agyW=${agyW}`;

                  // 1. Exact section order & zero stray text outside <section> tags
                  const { sections, stray } = parseSections(res.text);
                  expect(stray, `${label}: stray text outside section tags`).toBe("");
                  expect(sections.map((s) => s.id), `${label}: section order`).toEqual([...SCHEMA_ORDER]);

                  // 2. Single-head section & total character budgets (design.md §1)
                  if (!withHeads) {
                    const secBudget = kind === "mainBot" ? V2_MAIN_SECTION_BUDGETS : kind === "maintainer" ? V2_MAINTAINER_SECTION_BUDGETS : V2_SECTION_BUDGETS;
                    const totalBudget = kind === "mainBot"
                      ? V2_MAIN_BUDGET
                      : kind === "maintainer"
                        ? V2_MAINTAINER_BUDGET
                        : engine === "codex"
                          ? V2_CODEX_HEAD_BUDGET
                          : engine === "agy"
                            ? V2_AGY_HEAD_BUDGET
                            : V2_HEAD_BUDGET;
                    expect(res.text.length, `${label}: total chars`).toBeLessThanOrEqual(totalBudget);
                    for (const sec of sections) {
                      expect(sec.body.length, `${label} <${sec.id}>`).toBeLessThanOrEqual(secBudget[sec.id]);
                    }
                  }

                  // 3. Zero duplicate or near-duplicate sentences (5-gram Jaccard >= 0.8) across sections
                  const tagged = sections.flatMap((sec) => sentencesOf(sec.body).map((s) => ({ sec: sec.id, s, g: fiveGrams(s) })));
                  for (let i = 0; i < tagged.length; i++) {
                    for (let j = i + 1; j < tagged.length; j++) {
                      if (tagged[i]!.sec === tagged[j]!.sec) continue;
                      const score = tagged[i]!.s === tagged[j]!.s ? 1 : jaccard(tagged[i]!.g, tagged[j]!.g);
                      expect(score, `${label}: [${tagged[i]!.sec} vs ${tagged[j]!.sec}] "${tagged[i]!.s}" <-> "${tagged[j]!.s}"`).toBeLessThan(0.8);
                    }
                  }

                  // 4. L-023 capability probes
                  const hasCards = ctx.flags.cards;
                  const hasComponents = engine !== "agy";
                  const hasAppWorkers = (engine === "claude" && claudeWorkers) || engine === "codex" || (engine === "agy" && agyW);
                  if (!hasCards) expect(res.text, `${label}: no <card`).not.toContain("<card");
                  if (!hasComponents) expect(res.text, `${label}: no <show on agy`).not.toContain("<show");
                  if (hasCards) expect(res.text, `${label}: B5 no <show on card head`).not.toContain("<show");
                  if (!hasAppWorkers) expect(res.text, `${label}: no app_handoff without appWorkers`).not.toContain("app_handoff");
                  if (engine !== "claude") {
                    expect(res.text, `${label}: no positive Artifact publishing on non-Claude`).not.toContain("published with the Artifact tool");
                  }
                }
              }
            }
          }
        }
      }
    }
    mockAgyWorkers = true;
  });

  it("has zero dead fragments across ALL_FRAGMENTS", () => {
    const used = new Set<string>();
    const collect = (manifest: readonly { id: string }[]) => { for (const entry of manifest) used.add(entry.id); };

    for (const agyW of [false, true]) {
      mockAgyWorkers = agyW;
      for (const kind of HEAD_KINDS) {
        for (const engine of ENGINES) {
          if (engine !== "agy" && agyW) continue;
          for (const inlineBlocks of engine === "agy" ? [false] : [false, true]) {
            for (const claudeWorkers of engine === "claude" ? [true, false] : [true]) {
              for (const delegation of engine === "claude" && kind !== "mainBot" ? (["always", "onRequest"] as const) : (["always"] as const)) {
                for (const withHeads of [false, true]) {
                  const ctx = makeMatrixCtx({
                    kind, engine, inlineBlocks, claudeWorkers, delegation, withHeads,
                    instructions: kind === "projectHead" ? "Follow project rules." : null,
                    instructionsFile: kind === "projectHead" && withHeads ? "/tmp/p-1/instr.md" : null,
                    plugin: kind === "subBot" ? "acme.coach" : undefined,
                    slots: [
                      { id: "botling.report.page", slot: "reply.output", line: "Report line.", roles: ["main", "manager", "bot"], tool: { command: "rpt", docs: "/d/r.md" } },
                      { id: "s.actions", slot: "actions.tags", line: "Actions slot.", roles: ["manager"] },
                      { id: "s.state", slot: "state.extra", line: "State slot.", roles: ["manager"] },
                    ],
                  });
                  collect(composeSystem(ctx).manifest);
                }
              }
            }
          }
        }
      }
    }
    // M8b: a Claude bot given special skills by name has the last line of <bot> (special-skills.ts)
    collect(composeSystem(makeMatrixCtx({ kind: "projectHead", engine: "claude", inlineBlocks: true, claudeWorkers: true, delegation: "always", withHeads: false, specialSkills: ["colab-ops"] })).manifest);
    mockAgyWorkers = true;
    // Custom orchestration rules
    collect(composeSystem(makeMatrixCtx({ kind: "projectHead", engine: "claude", inlineBlocks: true, claudeWorkers: true, delegation: "always", withHeads: false, customRules: true })).manifest);
    // Worker & specialized roles
    collect(composeClaudeWorker({ coordinatorName: "Proj1", workingFolder: "/tmp/p-1", shotCommand: "shot", agentDefinition: "Specialist." }).manifest);
    collect(composeCardWorker({ scriptsDir: "/tmp/p-1/.bot/card-scripts" }).manifest);
    collect(composeComponentEditorV2({ model: "sonnet" }).manifest);
    collect(composeSummarizer({ language: "en" }).manifest);
    const codexCtx = makeMatrixCtx({
      kind: "ownBot", engine: "codex", inlineBlocks: false, claudeWorkers: true, delegation: "always", withHeads: false,
      instructions: "Own instructions.",
      slots: [{ id: "botling.report.page", slot: "reply.output", line: "Report line.", roles: ["bot"], tool: { command: "rpt", docs: "/d/r.md" } }],
    });
    collect(composeCodexWorker(codexCtx, { specLocked: true }).manifest);
    const agyCtx = makeMatrixCtx({
      kind: "ownBot", engine: "agy", inlineBlocks: false, claudeWorkers: true, delegation: "always", withHeads: false,
      instructions: "Own instructions.",
      slots: [{ id: "botling.report.page", slot: "reply.output", line: "Report line.", roles: ["bot"], tool: { command: "rpt", docs: "/d/r.md" } }],
    });
    collect(composeAgyWorker(agyCtx).manifest);

    const dead = ALL_FRAGMENTS.filter((f) => !used.has(f.id)).map((f) => f.id);
    expect(dead).toEqual([]);
  });

  it("T0 static-prefix is byte-identical before <bot> across distinct bots and folders", () => {
    const prefixBeforeBot = (text: string) => {
      const idx = text.indexOf("\n\n<bot>\n");
      expect(idx).toBeGreaterThan(0);
      return text.slice(0, idx);
    };
    for (const kind of HEAD_KINDS) {
      for (const engine of ENGINES) {
        const a = composeSystem(makeMatrixCtx({ kind, engine, inlineBlocks: engine !== "agy", claudeWorkers: true, delegation: "always", withHeads: false, suffix: "alpha", instructions: "Alpha rule." })).text;
        const b = composeSystem(makeMatrixCtx({ kind, engine, inlineBlocks: engine !== "agy", claudeWorkers: true, delegation: "always", withHeads: false, suffix: "beta", instructions: "Beta rule." })).text;
        expect(prefixBeforeBot(a), `T0 prefix ${kind}/${engine}`).toBe(prefixBeforeBot(b));
      }
    }
  });

  it("worker & specialized role budgets and section structure hold", () => {
    const cw = composeClaudeWorker({ coordinatorName: "Proj", workingFolder: "/tmp/p" });
    expect(cw.text.length).toBeLessThanOrEqual(V2_CLAUDE_WORKER_BUDGET);
    expect(parseSections(cw.text).stray).toBe("");

    const card = composeCardWorker({ scriptsDir: "/tmp/p/.bot/card-scripts" });
    expect(card.text.length).toBeLessThanOrEqual(V2_CARD_WORKER_BUDGET);
    expect(parseSections(card.text).stray).toBe("");
    expect(card.text).not.toContain("Files touched");

    const editor = composeComponentEditorV2({ model: "sonnet" });
    expect(editor.text.length).toBeLessThanOrEqual(V2_EDITOR_BUDGET);
    expect(parseSections(editor.text).stray).toBe("");

    const sum = composeSummarizer({ language: "en" });
    expect(sum.text.length).toBeLessThanOrEqual(V2_SUMMARIZER_BUDGET);
    expect(parseSections(sum.text).stray).toBe("");

    const cxW = composeCodexWorker(makeMatrixCtx({ kind: "projectHead", engine: "codex", inlineBlocks: false, claudeWorkers: true, delegation: "always", withHeads: false }), { specLocked: true });
    expect(cxW.text.length).toBeLessThanOrEqual(V2_CODEX_WORKER_BUDGET);
    expect(parseSections(cxW.text).stray).toBe("");

    const agyW = composeAgyWorker(makeMatrixCtx({ kind: "projectHead", engine: "agy", inlineBlocks: false, claudeWorkers: true, delegation: "always", withHeads: false }));
    expect(agyW.text.length).toBeLessThanOrEqual(V2_AGY_WORKER_BUDGET);
    expect(parseSections(agyW.text).stray).toBe("");
  });

  it("never puts component catalogs in system text and rejects unknown/disallowed plugin slots", () => {
    const sys = composeSystem(makeMatrixCtx({ kind: "projectHead", engine: "claude", inlineBlocks: true, claudeWorkers: true, delegation: "always", withHeads: false })).text;
    expect(sys).not.toContain("Components you may use");
    expect(sys).not.toContain("template.html");

    const badDir = tempDir("bad-slot-plugin");
    writeFileSync(join(badDir, "package.json"), JSON.stringify({
      name: "acme.bad",
      displayName: "Bad",
      version: "1.0.0",
      description: "Test",
      license: "MIT",
      engines: { ccb: ">=2.0.0" },
      ccb: {
        apiVersion: 1,
        permissions: ["prompt"],
        contributes: {
          promptSlots: [
            { id: "acme.forbidden", slot: "work.rules", line: "Illegal work slot.", roles: ["manager"] },
            { id: "acme.unknown", slot: "nonexistent.slot", line: "Unknown slot.", roles: ["manager"] },
          ],
        },
      },
    }));
    const badSlot = checkPlugin(badDir);
    expect(badSlot.length).toBeGreaterThan(0);
  });

  it("ratcheting ceiling on absolutes (never/must/always/only) outside <invariants> across every role (frozen held-out <reply> prose)", () => {
    // Ratcheting ceilings match the exact M8 bench-validated counts: lowering is fine, creeping upward fails.
    const headCeilings: Record<string, number> = {
      "projectHead:claude:blk": 27,
      "projectHead:claude:plain": 22,
      "projectHead:codex:blk": 19,
      "projectHead:agy:plain": 23,
      "ownBot:claude:blk": 27,
      "subBot:claude:blk": 25,
      "mainBot:claude:blk": 29,
      "mainBot:codex:blk": 22,
      "mainBot:agy:plain": 26,
      "maintainer:claude:blk": 19,
      "maintainer:codex:blk": 19,
      "maintainer:agy:plain": 22,
    };
    for (const [key, ceiling] of Object.entries(headCeilings)) {
      const [kind, engine, mode] = key.split(":") as [ContextKind, Engine, "blk" | "plain"];
      const res = composeSystem(makeMatrixCtx({ kind, engine, inlineBlocks: mode === "blk", claudeWorkers: true, delegation: "always", withHeads: false }));
      expect(absolutesOutsideInvariants(res.text), `${key} absolutes`).toBeLessThanOrEqual(ceiling);
    }
    expect(absolutesOutsideInvariants(composeClaudeWorker({ coordinatorName: "Proj", workingFolder: "/tmp/p" }).text)).toBeLessThanOrEqual(7);
    expect(absolutesOutsideInvariants(composeCardWorker({ scriptsDir: "/tmp/p/.bot/card-scripts" }).text)).toBeLessThanOrEqual(8);
    expect(absolutesOutsideInvariants(composeComponentEditorV2({ model: "sonnet" }).text)).toBeLessThanOrEqual(7);
    expect(absolutesOutsideInvariants(composeSummarizer({ language: "en" }).text)).toBeLessThanOrEqual(2);
    expect(absolutesOutsideInvariants(composeCodexWorker(makeMatrixCtx({ kind: "projectHead", engine: "codex", inlineBlocks: false, claudeWorkers: true, delegation: "always", withHeads: false }), { specLocked: true }).text)).toBeLessThanOrEqual(15);
    expect(absolutesOutsideInvariants(composeAgyWorker(makeMatrixCtx({ kind: "projectHead", engine: "agy", inlineBlocks: false, claudeWorkers: true, delegation: "always", withHeads: false })).text)).toBeLessThanOrEqual(13);
  });
});
