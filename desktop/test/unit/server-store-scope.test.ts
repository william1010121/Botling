import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { expect, it, vi } from "vitest";
import { MIGRATIONS, OPEN_KEY, openReaderDb, openServerStore, StoreCommitError, Writer, WriterClosedError, type Db, type Migration } from "../../src/server/store";
import * as backup from "../../src/server/store/backup";
import * as connection from "../../src/server/store/connection";
import { openServerStoreScoped, StoreOpenError } from "../../src/server/store/lifecycle";
import { schemaVersion } from "../../src/server/store/schema";
import * as sqlite from "../../src/server/store/sqlite";
import { deferred } from "../kernel-driver";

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
        const openWhileDraining = store.submit((db) => {
          write(db, "first");
          return db.prepare("SELECT value FROM meta WHERE key = ?").get(OPEN_KEY)?.value;
        });
        const second = store.submit((db) => write(db, "second"));
        const closing = store.close();
        const concurrent = store.close().then(() => {
          expect(persisted(dir, OPEN_KEY)).toBe("0");
          expect(persisted(dir, "second")).toBe("kept");
        });
        await expect(store.submit((db) => write(db, "late"))).rejects.toBeInstanceOf(WriterClosedError);
        const [marker] = await Promise.all([openWhileDraining, second, closing, concurrent]);
        expect(marker).toBe("1");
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
  const db = sqlite.openDb(":memory:");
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

it("finishes an in-flight migration backup before closing the interrupted writer", async () => {
  for (let run = 0; run < 10; run++) {
    await withDirectory(async (dir) => {
      const oldMigrations = MIGRATIONS.slice(0, 1);
      const seed = await openServerStore(dir, { migrations: oldMigrations });
      await seed.submit((db) => write(db, "before-upgrade"));
      await seed.close();

      const copyStarted = deferred();
      const releaseCopy = deferred();
      const controller = new AbortController();
      let backupDone: Promise<string> | undefined;
      let backupFile: string | undefined;
      let backupAtClose: string | undefined;
      let writerDb: Db | undefined;
      const copy = sqlite.backupDb;
      const openWriter = connection.openWriterDb;
      const preMigrationBackup = backup.takePreMigrationBackup;
      const copySpy = vi.spyOn(sqlite, "backupDb").mockImplementation(async (...args) => {
        copyStarted.resolve();
        await releaseCopy.promise;
        return copy(...args);
      });
      const backupSpy = vi.spyOn(backup, "takePreMigrationBackup").mockImplementation((...args) => {
        backupDone = preMigrationBackup(...args).then((file) => {
          backupFile = file;
          return file;
        });
        return backupDone;
      });
      const writerSpy = vi.spyOn(connection, "openWriterDb").mockImplementation((file) => {
        const db = openWriter(file);
        writerDb = db;
        const close = db.close.bind(db);
        db.close = () => {
          backupAtClose = backupFile;
          close();
        };
        return db;
      });
      const opening = Effect.runPromiseExit(Effect.scoped(openServerStoreScoped(dir)), { signal: controller.signal });
      try {
        await Promise.race([copyStarted.promise, opening.then(() => { throw new Error("open ended before backup"); })]);
        controller.abort();
        releaseCopy.resolve();
        const exit = await opening;
        expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
        expect(writerDb?.isOpen).toBe(false);
        const file = await backupDone;
        expect(file).toBeDefined();
        expect(backupAtClose).toBe(file);
        const copyDb = openReaderDb(file!);
        try {
          expect(copyDb.pragma("integrity_check")).toBe("ok");
          expect(schemaVersion(copyDb)).toBe(1);
          expect(copyDb.prepare("SELECT value FROM meta WHERE key = 'before-upgrade'").get()?.value).toBe("kept");
        } finally {
          copyDb.close();
        }
      } finally {
        releaseCopy.resolve();
        await Promise.allSettled([opening, backupDone]);
        writerSpy.mockRestore();
        backupSpy.mockRestore();
        copySpy.mockRestore();
      }
    });
  }
});

it("closes SQLite successfully when the clean marker cannot be written", async () => {
  await withDirectory(async (dir) => {
    const store = await openServerStore(dir);
    const db = await store.submit((db) => {
      db.exec(`CREATE TEMP TRIGGER refuse_close_marker
        BEFORE UPDATE ON meta WHEN NEW.key = '${OPEN_KEY}' AND NEW.value = '0'
        BEGIN SELECT RAISE(ABORT, 'close marker blocked'); END`);
      return db;
    });
    await expect(store.close()).resolves.toBeUndefined();
    expect(db.isOpen).toBe(false);
    expect(persisted(dir, OPEN_KEY)).toBe("1");
  });
});

it("shares an in-flight close failure and resolves repeat closes once settled", async () => {
  await withDirectory(async (dir) => {
    const store = await openServerStore(dir);
    const db = await store.submit((db) => db);
    const close = db.close.bind(db);
    const failure = new Error("close failed");
    const spy = vi.spyOn(db, "close").mockImplementation(() => {
      close();
      throw failure;
    });
    try {
      const closing = store.close();
      const concurrent = store.close();
      const results = await Promise.allSettled([closing, concurrent]);
      expect(results).toEqual([
        { status: "rejected", reason: failure },
        { status: "rejected", reason: failure },
      ]);
      await expect(store.close()).resolves.toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      if (db.isOpen) db.close();
    }
  });
});

it("joins the current drain before starting another one for a new submission", async () => {
  const db = sqlite.openDb(":memory:");
  const finishFirst = deferred();
  let starts = 0;
  const writer = new Writer(db, {}, async (runBatch) => {
    const first = ++starts === 1;
    runBatch();
    if (first) await finishFirst.promise;
  });
  try {
    await writer.submit(() => "first");
    const second = writer.submit(() => "second");
    const closing = writer.close();
    expect(starts).toBe(1);
    finishFirst.resolve();
    await closing;
    await expect(second).resolves.toBe("second");
    expect(starts).toBe(2);
  } finally {
    finishFirst.resolve();
    await writer.close();
    db.close();
  }
});
