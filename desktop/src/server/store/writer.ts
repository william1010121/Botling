// The single writer of server.db (protocol v1 §7.2, D41).
//
// - Group commit with no timer: when a command arrives and no commit is running or scheduled, a drain is scheduled
//   with `setImmediate`, i.e. right after the I/O callbacks of the current event-loop turn. A lone command therefore
//   commits at once, and every command that arrived in the same turn shares its transaction. The drain takes every
//   command already waiting, up to `maxBatch` (64), into one BEGIN IMMEDIATE … COMMIT and never waits for more.
//   `setImmediate` is a yield to the event loop, not a delay: nothing here calls setTimeout or setInterval.
//   (Not a microtask: a caller that awaits each command in a loop would then chain microtasks forever and starve
//   every I/O callback, the online backup's completion included.)
// - The commit in flight is the batch window: commands submitted while a batch runs (from a command, a hook, or I/O
//   that queued up while the synchronous commit blocked the event loop) wait in the queue, and the next drain takes
//   them all.
// - Each command runs inside its own SAVEPOINT; a command that throws rolls back to it and fails alone.
// - Every promise settles only after COMMIT returned, and, when the batch must be durable, after the flush (D75):
//   COMMIT runs with synchronous = NORMAL (connection.ts), so it survives a crash of this process but not a power loss.
//   A batch that wrote a durable table (the `durability` gate's mark: receipts, slots, the forward queue, origins,
//   effects, the roster…) is flushed before any of its promises settle, so nothing that says "stored" or "done" leaves
//   before it is on disk. Without a gate (tests that open their own connection) every batch counts as durable and no
//   extra flush runs. If COMMIT fails, every command of the batch is rejected with StoreCommitError and nothing of the
//   batch is kept; if the flush fails, the batch is committed but not known to be on disk, so every command of it is
//   rejected too (no acknowledgement without the flush), and the gate owes a flush: every later batch is flushed before
//   it settles until a flush succeeds, since one may answer from those commits (a re-send finds its receipt, which
//   writes nothing) and that answer must not leave before they are on disk.
import type { DurabilityGate } from "./connection";
import type { Db } from "./sqlite";
import { runWriterDrain } from "./writer-drain";

export interface CommandContext {
  /** 1-based number of the transaction this command runs in. */
  batch: number;
  /** 0-based position of the command inside that transaction. */
  index: number;
  /**
   * D75: flush this batch before it settles, although it may write no durable table. For a command whose caller acts
   * outside the store on its result (deletes a file the rows it replaced named): the act must never outlive the commit.
   * The writer always gives it; a caller that runs a command itself may leave it out.
   */
  durable?: () => void;
}

/** A command must be synchronous: it runs inside the transaction and its effects are what commits. */
export type Command<T> = (db: Db, context: CommandContext) => T;

export type WriterLabel = "prune:scan" | "prune:evict" | "prune:receipts" | "prune:vacuum" | "botstore:save" | "tap";

export interface BatchInfo {
  batch: number;
  size: number;
  failed: number;
  committed: boolean;
  /** The batch is on disk when its promises settle (it was flushed, or there is no gate and every commit counts). */
  durable: boolean;
  /** Milliseconds from BEGIN to the end of COMMIT, the flush included. */
  ms: number;
  /** Milliseconds of the flush alone (0: none ran). */
  flushMs: number;
  queueWaitMs: number;
  sqlMs: number;
  commitMs: number;
  labels: WriterLabel[];
}

export interface WriterOptions {
  maxBatch?: number;
  /** Called after each transaction ends (committed or not), before the promises settle. */
  onBatch?: (info: BatchInfo) => void;
  /** Test seam: runs after the last command of a batch, before COMMIT. */
  beforeCommit?: (batch: number) => void;
  /**
   * D75: which batches must be flushed, and the flush (connection.ts `durabilityGate`). Absent: the connection's own
   * synchronous setting decides, and every batch is reported durable.
   */
  durability?: DurabilityGate;
}

export class StoreCommitError extends Error {
  constructor(readonly cause: unknown) {
    let detail = "unknown cause";
    try { detail = cause instanceof Error ? cause.message : String(cause); }
    catch { /* formatting a thrown value must never strand the batch */ }
    super(`server.db: commit failed: ${detail}`);
    this.name = "StoreCommitError";
  }
}

export class WriterClosedError extends Error {
  constructor() { super("server.db writer is closed"); this.name = "WriterClosedError"; }
}

interface Pending {
  queuedAt: number;
  label?: WriterLabel;
  run: Command<unknown>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

export const MAX_BATCH = 64;

export class Writer {
  private readonly queue: Pending[] = [];
  private readonly maxBatch: number;
  private draining: Promise<void> | undefined;
  private running = false;
  private closed = false;
  private batches = 0;

  constructor(
    private readonly db: Db,
    private readonly options: WriterOptions = {},
    private readonly runDrain = runWriterDrain,
  ) {
    this.maxBatch = Math.max(1, Math.min(options.maxBatch ?? MAX_BATCH, MAX_BATCH));
  }

  get queued(): number { return this.queue.length; }
  get committing(): boolean { return this.running; }
  get batchCount(): number { return this.batches; }

  submit<T>(run: Command<T>, label?: WriterLabel): Promise<T> {
    if (this.closed) return Promise.reject(new WriterClosedError());
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ run, label, queuedAt: performance.now(), resolve: resolve as (value: unknown) => void, reject });
      if (!this.draining) this.startDrain();
    });
  }

  /** Resolves once the queue is empty and no batch is running. */
  idle(): Promise<void> {
    return this.draining ?? Promise.resolve();
  }

  /** Refuses new commands and resolves after everything already submitted has settled. */
  close(): Promise<void> {
    this.closed = true;
    return this.idle();
  }

  private startDrain(): void {
    let finish!: () => void;
    this.draining = new Promise<void>((resolve) => { finish = resolve; });
    void this.drain(finish);
  }

  private async drain(finish: () => void): Promise<void> {
    try {
      // A receipt can enqueue more work before the previous fiber finishes.
      while (this.queue.length > 0) await this.runDrain(() => this.drainBatch());
    } catch (error) {
      // A failed driver cannot be restarted with an uncertain queue.
      this.closed = true;
      for (const pending of this.queue.splice(0)) pending.reject(error);
    } finally {
      this.draining = undefined;
      finish();
    }
  }

  private drainBatch(): boolean {
    this.running = true;
    const batch = this.queue.splice(0, this.maxBatch);
    const number = ++this.batches;
    const outcomes: Array<{ ok: true; value: unknown } | { ok: false; error: unknown }> = [];
    const started = performance.now();
    let commitError: { cause: unknown } | undefined;
    let committed = false;
    let durable = false;
    let flushMs = 0;
    let commitMs = 0;
    let sqlMs: number | undefined;
    const gate = this.options.durability;
    try {
      gate?.clear();
      this.db.exec("BEGIN IMMEDIATE");
      const markDurable = () => gate?.mark();
      batch.forEach((pending, index) => outcomes.push(this.runOne(pending, { batch: number, index, durable: markDurable })));
      this.options.beforeCommit?.(number);
      const commitStarted = performance.now();
      sqlMs = commitStarted - started;
      try { this.db.exec("COMMIT"); } finally { commitMs = performance.now() - commitStarted; }
      committed = true;
      if (!gate) durable = true;
      else if (gate.marked()) {
        const flushStarted = performance.now();
        try { gate.flush(); } finally { flushMs = performance.now() - flushStarted; }
        durable = true;
      }
    } catch (error) {
      commitError = { cause: error };
      try { if (this.db.inTransaction) this.db.exec("ROLLBACK"); } catch { /* the connection reports its own state */ }
    }
    const failed = commitError ? batch.length : outcomes.filter((outcome) => !outcome.ok).length;
    try {
      const ms = performance.now() - started;
      this.options.onBatch?.({
        batch: number, size: batch.length, failed, committed, durable, ms, flushMs, commitMs, sqlMs: sqlMs ?? ms,
        queueWaitMs: started - batch[0]!.queuedAt,
        labels: [...new Set(batch.flatMap(pending => pending.label ? [pending.label] : []))],
      });
    } catch { /* an observer must not break acknowledgements */ }
    this.running = false;
    batch.forEach((pending, index) => {
      if (commitError) return pending.reject(new StoreCommitError(commitError.cause));
      const outcome = outcomes[index];
      if (outcome.ok) pending.resolve(outcome.value);
      else pending.reject(outcome.error);
    });
    return this.queue.length > 0;
  }

  private runOne(pending: Pending, context: CommandContext): { ok: true; value: unknown } | { ok: false; error: unknown } {
    this.db.exec("SAVEPOINT cmd");
    try {
      const value = pending.run(this.db, context);
      if (value && typeof (value as PromiseLike<unknown>).then === "function") {
        (value as Promise<unknown>).then(undefined, () => {}); // never left unhandled
        throw new TypeError("a server.db command must be synchronous (it returned a promise)");
      }
      if (!this.db.inTransaction) throw new StoreCommitError(new Error("a command ended the transaction"));
      this.db.exec("RELEASE cmd");
      return { ok: true, value };
    } catch (error) {
      // A command that ended the transaction itself breaks the batch: rethrow so the whole batch fails.
      if (!this.db.inTransaction) throw error;
      this.db.exec("ROLLBACK TO cmd");
      this.db.exec("RELEASE cmd");
      return { ok: false, error };
    }
  }
}
