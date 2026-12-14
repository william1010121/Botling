// restoreRunIdentity (worker-projection.ts) at start: a row takes the ledger's run and saved conversation only where it
// lacks them; a row already at that run with its own thread, a row at a later run, and a never-started record are left alone.
import { expect, it } from "vitest";
import { SubagentBook, type SubagentRecord } from "../../src/core/subagents";
import type { WorkerLedgerRecord } from "../../src/core/worker-core";
import { restoreRunIdentity } from "../../src/core/worker-projection";

const row = (execution?: SubagentRecord["execution"]): SubagentRecord =>
  ({ id: "w1", description: "Fixture", prompt: "Task", status: "stopped", background: true, startedAt: 0, steps: [], type: "agy-worker", ...(execution ? { execution } : {}) });
const ledger = (over: Partial<WorkerLedgerRecord>) => ({ id: "w1", run: 2, conversationId: "saved", ownerSessionId: "owner", ...over }) as WorkerLedgerRecord;

it("a row without the run takes the ledger's run and saved conversation", () => {
  const book = new SubagentBook([row({ run: 1, ownerSessionId: "owner", threadId: null, turnId: null })]);
  expect(restoreRunIdentity(book, ledger({}))).toBe(true);
  expect(book.get("w1")!.execution).toMatchObject({ run: 2, threadId: "saved", ownerSessionId: "owner", turnId: null });
});

it("a row already at that run with its own thread keeps it (and its turn)", () => {
  const book = new SubagentBook([row({ run: 2, ownerSessionId: "mine", threadId: "row-thread", turnId: "t1" })]);
  expect(restoreRunIdentity(book, ledger({ conversationId: "ledger-thread" }))).toBe(false);
  expect(book.get("w1")!.execution).toMatchObject({ run: 2, threadId: "row-thread", ownerSessionId: "mine", turnId: "t1" });
});

it("a row at that run without a thread takes the saved conversation and keeps its turn", () => {
  const book = new SubagentBook([row({ run: 2, ownerSessionId: "mine", threadId: null, turnId: "t1" })]);
  expect(restoreRunIdentity(book, ledger({}))).toBe(true);
  expect(book.get("w1")!.execution).toMatchObject({ run: 2, threadId: "saved", ownerSessionId: "mine", turnId: "t1" });
});

it("a never-started record (run 0) and a row at a later run are left as they are", () => {
  const fresh = new SubagentBook([row()]);
  expect(restoreRunIdentity(fresh, ledger({ run: 0 }))).toBe(false);
  expect(fresh.get("w1")!.execution).toBeUndefined();
  const later = new SubagentBook([row({ run: 3, ownerSessionId: "mine", threadId: null, turnId: null })]);
  expect(restoreRunIdentity(later, ledger({}))).toBe(false);
  expect(later.get("w1")!.execution).toMatchObject({ run: 3, threadId: null });
});
