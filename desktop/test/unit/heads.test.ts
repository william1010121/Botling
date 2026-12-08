// Hand-off tags and unchanged notes use the Swift golden. The conductor exercises current behavior.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  asNote, Conductor, forOtherNote, handBackNote, handedNote, headsFor, headsJSON, makeHeads, parseHeadTags, readHeads, roundsText,
  saidNote, wordsNote, type ConductorAction,
} from "../../src/core/heads";
import { desktop } from "../helpers";

const golden = JSON.parse(readFileSync(join(desktop, "test", "fixtures", "prompts-golden.json"), "utf8")).heads;

describe("hand-off tags (HeadTags.parse)", () => {
  for (const sample of golden.tags) {
    it(`reads ${JSON.stringify(sample.text).slice(0, 50)}`, () => {
      const ours = parseHeadTags(sample.text);
      expect(ours.body).toBe(sample.body);
      if (!sample.handoff) expect(ours.handoff).toBeNull();
      else expect(ours.handoff).toEqual({ to: sample.handoff.to, kind: sample.handoff.kind, task: sample.handoff.task, decisionId: sample.handoff.decision === null ? null : sample.handoff.decision });
    });
  }
});

describe("what one head hears of the other", () => {
  it("words the notes as Swift does", () => {
    const n = golden.notes;
    expect(wordsNote("codex", "I take the tests.")).toBe(n.wordsNote);
    expect(saidNote("claude", "I fixed the parser.", [{ kind: "tool", title: "Edit parser.ts" }, { kind: "text", title: "thinking" }, { kind: "tool", title: "Run npm test" }])).toBe(n.saidNote);
    expect(saidNote("codex", "Nothing to add.")).toBe(n.saidNotePlain);
    expect(forOtherNote("codex", "Only you, please")).toBe(n.forOtherNote);
    expect(handBackNote("codex", "Looks fine.")).toBe(n.handBack);
    expect(handBackNote("codex", "")).toBe(n.handBackEmpty);
    expect(asNote("- Do this. ")).toBe(n.asNote);
  });
});

describe("the conductor", () => {
  it.each([
    ["task", "handoff", "Hand-off"],
    ["review", "review", "Review round"],
    ["discuss", "discussion", "Round"],
  ] as const)("keeps handing off %s in one user message past the former budgets", (kind, progressKind, label) => {
    const conductor = new Conductor(makeHeads(["claude", "codex", "agy"]));
    conductor.userMessage("Keep going");
    const peers = ["claude", "codex", "agy"] as const;
    let handoffId: string | null = null;
    for (let hop = 0; hop < 15; hop += 1) {
      const from = peers[hop % peers.length]!;
      const to = peers[(hop + 1) % peers.length]!;
      const handoff = { to, kind, task: "Check it", decisionId: null };
      const actions = conductor.replied(from, "Over to you", handoff, handoffId !== null, handoffId);
      const progress = actions.find(action => action.type === "progress")?.progress;
      expect(progress).toEqual({ kind: progressKind, round: hop + 1 });
      expect(roundsText(progress!)).toBe(`${label} ${hop + 1}`);
      const assignment = actions.find(
        (action): action is Extract<ConductorAction, { type: "ask" }> => action.type === "ask" && action.head === to,
      );
      expect(assignment).toMatchObject({ handoffId: expect.any(String), text: handedNote(from, handoff) });
      handoffId = assignment!.handoffId;
    }
  });

  it("returns the result and keeps Stop now available until the hand-back is done", () => {
    const conductor = new Conductor(makeHeads(["claude", "codex"]));
    conductor.userMessage("go");
    const handoff = { to: "codex", kind: "review", task: "Review it", decisionId: null } as const;
    const out = conductor.replied("claude", "Over to you", handoff, false);
    const id = out.find(action => action.type === "ask")!.handoffId;
    expect(conductor.replied("codex", "Looks good", null, true, id)).toEqual([
      { type: "progress", progress: { kind: "review", round: 1 } },
      { type: "ask", head: "claude", text: handBackNote("codex", "Looks good"), handoffId: id },
    ]);
    expect(conductor.stopAll()).toEqual([{ type: "progress", progress: null }, { type: "line", text: "Stopped by you" }]);
    expect(conductor.replied("claude", "Late reply", handoff, true, id)).toEqual([]);
    expect(conductor.replied("claude", "Late independent reply", handoff, false)).toEqual([{ type: "progress", progress: null }]);

    conductor.userMessage("Next");
    expect(conductor.replied("claude", "Over to you", handoff, false)).toContainEqual({ type: "progress", progress: { kind: "review", round: 1 } });
  });

  it("respects the switch for configured peers and refuses a self hand-off", () => {
    const conductor = new Conductor(makeHeads(["claude", "codex"], "claude", { handoffs: false }));
    for (const to of ["claude", "codex"] as const) {
      expect(conductor.replied("claude", "Over to you", { to, kind: "task", task: "Check it", decisionId: null }, false))
        .toEqual([{ type: "progress", progress: null }]);
    }
  });

  it("Stop stops a hand-off's chain, and a stale reply does nothing", () => {
    const conductor = new Conductor(makeHeads(["claude", "codex"]));
    conductor.userMessage("go");
    const out = conductor.replied("claude", "v1", { to: "codex", kind: "task", task: "Part 2", decisionId: null }, false);
    const id = out.find(action => action.type === "ask")!.handoffId!;
    expect(conductor.stop(id)).toEqual([{ type: "progress", progress: null }, { type: "line", text: "Stopped by you" }]);
    expect(conductor.records[0]!.state).toBe("stopped");
    expect(conductor.replied("codex", "late", null, true, id)).toEqual([]);
  });
});

describe("heads in bot.json (1.x's format)", () => {
  it("reads 1.x's heads, keeping what it does not know readable", () => {
    const settings = readHeads({
      engines: ["claude", "codex", "gemini"], answerWith: "codex", codexModel: "gpt-x",
      limits: { discussion: 1, review: 40, handoffs: 1, atLimit: "useDoers" },
    }, "claude");
    const expected = { engines: ["claude", "codex"], answerWith: "codex", handoffs: true, codexModel: "gpt-x" };
    expect(settings).toEqual(expected);
    expect(headsJSON(settings)).toEqual(expected);
    expect(readHeads(undefined, "codex")).toMatchObject({ engines: ["codex"], answerWith: "codex" });
    expect(readHeads({ engines: [], answerWith: "both" }, undefined)).toMatchObject({ engines: ["claude"], answerWith: "claude" });
    const two = makeHeads(["codex", "claude"]);
    expect(two.engines).toEqual(["claude", "codex"]);
    expect(headsFor(two, "both")).toEqual(["claude"]);
    expect(headsFor(two, "codex")).toEqual(["codex"]);
    expect(headsFor(makeHeads(["claude"]), "codex")).toEqual(["claude"]);
  });
});
