// Startup recovery and a turn the engine begins before it (2026-12-15 stuck bubble): after an app restart the core's
// restart continuation began the bot's turn while the core was made; recovery, which runs once the intent runtime starts,
// found that turn's fresh `started` row and wrote `turn.interrupted` for it. The turn ran on, and its real `turn.finished`
// was then dropped by the tap (its row was already ended), so the window kept the turn's live bubble open for good.
// Recovery interrupts only the turns a dead process left; a turn this process began is ended by its own finish.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IntentRuntime } from "../../src/server/intents";
import { openServerStore, type ServerStore } from "../../src/server/store";
import { FakeTurnEngine } from "../fixtures/fake-turn-engine";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serverStore(): Promise<ServerStore> {
  const dir = mkdtempSync(join(tmpdir(), "botling-recovery-live-"));
  const store = await openServerStore(dir);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  return store;
}

function life(store: ServerStore) {
  const engine = new FakeTurnEngine({ bots: ["MAIN"], chunks: ["a"], hold: true });
  const runtime = new IntentRuntime({ store, engine });
  cleanups.push(() => { runtime.close(); engine.close(); });
  return { engine, runtime };
}

const read = <T>(store: ServerStore, run: (db: ReturnType<ServerStore["openReader"]>) => T): T => {
  const db = store.openReader();
  try { return run(db); } finally { db.close(); }
};
const ends = (store: ServerStore, turnId: string) => read(store, (db) => db.prepare(
  "SELECT kind FROM entries WHERE kind IN ('turn.finished', 'turn.interrupted') AND json_extract(body, '$.turnId') = ? ORDER BY seq",
).all(turnId).map((row) => String(row.kind)));
const rowState = (store: ServerStore, turnId: string) => read(store, (db) => String(db.prepare("SELECT state FROM effects WHERE turnId = ?").get(turnId)?.state));

describe("startup recovery and a turn begun in this process", () => {
  it("interrupts the dead process's turn, leaves the live one to end with its own turn.finished", async () => {
    const store = await serverStore();
    // The process before the restart: a turn it began never ended (it was killed).
    const before = life(store);
    await before.runtime.start();
    before.engine.coreTurn("MAIN", "t-old");
    await before.runtime.scope.submit(() => undefined);
    expect(rowState(store, "t-old")).toBe("started");
    before.runtime.close();

    // The restarted process: the core begins its restart continuation while it is made, before recovery runs.
    const after = life(store);
    after.engine.coreTurn("MAIN", "t-continued");
    const report = await after.runtime.start();
    expect(report.interrupted).toEqual(["MAIN/t-old"]);
    expect(ends(store, "t-old")).toEqual(["turn.interrupted"]);
    expect(ends(store, "t-continued")).toEqual([]);
    expect(rowState(store, "t-continued")).toBe("started");
    // Its live checkpoint stays too: a reconnecting window's snap shows its text, and a later crash interrupts it with it.
    expect(read(store, (db) => db.prepare("SELECT liveTurnId, liveAt FROM bots WHERE botId = 'MAIN'").get()))
      .toMatchObject({ liveTurnId: "t-continued", liveAt: expect.any(Number) });

    // The continuation finishes: its finish is in the log (the window closes the turn's bubble on it).
    after.engine.finish("t-continued", "done");
    await after.runtime.scope.submit(() => undefined);
    expect(ends(store, "t-continued")).toEqual(["turn.finished"]);
    expect(rowState(store, "t-continued")).toBe("finished");
    expect(read(store, (db) => db.prepare("SELECT liveTurnId FROM bots WHERE botId = 'MAIN'").get()?.liveTurnId ?? null)).toBeNull();
  });
});
