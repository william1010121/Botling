// Prompt architecture M6 (design.md §2, §5, §8 M6 row; B15, B16):
// Execution workers (Claude, Codex, Antigravity), card worker, component editor and catch-up summary
// on the v2 layout, opt-in with byte-identical legacy compatibility, section & total budgets, and T0 static-prefix invariants.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  ALL_FRAGMENTS, composeAgyWorker, composeAgyWorkerFallback, composeCardWorker, composeClaudeWorker,
  composeCodexWorker, composeCodexWorkerFallback, composeComponentEditorBody, composeComponentEditorV2,
  composeSummarizer, composeWorker, makeContext, normalize, sectionSizes,
  type Composed, type PromptContext, type SectionId,
} from "../../src/core/prompt-arch";
import {
  V2_AGY_WORKER_BUDGET, V2_CARD_WORKER_BUDGET, V2_CLAUDE_WORKER_BUDGET,
  V2_CODEX_WORKER_BUDGET, V2_EDITOR_BUDGET, V2_SUMMARIZER_BUDGET, V2_WORKER_SECTION_BUDGETS,
} from "../../src/core/prompt-arch/schema";
const SECTION_ORDER: readonly SectionId[] = ["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"];
import { AgyAcpAdapter } from "../../src/core/agent/agy-workers";
import { agyWorkerPolicy } from "../../src/core/prompts-agy";
import { claudeWorkerPolicy, CARD_WORKER } from "../../src/core/agent/claude-workers";
import { claudeHarness } from "../claude-workers-fake";
import { maintainerEditorBinding } from "../../src/core/agent/component-editor";
import { CARD_SHOWS_MAX, cardRedoInstructions, cardSystemPrompt, cardSystemRules, type CardBrief } from "../../src/core/worker-cards";
import { CARD_CHART_RULE, INLINE_EXAMPLES } from "../../src/core/inline-blocks";
import { cardWorkerRules } from "../../src/core/prompt-arch/notes";
import { componentEditorAgent } from "../../src/core/maintainer-text";
import { prepareLibrary } from "../../src/core/maintainer-library";
import { DEFAULT_ORCHESTRATION_RULES } from "../../src/core/orchestration/default-rules";
import { botPrompts, CORE_SLOT_ENTRIES, desktopPrompts } from "../../src/core/prompts";
import { SPEC_DENIED } from "../../src/core/spec-guard";
import { MAINTAINER_ID } from "../../src/core/store/records";
import { Layout, type BotProfile } from "../../src/core/store/workspace";
import { MONITOR_HANDBACK as MONITOR_POLICY_HANDBACK } from "../../src/core/agent/monitor-policy";
import type { WorkerLedgerRecord } from "../../src/core/worker-core";
import { claudeSummaryArguments, instructions as catchUpInstructions, summaryArguments } from "../../builtin-plugins/botling.catchup/src/catchup";

const dirs: string[] = [];
const tempDir = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; };
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** Parses <section>...</section> blocks in strict schema order; fails on stray text, wrong order, or duplicates. */
function parseV2Sections(text: string): { name: SectionId; body: string }[] {
  const out: { name: SectionId; body: string }[] = [];
  let at = 0;
  for (const name of SECTION_ORDER) {
    const open = `<${name}>\n`;
    if (!text.startsWith(open, at)) continue;
    const close = `\n</${name}>`;
    const end = text.indexOf(close, at + open.length);
    expect(end, `unclosed <${name}>`).toBeGreaterThanOrEqual(0);
    out.push({ name, body: text.slice(at + open.length, end) });
    at = end + close.length;
    if (text.startsWith("\n\n", at)) at += 2;
  }
  expect(at, "stray text outside v2 sections").toBe(text.length);
  return out;
}

/** Verifies every manifest entry points to valid non-empty text inside the composed string and matches section boundaries. */
function expectValidManifest(composed: Composed, expectedSections: readonly SectionId[]) {
  expect(composed.manifest.length).toBeGreaterThan(0);
  const seenSections: SectionId[] = [];
  let prevEnd = 0;
  for (const entry of composed.manifest) {
    expect(entry.start).toBeGreaterThanOrEqual(prevEnd);
    expect(entry.end).toBeGreaterThan(entry.start);
    expect(composed.text.slice(entry.start, entry.end).length).toBe(entry.end - entry.start);
    prevEnd = entry.end;
    if (seenSections.at(-1) !== entry.section) seenSections.push(entry.section);
  }
  expect(seenSections).toEqual(expectedSections);
}

/** Returns everything before <bot> (sections 1-7 static prefix). */
function beforeBotSection(text: string): string {
  const idx = text.indexOf("\n\n<bot>\n");
  expect(idx, "missing <bot> section").toBeGreaterThan(0);
  return text.slice(0, idx);
}

function workerCtx(overrides: {
  name?: string;
  folder?: string;
  job?: string | null;
  workingFolder?: string | null;
  engine?: "codex" | "agy";
  layout?: "legacy" | "v2";
  rules?: typeof DEFAULT_ORCHESTRATION_RULES;
} = {}): PromptContext {
  const profile = {
    id: `id-${overrides.name ?? "alpha"}`,
    name: overrides.name ?? "Alpha",
    role: (overrides.job ? "bot" : "manager") as "bot" | "manager",
    folder: overrides.folder ?? "/projects/alpha",
    memoryPath: ".bot/memory.md",
    job: overrides.job ?? null,
    instructions: null,
  };
  const engine = overrides.engine ?? "codex";
  const rules = overrides.rules ?? DEFAULT_ORCHESTRATION_RULES;
  const input = normalize({
    profile,
    engine,
    rules,
    inlineBlocks: true,
    workingFolder: overrides.workingFolder ?? null,
  });
  return makeContext(input, {
    profile,
    engine,
    claudeWorkers: true,
    slots: CORE_SLOT_ENTRIES,
    rules,
    inlineBlocks: true,
    layout: overrides.layout ?? "v2",
  });
}

describe("M6 fragment registry", () => {
  it("keeps unique fragment ids across ALL_FRAGMENTS", () => {
    const ids = ALL_FRAGMENTS.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("M6 Claude execution worker", () => {
  it("keeps legacy layout byte-identical when layout is omitted or legacy", () => {
    expect(composeClaudeWorker().text).toBe(claudeWorkerPolicy());
    expect(composeClaudeWorker({ layout: "legacy" }).text).toBe(claudeWorkerPolicy());
    expect(composeClaudeWorker({ layout: "legacy", shotCommand: "shot-cmd" }).text).toBe(claudeWorkerPolicy(undefined, "shot-cmd"));
    expect(composeClaudeWorker({ layout: "legacy", agentDefinition: "Custom agent role" }).text).toBe(`${claudeWorkerPolicy()}\n\nCustom agent role`);
  });

  it("composes v2 in schema order within budgets, with exact manifest and T0 static prefix", () => {
    const plain = composeClaudeWorker({ layout: "v2", coordinatorName: "BotA" });
    const withShot = composeClaudeWorker({ layout: "v2", coordinatorName: "BotB", shotCommand: "/app/shot", agentDefinition: "Specialist notes." });

    const plainSections = parseV2Sections(plain.text);
    expect(plainSections.map((s) => s.name)).toEqual(["role", "invariants", "reply", "work", "actions", "engine", "bot"]);
    expectValidManifest(plain, ["role", "invariants", "reply", "work", "actions", "engine", "bot"]);
    expect(plain.text.length).toBeLessThanOrEqual(V2_CLAUDE_WORKER_BUDGET);

    const shotSections = parseV2Sections(withShot.text);
    expect(shotSections.map((s) => s.name)).toEqual(["role", "invariants", "reply", "work", "actions", "engine", "bot"]);
    expect(withShot.text.length).toBeLessThanOrEqual(V2_CLAUDE_WORKER_BUDGET);
    expect(withShot.text).toContain("/app/shot");
    expect(plain.text).not.toContain("/app/shot");
    expect(withShot.text).toContain("Specialist notes.");

    for (const [sec, chars] of Object.entries(sectionSizes(withShot))) {
      const cap = V2_WORKER_SECTION_BUDGETS[sec as SectionId];
      if (cap !== undefined) expect(chars, `claude worker <${sec}>`).toBeLessThanOrEqual(cap);
    }

    // T0 static prefix: sections 1-6 are byte-identical across different coordinators & agent definitions.
    const otherCoord = composeClaudeWorker({ layout: "v2", coordinatorName: "BotC", agentDefinition: "Different definition." });
    expect(beforeBotSection(plain.text)).toBe(beforeBotSection(otherCoord.text));
    expect(plain.text).toContain("Coordinator: BotA");
    expect(otherCoord.text).toContain("Coordinator: BotC");
  });

  it("propagates custom orchestration workerRules (lookup & reportBlock) into v2", () => {
    const custom = {
      ...DEFAULT_ORCHESTRATION_RULES,
      workerRules: () => ({
        lookup: { id: "custom.lookup", kind: "P" as const, text: "CUSTOM_LOOKUP_MARKER" },
        reportBlock: { id: "custom.report", kind: "P" as const, text: "CUSTOM_REPORT_MARKER" },
      }),
    };
    const v2 = composeClaudeWorker({ layout: "v2", rules: custom });
    expect(v2.text).toContain("CUSTOM_LOOKUP_MARKER");
    expect(v2.text).toContain("CUSTOM_REPORT_MARKER");
    expect(composeClaudeWorker({ layout: "v2" }).text).not.toContain("CUSTOM_LOOKUP_MARKER");
  });

  it("ClaudeWorkers spawn passes v2 worker text and B15 card-only system text (no Files touched, no app_notify_owner), while legacy stays byte-identical", async () => {
    const runSpawn = async (layout: "legacy" | "v2", kind: "normal" | "card") => {
      const dir = tempDir("cw-m6-");
      const cardSys = cardSystemRules(join(dir, ".bot", "card-scripts"), layout);
      const h = claudeHarness(dir, { cardSystem: () => cardSys, layout: () => layout, coordinatorName: () => "DemoBot" });
      try {
        await h.workers.tool("app_handoff", {
          name: kind === "card" ? "Draw card" : "Run task",
          instructions: "Do the work.",
          ...(kind === "card" ? { [CARD_WORKER]: true } : {}),
        });
        return { systemPrompt: h.heads[0]!.config.systemPrompt, cardSys };
      } finally {
        await h.workers.close();
      }
    };

    const legacyNormal = await runSpawn("legacy", "normal");
    expect(legacyNormal.systemPrompt).toBe(claudeWorkerPolicy());

    const v2Normal = await runSpawn("v2", "normal");
    expect(v2Normal.systemPrompt.startsWith("<role>\n")).toBe(true);
    expect(v2Normal.systemPrompt).toContain("Coordinator: DemoBot");

    const legacyCard = await runSpawn("legacy", "card");
    expect(legacyCard.systemPrompt).toBe(`${claudeWorkerPolicy()}\n\n${legacyCard.cardSys}`);

    const v2Card = await runSpawn("v2", "card");
    // B15: v2 card worker receives ONLY cardSystem (no claudeWorkerPolicy, no Files touched, no app_notify_owner).
    expect(v2Card.systemPrompt).toBe(v2Card.cardSys);
    expect(v2Card.systemPrompt.startsWith("<role>\n")).toBe(true);
    expect(v2Card.systemPrompt).not.toContain("Files touched");
    expect(v2Card.systemPrompt).not.toContain("app_notify_owner");
  });
});

describe("M6 Codex execution worker", () => {
  it("keeps legacy layout byte-identical (with MONITOR_HANDBACK and specLocked guard)", () => {
    const ctx = workerCtx({ engine: "codex", layout: "legacy" });
    const base = composeWorker(ctx).text;
    expect(base.startsWith("<role>")).toBe(false);
    const unlocked = composeCodexWorker(ctx, { specLocked: false }).text;
    const locked = composeCodexWorker(ctx, { specLocked: true }).text;
    expect(unlocked).toBe(`${base}\n\n${MONITOR_POLICY_HANDBACK}`);
    expect(locked).toBe(`${base}\n\n${MONITOR_POLICY_HANDBACK}\n\n${SPEC_DENIED}`);
    expect(composeCodexWorkerFallback("RAW_BASE", false)).toBe(`RAW_BASE\n\n${MONITOR_POLICY_HANDBACK}`);
    expect(composeCodexWorkerFallback("RAW_BASE", true)).toBe(`RAW_BASE\n\n${MONITOR_POLICY_HANDBACK}\n\n${SPEC_DENIED}`);
  });

  it("composes v2 in schema order within budgets, enforces specLocked guard, and keeps T0 static prefix byte-identical across projects/worktrees", () => {
    const a = composeCodexWorker(workerCtx({ engine: "codex", name: "Alpha", folder: "/proj/alpha", layout: "v2" }), { specLocked: false });
    const b = composeCodexWorker(workerCtx({ engine: "codex", name: "Beta", folder: "/proj/beta", job: "Watch CI", workingFolder: "/wt/beta", layout: "v2" }), { specLocked: false });
    const locked = composeCodexWorker(workerCtx({ engine: "codex", name: "Alpha", folder: "/proj/alpha", layout: "v2" }), { specLocked: true });

    const sectionsA = parseV2Sections(a.text);
    const expectedOrder: SectionId[] = ["role", "invariants", "reply", "work", "actions", "engine", "bot"];
    expect(sectionsA.map((s) => s.name)).toEqual(expectedOrder);
    expectValidManifest(a, expectedOrder);
    expect(a.text.length).toBeLessThanOrEqual(V2_CODEX_WORKER_BUDGET);
    expect(locked.text.length).toBeLessThanOrEqual(V2_CODEX_WORKER_BUDGET);

    for (const [sec, chars] of Object.entries(sectionSizes(locked))) {
      const cap = V2_WORKER_SECTION_BUDGETS[sec as SectionId];
      if (cap !== undefined) expect(chars, `codex worker <${sec}>`).toBeLessThanOrEqual(cap);
    }

    // specLocked guard must change <engine> and include SPEC_DENIED.
    expect(locked.text).not.toBe(a.text);
    expect(locked.text).toContain(SPEC_DENIED);
    expect(a.text).not.toContain(SPEC_DENIED);

    // T0 static prefix: sections 1-7 byte-identical across different bots, projects, jobs and worktrees.
    expect(beforeBotSection(a.text)).toBe(beforeBotSection(b.text));
    expect(b.text).toContain("Working folder: /wt/beta");
    expect(b.text).toContain("Bot's job: Watch CI");
    // No project-specific paths leak into sections 1-7.
    expect(beforeBotSection(a.text)).not.toContain("/proj/alpha");
    expect(beforeBotSection(b.text)).not.toContain("/proj/beta");
  });

  it("desktopPrompts switches codexWorkerSystem to v2 only when layout === v2", () => {
    const profile = { id: "p-1", name: "Demo", role: "manager" as const, folder: "/p/demo", memoryPath: ".bot/memory.md", job: null, instructions: null };
    const base = botPrompts({ profile, engine: "codex", inlineBlocks: true });
    const legacy = desktopPrompts(base, profile, "codex", true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES, true, "legacy");
    const v2 = desktopPrompts(base, profile, "codex", true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES, true, "v2");
    expect(legacy.codexWorkerSystem.startsWith("<role>")).toBe(false);
    expect(v2.codexWorkerSystem.startsWith("<role>\n")).toBe(true);
    expect(parseV2Sections(v2.codexWorkerSystem).map((s) => s.name)).toEqual(["role", "invariants", "reply", "work", "actions", "engine", "bot"]);
  });
});

describe("M6 Antigravity execution worker", () => {
  it("keeps legacy layout byte-identical and supports fallback policy", () => {
    const ctx = workerCtx({ engine: "agy", layout: "legacy" });
    const base = composeWorker(ctx).text;
    expect(composeAgyWorker(ctx).text).toBe(`${base}\n${agyWorkerPolicy()}`);
    expect(composeAgyWorkerFallback("RAW_BASE")).toBe(`RAW_BASE\n${agyWorkerPolicy()}`);
  });

  it("composes v2 in schema order within budgets, propagates custom rules, and keeps T0 static prefix byte-identical", () => {
    const a = composeAgyWorker(workerCtx({ engine: "agy", name: "Alpha", folder: "/proj/alpha", layout: "v2" }));
    const b = composeAgyWorker(workerCtx({ engine: "agy", name: "Beta", folder: "/proj/beta", workingFolder: "/wt/beta", layout: "v2" }));

    const expectedOrder: SectionId[] = ["role", "invariants", "reply", "work", "actions", "engine", "bot"];
    expect(parseV2Sections(a.text).map((s) => s.name)).toEqual(expectedOrder);
    expectValidManifest(a, expectedOrder);
    expect(a.text.length).toBeLessThanOrEqual(V2_AGY_WORKER_BUDGET);

    for (const [sec, chars] of Object.entries(sectionSizes(a))) {
      const cap = V2_WORKER_SECTION_BUDGETS[sec as SectionId];
      if (cap !== undefined) expect(chars, `agy worker <${sec}>`).toBeLessThanOrEqual(cap);
    }

    // T0 static prefix byte-identical across bots/projects/worktrees.
    expect(beforeBotSection(a.text)).toBe(beforeBotSection(b.text));
    expect(beforeBotSection(a.text)).not.toContain("/proj/alpha");

    // Custom orchestration rules propagate.
    const custom = {
      ...DEFAULT_ORCHESTRATION_RULES,
      workerRules: () => ({
        lookup: { id: "agy.lookup", kind: "P" as const, text: "AGY_CUSTOM_LOOKUP" },
        reportBlock: { id: "agy.report", kind: "P" as const, text: "AGY_CUSTOM_REPORT" },
      }),
    };
    const c = composeAgyWorker(workerCtx({ engine: "agy", layout: "v2" }), { rules: custom });
    expect(c.text).toContain("AGY_CUSTOM_LOOKUP");
    expect(c.text).toContain("AGY_CUSTOM_REPORT");
    expect(a.text).not.toContain("AGY_CUSTOM_LOOKUP");
  });

  it("AgyAcpAdapter uses workerInstructionsFor callback instead of launch-time template gluing", () => {
    const received: string[] = [];
    let cbCalled = 0;
    const dir = tempDir("agy-m6-");
    const adapter = new AgyAcpAdapter(
      {
        command: "agy",
        cwd: dir,
        acpHome: dir,
        sessionId: "head-sess",
        resume: false,
        systemPrompt: "head",
        workerInstructions: "LEGACY_BASE",
        workerInstructionsFor: () => { cbCalled++; return "<role>\nV2_AGY_WORKER\n</role>"; },
      },
      (cfg) => {
        received.push(cfg.systemPrompt);
        return {
          start() {},
          send() {},
          answer() {},
          terminate: async () => ({ outcome: "exited" as const }),
        };
      },
    );
    const record = { id: "w-1", engine: "agy", conversationId: null } as unknown as WorkerLedgerRecord;
    adapter.start(record, "Check files.", { emit() {} });
    expect(cbCalled).toBe(1);
    expect(received[0]).toBe("<role>\nV2_AGY_WORKER\n</role>");
  });
});

describe("M6 Card worker (B15)", () => {
  const scriptsA = "/projects/alpha/.bot/card-scripts";
  const scriptsB = "/projects/beta/.bot/card-scripts";

  it("keeps legacy cardSystemRules byte-identical", () => {
    const legacy = cardWorkerRules(scriptsA, "/projects/alpha/.bot", CARD_SHOWS_MAX, CARD_CHART_RULE, INLINE_EXAMPLES);
    expect(cardSystemRules(scriptsA)).toBe(legacy);
    expect(cardSystemRules(scriptsA, "legacy")).toBe(legacy);
    expect(composeCardWorker({ scriptsDir: scriptsA, layout: "legacy" }).text).toBe(legacy);
  });

  it("composes v2 in schema order within budget, enforces B15 (no Files touched), preserves refresh/chart rules and T0 static prefix", () => {
    const a = composeCardWorker({ scriptsDir: scriptsA, layout: "v2" });
    const b = composeCardWorker({ scriptsDir: scriptsB, layout: "v2" });

    const expectedOrder: SectionId[] = ["role", "invariants", "reply", "work", "engine", "bot"];
    expect(parseV2Sections(a.text).map((s) => s.name)).toEqual(expectedOrder);
    expectValidManifest(a, expectedOrder);
    expect(a.text.length).toBeLessThanOrEqual(V2_CARD_WORKER_BUDGET);

    // B15: no "Files touched" rule, no app_notify_owner.
    expect(a.text).not.toContain("Files touched");
    expect(a.text).not.toContain("app_notify_owner");

    // Required card-refresh-rule & inline-example phrases stay intact.
    expect(a.text).toContain("the app re-runs the command");
    expect(a.text).toContain("its own refresh button");
    expect(a.text).toContain("never ask for a refresh, reload or re-run button");
    expect(a.text).toContain("inline-chart");
    expect(a.text).toContain(String(CARD_SHOWS_MAX));

    // T0 static prefix: sections 1-5 byte-identical across projects; project paths live only in <bot>.
    expect(beforeBotSection(a.text)).toBe(beforeBotSection(b.text));
    expect(beforeBotSection(a.text)).not.toContain(scriptsA);
    expect(a.text).toContain(scriptsA);
    expect(b.text).toContain(scriptsB);

    // Same project -> identical fixed system prompt (no component library contents).
    expect(cardSystemRules(scriptsA, "v2")).toBe(cardSystemRules(scriptsA, "v2"));
  });

  it("cardSystemPrompt and cardRedoInstructions honor layout v2 vs legacy", () => {
    const brief: CardBrief = { components: "inline-chart — charts", others: "", scriptsDir: scriptsA, usageDir: "/tmp/usage" };
    const card = { title: "Metrics", prompt: "Show metrics", text: "old", shows: [], rejected: undefined, invalid: undefined, error: undefined };
    expect(cardSystemPrompt(brief, "v2").startsWith("<role>\n")).toBe(true);
    expect(cardSystemPrompt(brief, "legacy").startsWith("<role>\n")).toBe(false);
    expect(cardRedoInstructions(card, brief, undefined, "v2")).toContain("<role>\n");
    expect(cardRedoInstructions(card, brief, undefined, "legacy")).not.toContain("<role>\n");
  });
});

describe("M6 Component editor", () => {
  it("keeps legacy componentEditorAgent byte-identical", () => {
    const legacy = componentEditorAgent("sonnet");
    expect(componentEditorAgent("sonnet", "legacy")).toBe(legacy);
    expect(legacy.length).toBeGreaterThan(10_000);
    expect(legacy).not.toContain("<role>\n");
  });

  it("tightens v2 body to <= 6,000 chars, preserves YAML frontmatter, passes maintainerEditorBinding, and keeps refresh/API rules", () => {
    const body = composeComponentEditorBody({ model: "sonnet", layout: "v2" });
    const full = composeComponentEditorV2({ model: "sonnet", layout: "v2" });
    expect(componentEditorAgent("sonnet", "v2")).toBe(full.text);

    const expectedOrder: SectionId[] = ["role", "invariants", "reply", "work", "engine", "bot"];
    expect(parseV2Sections(body.text).map((s) => s.name)).toEqual(expectedOrder);
    expectValidManifest(body, expectedOrder);
    expectValidManifest(full, expectedOrder);
    expect(body.text.length).toBeLessThanOrEqual(V2_EDITOR_BUDGET);

    // T0 static prefix: sections 1-5 (before <bot>) are byte-identical across models; model lives only in <bot> and frontmatter.
    const opusBody = composeComponentEditorBody({ model: "opus", layout: "v2" });
    expect(beforeBotSection(opusBody.text)).toBe(beforeBotSection(body.text));
    expect(opusBody.text).toContain("Model: opus");
    expect(body.text).toContain("Model: sonnet");
    expect(componentEditorAgent("opus", "v2")).toContain("model: opus\n");
    expect(componentEditorAgent("sonnet", "v2")).toContain("model: sonnet\n");

    // Required card-refresh-rule & API phrases preserved.
    expect(body.text).toContain("the app re-runs the command");
    expect(body.text).toContain("never builds its own refresh or re-run button");
    expect(body.text).toContain("no ccb call re-runs a command");
    expect(body.text).toContain("ccb.onData");

    // prepareLibrary + maintainerEditorBinding end-to-end verification.
    const root = tempDir("editor-m6-");
    const first = prepareLibrary(root, "sonnet", null, "legacy");
    expect(first.editedEditor).toBe(false);
    const editorPath = join(root, "plugins", "ccb-core", "claude", "agents", "component-editor.md");
    expect(readFileSync(editorPath, "utf8")).toBe(componentEditorAgent("sonnet", "legacy"));

    // Opting into v2 cleanly replaces the app-written legacy file.
    const migrated = prepareLibrary(root, "sonnet", null, "v2");
    expect(migrated.editedEditor).toBe(false);
    expect(readFileSync(editorPath, "utf8")).toBe(componentEditorAgent("sonnet", "v2"));

    // maintainerEditorBinding parses the v2 file and returns a valid launch config.
    const owner: BotProfile = {
      id: MAINTAINER_ID,
      name: "Maintainer",
      role: "manager",
      folder: join(root, "plugins"),
      storeDir: Layout.bot(root, MAINTAINER_ID),
      memoryPath: ".bot/memory.md",
      job: null,
      instructions: null,
    };
    const bind = maintainerEditorBinding(owner, root, (_p, s) => ({
      command: "claude", cwd: join(root, "plugins"), sessionId: s.sessionId, resume: false, systemPrompt: s.systemPrompt, env: {},
    }));
    const route = bind(owner, { sessionId: "s-1", resume: false, systemPrompt: "" });
    expect(route && "launch" in route).toBe(true);
    if (route && "launch" in route) {
      expect(route.launch.model).toBe("sonnet");
      expect(route.launch.tools).toEqual(["Read", "Write", "Edit", "Bash"]);
      expect(route.launch.systemPrompt.startsWith("<role>\n")).toBe(true);
    }

    // Hand-edited editor file is preserved and flagged.
    writeFileSync(editorPath, "---\nname: component-editor\nmodel: sonnet\ntools: Read\n---\nCustom hand edit\n");
    const kept = prepareLibrary(root, "sonnet", null, "v2");
    expect(kept.editedEditor).toBe(true);
    expect(readFileSync(editorPath, "utf8")).toContain("Custom hand edit");
  });
});

describe("M6 Catch-up summary (B16)", () => {
  it("keeps legacy instructions byte-identical for en and zh-Hant", () => {
    for (const language of ["en", "zh-Hant"] as const) {
      expect(composeSummarizer({ language, layout: "legacy" }).text).toBe(catchUpInstructions(language));
      expect(catchUpInstructions(language, "legacy")).toBe(catchUpInstructions(language));
      expect(catchUpInstructions(language).startsWith("<role>")).toBe(false);
    }
  });

  it("composes v2 with exactly <role>, <invariants>, <reply> within 1,500 chars and wires CLI args", () => {
    const en = composeSummarizer({ language: "en", layout: "v2" });
    const zh = composeSummarizer({ language: "zh-Hant", layout: "v2" });

    for (const [label, composed] of [["en", en], ["zh-Hant", zh]] as const) {
      const sections = parseV2Sections(composed.text);
      expect(sections.map((s) => s.name), label).toEqual(["role", "invariants", "reply"]);
      expectValidManifest(composed, ["role", "invariants", "reply"]);
      expect(composed.text.length, label).toBeLessThanOrEqual(V2_SUMMARIZER_BUDGET);
      for (const [sec, chars] of Object.entries(sectionSizes(composed))) {
        const cap = V2_WORKER_SECTION_BUDGETS[sec as SectionId];
        if (cap !== undefined) expect(chars, `summarizer ${label} <${sec}>`).toBeLessThanOrEqual(cap);
      }
      // Output shape & safety invariants preserved.
      expect(composed.text).toContain("1 to 5");
      expect(composed.text).toContain("[[source:MESSAGE_UUID]]");
      expect(composed.text).toContain("[[source:MESSAGE_UUID|verbatim quote]]");
      expect(composed.text).toContain("[[source:MESSAGE_UUID/answer|verbatim quote]]");
      expect(composed.text).toContain("!! ");
      expect(composed.text).toContain("never use any tools");
    }

    expect(en.text).toContain("English");
    expect(zh.text).toContain("Traditional Chinese (as used in Taiwan)");
    expect(en.text).not.toBe(zh.text);

    // CLI argument builders honor layout = "v2" vs "legacy".
    const codexV2 = summaryArguments("hello", "/tmp/c", "gpt-test", "en", "v2");
    const codexLegacy = summaryArguments("hello", "/tmp/c", "gpt-test", "en", "legacy");
    expect(codexV2).toContain(`developer_instructions=${JSON.stringify(en.text)}`);
    expect(codexLegacy).not.toContain(`developer_instructions=${JSON.stringify(en.text)}`);

    const claudeV2 = claudeSummaryArguments("sonnet", "zh-Hant", "v2");
    const claudeLegacy = claudeSummaryArguments("sonnet", "zh-Hant", "legacy");
    expect(claudeV2[claudeV2.indexOf("--system-prompt") + 1]).toBe(zh.text);
    expect(claudeLegacy[claudeLegacy.indexOf("--system-prompt") + 1]).toBe(catchUpInstructions("zh-Hant", "legacy"));
  });
});
