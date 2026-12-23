// An answer is refused as `changed` only when what the user decides on changed after what they saw. A reply that started
// workers is patched every few seconds (step counts), and those patches used to refuse the pick.
import { afterEach, describe, expect, it } from "vitest";
import type { Command, MessageView } from "../../src/contract";
import type { Cursor, LogId } from "../../src/protocol";
import { dbBasisReader } from "../../src/server/slots";
import { MIGRATIONS, migrate } from "../../src/server/store";
import { openDb } from "../../src/server/store/sqlite";
import { cursorAt, harness, outcomeOf, type Harness } from "./server-intents-harness";

let open: Harness[] = [];
afterEach(() => {
  for (const h of open) h.close();
  open = [];
});

async function withCard(first: Partial<MessageView> = {}) {
  const h = await harness();
  open.push(h);
  const card = h.engine.addCard("B1");
  const patch = async (change: Partial<MessageView>) => {
    h.engine.patchLine(card.id, change);
    await h.runtime.scope.submit(() => undefined);
  };
  await patch(first);
  const seen = cursorAt(h.db, "bot:B1");
  const pick = async (basis: Cursor = seen) => outcomeOf(await h.send({ type: "chat.choose", botId: "B1", messageId: card.id, index: 1 } as Command, { basis }));
  return { h, card, patch, seen, pick };
}

const step = (count: number) => ({ id: "s", kind: "subagent" as const, tool: null, title: "worker", detail: null, output: null, failed: false, done: false, count });
const display = { name: "run", data: "{}", at: null, command: "ls", folder: "/w", detail: null, card: "c/0", status: "idle" as const, error: null, ranAt: null, images: null, every: null };

describe("the basis of a card answer", () => {
  it("display-only patches after the basis do not refuse the pick, which is delivered once", async () => {
    const { h, patch, pick } = await withCard({ displays: [display] });
    await patch({ steps: [step(1)] });
    await patch({ steps: [step(2)], reactions: [{ emoji: "👀", actor: "user" }], seenBy: ["claude"], state: "done" });
    await patch({ displays: [{ ...display, status: "done", ranAt: "2026-01-01T00:00:00Z" }] });
    expect(await pick()).toMatchObject({ kind: "applied", result: { accepted: true } });
    expect(await pick()).toMatchObject({ kind: "refused", reason: "changed" });
    await h.settle();
    expect(h.engine.spawns).toHaveLength(1);
  });

  const approval = { tool: "Bash", expires: null };
  const changes: Array<[string, Partial<MessageView>, Partial<MessageView>]> = [
    ["options", {}, { choices: [{ label: "A", detail: null, recommended: true, action: null }, { label: "C", detail: null, recommended: false, action: null }] }],
    ["question group", {}, { questions: [{ question: "Q?", multiple: false, options: [{ label: "A", detail: null, recommended: false, action: null }, { label: "B", detail: null, recommended: false, action: null }] }] }],
    ["approval input", { approval, text: "Run `ls`?" }, { text: "Run `rm -rf build`?" }],
    ["approval tool", { approval }, { approval: { tool: "Write", expires: null } }],
    ["component command", { displays: [display] }, { displays: [{ ...display, command: "rm -rf build" }] }],
    ["answered", {}, { chosen: 0 }],
    ["ignored", {}, { ignoredAt: "2026-01-01T00:00:00Z" }],
  ];
  it.each(changes)("a change of the %s after the basis refuses the pick, also after later display patches", async (_name, first, change) => {
    const { h, patch, pick } = await withCard(first);
    await patch(change);
    await patch({ steps: [step(3)] });
    expect(await pick()).toMatchObject({ kind: "refused", reason: "changed" });
    expect(h.engine.spawns).toHaveLength(0);
  });

  it("another logId refuses", async () => {
    const { seen, pick } = await withCard();
    expect(await pick({ logId: "other-log0001" as LogId, seq: seen.seq })).toMatchObject({ kind: "refused", reason: "changed" });
  });

  it("a row from before the column counts every change, until the next update gives it one", async () => {
    const { h, card, patch, pick } = await withCard();
    await patch({ steps: [step(1)] });
    h.db.exec("UPDATE cards SET decisionRev = NULL");
    expect(await pick()).toMatchObject({ kind: "refused", reason: "changed" });
    const rev = dbBasisReader.card(h.db, "B1", card.id)!.rev;
    await patch({ steps: [step(2)] });
    expect(dbBasisReader.card(h.db, "B1", card.id)!.rev).toBe(rev);
  });

  it("the migration keeps existing card rows, read at their rev", () => {
    const db = openDb(":memory:");
    try {
      migrate(db, MIGRATIONS.filter((migration) => migration.version < 23));
      db.exec("INSERT INTO cards (botId, cardId, rev, state, body) VALUES ('b', 'q', 4, 'open', '{}')");
      migrate(db);
      expect(dbBasisReader.card(db, "b", "q")).toEqual({ open: true, rev: 4 });
    } finally { db.close(); }
  });
});
