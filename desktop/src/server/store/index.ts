// server.db for `botlingd` (protocol v1 §7).
import { type BackupKind } from "./backup";
import { type CompactionOptions } from "./compaction";
import { type Migration } from "./schema";
import type { Db } from "./sqlite";
import { type Command, type Writer, type WriterOptions, type WriterLabel } from "./writer";

export { BACKUP_AT_KEY, backupFile, CONVERSATIONS_ONLY_KEY, isConversationsBackup, KEEP, listBackups, newestBackup, PRE_MIGRATION_FULL_COPY_MAX_BYTES, serverDbBytes, stampTime, takeBackup, takePreMigrationBackup, type BackupKind } from "./backup";
export { PRUNED_KEY, PRUNE_DELAY_MS, pruneInBackground, runStartupVacuum, startBackgroundPrune, VACUUMED_KEY, type BackgroundPrune, type CompactionOptions, type PruneDeps, type PruneReport, type VacuumReport } from "./compaction";
export { BOOT_KEY, DURABLE_TABLES, durabilityGate, externalDiskNote, lostTail, machineBootId, OPEN_KEY, openReaderDb, openWriterDb, SYNCED_KEY, WRITER_PRAGMAS, type DurabilityGate } from "./connection";
export { LATEST_SCHEMA_VERSION, migrate, MIGRATIONS, schemaVersion, SchemaTooNewError, type Migration } from "./schema";
export type { Db, SqlRow, SqlValue, Statement } from "./sqlite";
export { MAX_BATCH, StoreCommitError, Writer, WriterClosedError, type BatchInfo, type WriterLabel, type Command, type CommandContext, type WriterOptions } from "./writer";

export interface OpenStoreOptions extends WriterOptions {
  /** Defaults to the released migrations; tests pass their own list. */
  migrations?: readonly Migration[];
  /** Tests: the size above which the backup before a migration is conversations-only (default PRE_MIGRATION_FULL_COPY_MAX_BYTES). */
  preMigrationFullCopyMaxBytes?: number;
  /** The one-time VACUUM (after the background prune, compaction.ts) of an oversized old file; `false` turns it off. */
  compaction?: CompactionOptions | false;
  /**
   * D75: the previous run did not close and the machine booted since, so its last unflushed commits may be gone while
   * readers (front ends, peers) saw them. Runs inside the flushed transaction that opens the store, before anything is
   * served; botlingd retires every own stream there (a rewind, §7.6: readers get `reset` + `snap`).
   */
  onLostTail?: (db: Db) => void;
  /** Tests: this machine's boot id (default `machineBootId()`; null = unknown). */
  bootId?: string | null;
  /** Tests: the data folder is on an external disk (default: `externalDiskNote`, a folder under /Volumes on macOS). */
  externalDisk?: boolean;
}

export interface ServerStore {
  readonly dataDir: string;
  readonly file: string;
  readonly backupsDir: string;
  readonly writer: Writer;
  /** Migrations applied by this open (empty when the file was current). */
  readonly migrated: number[];
  /** D43 Doctor note, or null when the data folder is on the internal disk. */
  readonly diskNote: string | null;
  /** D75: this open found that the previous run may have lost its last commits (and ran `onLostTail`). */
  readonly lostTail: boolean;
  submit<T>(command: Command<T>, label?: WriterLabel): Promise<T>;
  meta(key: string): string | undefined;
  openReader(): Db;
  backup(kind?: BackupKind): Promise<string>;
  close(): Promise<void>;
}

export async function openServerStore(dataDir: string, options: OpenStoreOptions = {}): Promise<ServerStore> {
  const { openStorePromise } = await import("./lifecycle");
  return openStorePromise(dataDir, options);
}
