import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { expect, it } from "vitest";
import { OPEN_KEY, openReaderDb, openServerStore, StoreCommitError, Writer, WriterClosedError, type Db, type Migration } from "../../src/server/store";
import { openServerStoreScoped, StoreOpenError } from "../../src/server/store/lifecycle";
import { openDb } from "../../src/server/store/sqlite";

async function withDirectory(run: (path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "botling-store-scope-"));
  try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const write = (db: Db, key: string) => {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, 'kept')").run(key);
};

function persisted(dir: string, key: string) {
  const db = openReaderDb(join(dir, "server.db"));
  try { return db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value; }
  finally { db.close(); }
}

it("closes the writer on scope failure after draining the writes already admitted", async () => {
  await withDirectory(async (dir) => {
    const stopped = new Error("caller stopped");
    let writer: Writer | undefined;
    let connection: Db | undefined;
    const exit = await Effect.runPromiseExit(Effect.scoped(Effect.gen(function* () {
      const store = yield* openServerStoreScoped(dir);
      writer = store.writer;
      void store.submit((db) => {
        connection = db;
        write(db, "during-scope");
      });
      return yield* Effect.fail(stopped);
    })));
    expect(exit).toEqual(Exit.fail(stopped));
    expect(connection?.isOpen).toBe(false);
    expect(persisted(dir, "during-scope")).toBe("kept");
    expect(persisted(dir, OPEN_KEY)).toBe("0");
    await expect(writer!.submit((db) => write(db, "late"))).rejects.toBeInstanceOf(WriterClosedError);
  });
});

it("closes a partially opened database before returning a handled open failure", async () => {
  await withDirectory(async (dir) => {
    let connection: Db | undefined;
    const broken = new Error("migration failed");
    const migration: Migration = { version: 1, description: "fails", up(db) { connection = db; throw broken; } };
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const result = yield* Effect.flip(openServerStoreScoped(dir, { migrations: [migration] }));
      expect(result).toBeInstanceOf(StoreOpenError);
      expect(result.cause).toBe(broken);
      expect(connection?.isOpen).toBe(false);
    })));
  });
});

it("refuses new writes synchronously and makes every closer wait through the last batch and clean marker", async () => {
  // Repeat the event-loop ordering check in this Linux test run.
  for (let run = 0; run < 10; run++) {
    await withDirectory(async (dir) => {
      const order: Array<number | string> = [];
      const store = await openServerStore(dir, {
        maxBatch: 1,
        onBatch: ({ batch }) => {
          order.push(batch);
          if (batch === 1) setImmediate(() => { order.push("between"); });
        },
      });
      try {
        const writes = [store.submit((db) => write(db, "first")), store.submit((db) => write(db, "second"))];
        const closing = store.close();
        const concurrent = store.close().then(() => {
          expect(persisted(dir, OPEN_KEY)).toBe("0");
          expect(persisted(dir, "second")).toBe("kept");
        });
        await expect(store.submit((db) => write(db, "late"))).rejects.toBeInstanceOf(WriterClosedError);
        await Promise.all([closing, concurrent, ...writes]);
        expect(order).toEqual([1, "between", 2]);
      } finally {
        await store.close();
      }
    });
  }
});

it.each(["queued", "committed"] as const)("interrupts a %s write's waiter without rerunning the command", async (when) => {
  await withDirectory(async (dir) => {
    const controller = new AbortController();
    let calls = 0;
    let flushed = false;
    const store = await openServerStore(dir, {
      onBatch: ({ committed, durable }) => {
        flushed = committed && durable;
        if (when === "committed") controller.abort();
      },
    });
    try {
      const started = Effect.promise(() => {
        const submitted = store.submit((db) => {
          calls++;
          write(db, "detached");
        });
        if (when === "queued") controller.abort();
        return submitted;
      });
      const exit = await Effect.runPromiseExit(started, { signal: controller.signal });
      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
      await store.close();
      expect(calls).toBe(1);
      expect(flushed).toBe(true);
      expect(persisted(dir, "detached")).toBe("kept");
    } finally {
      await store.close();
    }
  });
});

it.each([
  { label: "a falsy failure", cause: undefined },
  { label: "a failure without string conversion", cause: Object.create(null) as object },
])("rejects the batch and rolls back on $label", async ({ cause }) => {
  await withDirectory(async (dir) => {
    const store = await openServerStore(dir, {
      beforeCommit: (batch) => { if (batch === 1) throw cause; },
    });
    try {
      const results = await Promise.allSettled([
        store.submit((db) => write(db, "rolled-back")),
        store.submit((db) => write(db, "also-rolled-back")),
      ]);
      expect(results).toEqual([
        { status: "rejected", reason: expect.any(StoreCommitError) },
        { status: "rejected", reason: expect.any(StoreCommitError) },
      ]);
      expect(store.meta("rolled-back")).toBeUndefined();
      expect(store.meta("also-rolled-back")).toBeUndefined();
      await store.submit((db) => write(db, "next-batch"));
      expect(store.meta("next-batch")).toBe("kept");
    } finally {
      await store.close();
    }
  });
});

it.each(["throws", "rejects"] as const)("refuses later writes after its drain driver %s", async (mode) => {
  const db = openDb(":memory:");
  const failure = new Error("driver failed");
  let attempts = 0;
  let writes = 0;
  const writer = new Writer(db, {}, () => {
    attempts++;
    if (mode === "throws") throw failure;
    return Promise.reject(failure);
  });
  const command = () => { writes++; };
  try {
    const submitted = writer.submit(command);
    const pending = mode === "rejects" ? writer.submit(command) : undefined;
    await expect(submitted).rejects.toBe(failure);
    if (pending) await expect(pending).rejects.toBe(failure);
    await expect(writer.submit(command)).rejects.toBeInstanceOf(WriterClosedError);
    await writer.close();
    expect(attempts).toBe(1);
    expect(writes).toBe(0);
  } finally {
    db.close();
  }
});
