import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { fromPromise } from "../../core/effect/from-promise";
import { runPromise } from "../../core/effect/runtime";
import { takeBackup, takePreMigrationBackup } from "./backup";
import { runStartupVacuum } from "./compaction";
import { BOOT_KEY, commitFlushed, durabilityGate, externalDiskNote, lostTail, machineBootId, OPEN_KEY, openReaderDb, openWriterDb } from "./connection";
import type { OpenStoreOptions, ServerStore } from "./index";
import { migrate, MIGRATIONS, schemaVersion, SchemaTooNewError, type Migration } from "./schema";
import type { Db } from "./sqlite";
import { Writer } from "./writer";
import { runWriterDrain } from "./writer-drain";

export class StoreOpenError extends Schema.TaggedError<StoreOpenError>()("StoreOpenError", {
  cause: Schema.Defect(),
}) {
  override get message(): string { return "Could not open server.db."; }
}

const openError = (cause: unknown) => new StoreOpenError({ cause });

function readMeta(db: Db, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? String(row.value) : undefined;
}

const backupBeforeMigration = Effect.fn("ServerStore.backupBeforeMigration")(function* (
  db: Db, backupsDir: string, existed: boolean, migrations: readonly Migration[], options: OpenStoreOptions,
) {
  const known = migrations.length ? migrations[migrations.length - 1].version : 0;
  const from = yield* Effect.try({ try: () => {
    const from = schemaVersion(db);
    if (from > known) throw new SchemaTooNewError(from, known);
    // Compact before the pre-migration backup so it copies the small file.
    if (existed && from > 0 && options.compaction !== false) runStartupVacuum(db, options.compaction ?? {});
    return from;
  }, catch: openError });
  if (existed && from > 0 && from < known) {
    // Finish the online backup before migration or releasing the writer connection.
    const backup = Effect.uninterruptible(fromPromise(() => takePreMigrationBackup(db.path, backupsDir, {
      maxFullBytes: options.preMigrationFullCopyMaxBytes,
    }), openError));
    if (migrations.some((migration) => migration.version > from && !migration.deferOnBackupFailure)) {
      yield* backup;
    } else {
      const ready = yield* backup.pipe(
        Effect.as(true),
        Effect.catch(() => Effect.as(Effect.logWarning("Could not back up server.db. Optional migrations were deferred."), false)),
      );
      if (!ready) return false;
    }
  }
  return true;
});

function initialize(db: Db, dataDir: string, migrations: readonly Migration[] | null, options: OpenStoreOptions) {
  const migrated = migrations === null ? [] : migrate(db, migrations);
  const durability = durabilityGate(db);
  const current = options.bootId === undefined ? machineBootId() : options.bootId;
  const hasMeta = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get());
  const diskNote = externalDiskNote(dataDir);
  // An external disk can lose power while this machine stays up. Treat its boot as unknown.
  const external = options.externalDisk ?? diskNote !== null;
  const lost = hasMeta && lostTail({ open: readMeta(db, OPEN_KEY), boot: readMeta(db, BOOT_KEY) }, external ? null : current);
  if (hasMeta) {
    const put = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    // D75: flush the migrations, the tail repair (when needed), and this run's markers together.
    commitFlushed(db, () => {
      if (lost) options.onLostTail?.(db);
      put.run(OPEN_KEY, "1");
      put.run(BOOT_KEY, current ?? "");
    });
  }
  return { migrated, diskNote, lost, writer: new Writer(db, { ...options, durability }, runWriterDrain) };
}

const acquireStore = Effect.fn("ServerStore.open")(function* (dataDir: string, options: OpenStoreOptions = {}) {
  const file = join(dataDir, "server.db");
  const backupsDir = join(dataDir, "backups");
  const existed = yield* Effect.try({ try: () => {
    mkdirSync(dataDir, { recursive: true });
    return existsSync(file);
  }, catch: openError });
  const db = yield* Effect.acquireRelease(
    Effect.try({ try: () => openWriterDb(file), catch: openError }),
    (db) => Effect.sync(() => db.close()),
  );
  const migrations = options.migrations ?? MIGRATIONS;
  const ready = yield* backupBeforeMigration(db, backupsDir, existed, migrations, options);
  const { migrated, diskNote, lost, writer } = yield* Effect.acquireRelease(
    Effect.try({ try: () => initialize(db, dataDir, ready ? migrations : null, options), catch: openError }),
    ({ writer }) => Effect.gen(function* () {
      yield* Effect.promise(() => writer.close());
      // D75: this FULL commit covers all the drained writes. On failure keep the conservative boot check.
      yield* Effect.sync(() => {
        try { commitFlushed(db, () => { db.prepare("UPDATE meta SET value = '0' WHERE key = ?").run(OPEN_KEY); }); }
        catch { /* a later boot will reset readers */ }
      });
    }),
  );
  return {
    dataDir,
    file,
    backupsDir,
    writer,
    migrated,
    diskNote,
    lostTail: lost,
    submit: (command) => writer.submit(command),
    meta: (key) => readMeta(db, key),
    openReader: () => openReaderDb(file),
    backup: (kind = "manual") => takeBackup(file, backupsDir, kind),
  } satisfies Omit<ServerStore, "close">;
});

function acquireIn(scope: Scope.Closeable, dataDir: string, options: OpenStoreOptions) {
  return Scope.provide(acquireStore(dataDir, options), scope).pipe(
    Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void),
  );
}

/** Own the writer in the caller's scope and release a partial open even if the caller handles its failure. */
export const openServerStoreScoped = Effect.fn("ServerStore.openScoped")(function* (dataDir: string, options: OpenStoreOptions = {}) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  return yield* acquireIn(scope, dataDir, options);
});

export async function openStorePromise(dataDir: string, options: OpenStoreOptions): Promise<ServerStore> {
  const { scope, store } = await runPromise(Effect.gen(function* () {
    const scope = yield* Scope.make();
    const store = yield* acquireIn(scope, dataDir, options).pipe(Effect.mapError((error) => error.cause));
    return { scope, store };
  }));
  let closing: Promise<void> | undefined;
  let closed = false;
  return {
    ...store,
    close() {
      // Close admission in this turn, before running the asynchronous finalizers.
      if (closing) return closing;
      if (closed) return Promise.resolve();
      closed = true;
      void store.writer.close();
      closing = runPromise(Scope.close(scope, Exit.void)).finally(() => { closing = undefined; });
      return closing;
    },
  };
}
