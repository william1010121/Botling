// Apply at the owner: exactly-once intent, FIFO per origin incarnation (protocol v1 §11.3, D12, D49, D50).
//
// Every decision is taken inside one writer transaction (server/store/writer.ts), reading `slots.next`, receipts and
// cancels there, so nothing about a slot is ever "pending or uncertain" after a crash: the store is the whole state.
// The only memory is the held-ahead buffer: copies of slots above `next`, at most 64 per queue, kept so that a slot
// that arrives before its predecessor applies as soon as the gap closes. Losing it (a restart) costs nothing but a
// re-send: a held copy is re-run through the same checks, never trusted.
//
//   on cmd with slot n, floor f, inc i, hash h:
//     i ≠ my srv: logId                 → cmd.retry{slot, inc}; no receipt, no outcome (D49)
//     command on foreign srv:          → refused{invalid}, seq null, queue unchanged
//     f > next                          → cmd.skipped{from: next, to: f-1}; next = f; audit
//     n < next, receipt(n).hash = h     → the stored outcome again (a skipped slot matches any hash)
//     n < next, otherwise               → refused{slot conflict}, seq null, nothing stored; audit
//     n > next                          → hold (≤ 64 per queue) and wait
//     n ∈ cancels                       → cmd.cancelled
//     carries `via` (a plugin's)        → cmd.refused{grant} unless device scope ∩ the grant at via.codeHash allows (M5-15)
//     origin invalid / scope forbids    → cmd.refused{scope | origin}
//     remaining target or basis fails  → cmd.refused{invalid | changed} (§11.5)
//     apply throws SlotRefusal          → cmd.refused{reason} (the apply's writes rolled back)
//     else                              → the apply's intent entries + cmd.applied{slot, result}
//   then receipt(n, h, outcome), next = n + 1, commit, cmd.result{slot, outcome, logId, seq}, held slots in turn.
//   on cancel(n): n < next → "too late" with the stored outcome; n's legacy handler began → wait for its outcome, then
//   "too late" with it; else n joins cancels (committed). Either way the canceller gets one answer (D59,
//   `cancelAnswer`): the stored `cmd.result`, or `cancel.noted` once committed.
//
// Begun (legacy apply): a legacy command's handler runs before the transaction that stores its outcome, so the slot is
// marked begun (in memory) in the same transaction that admits it. While it is marked, a cancel never joins `cancels`:
// the handler's effect may already have happened, so the cancel is too late and waits for the real outcome. The mark
// stays until the slot's outcome is committed. Replay-protected handlers also keep a durable reservation when the
// in-memory mark is gone (a failed receipt or a restart). A cancel then settles the slot as outcome unknown.
//
// Order (D58): a slot is decided only when it is exactly `next`, so within a queue outcomes commit in slot order; a
// held copy is re-run only by `pump`, in slot order, after its predecessor moved `next`. The only way past a slot that
// never arrived is a floor above `next` (cmd.skipped): the origin computes floor as its smallest unresolved slot, so a
// floor above `next` names slots the origin already holds an outcome for (seen before a rewind or restore), never one
// it still wants. A session delivers one queue's copies in send order (the session core chains them), so a gap or a
// copy dropped from the held buffer means the session broke FIFO: that session is ended and the origin re-sends.
import type { Command } from "../../contract";
import { queueKey, Scope, type CmdBody, type Cursor, type LogId, type MessageOf, type Outcome, type Slot, type Via } from "../../protocol";
import { PluginRow } from "../../protocol/table-rows";
import { serverName } from "../botlingd-config";
import { serverStreamOf } from "../effects/log-ops";
import { ownTableStream, readRowBody } from "../replica/tables";
import type { Command as StoreCommand, CommandContext, Db } from "../store";
import { checkBasis, checkTarget, dbBasisReader, localOnly, type TargetRefusal } from "./basis";
import { grantAllows, pluginCommandNeedsGrant } from "./grant-check";
import { cmdHash } from "./hash";
import { keepResult } from "./kept-results";
import { evictLegacyReservations, insertLegacyReservation, legacyReservation, legacyReservationsFull, oldestLegacyReservations, LEGACY_OUTCOME_UNKNOWN } from "./legacy-reservations";
import { addCancel, findReceipt, isCancelled, readAckedFloor, readNext, removeCancel, writeAckedFloor, writeNext, writeReceipt, writeSkip, type QueueRef } from "./tables";
import { SlotRefusal, type ApplyFn, type Audit, type Authorize, type BasisReader, type SlotLog } from "./types";

export type CmdResultMessage = MessageOf<"cmd.result">;
export type CmdRetryMessage = MessageOf<"cmd.retry">;
export type SlotReply = CmdResultMessage | CmdRetryMessage;
/** Where the messages about one copy of a command go (the session that sent it). */
export type ReplySink = (message: SlotReply) => void;

/** What every `receive` caller passes: the scope its accepting server stated (never optional), and where replies go. */
export interface ReceiveOptions { scope: Scope; reply?: ReplySink }

/**
 * The scope the caller stated, or a TypeError (fail closed, L-009). The envelope's own `body.scope` is never read:
 * a frame can say `local` or `admin`, and a caller that forgot to state a scope must not inherit the frame's.
 */
export function requiredSlotScope(options: { scope?: unknown } | undefined, who: string): Scope {
  const parsed = Scope.safeParse(options?.scope);
  if (!parsed.success) throw new TypeError(`${who}: a command needs the scope its accepting server stated`);
  return parsed.data;
}

/** Held-ahead slots kept per (origin, originEpoch, target) (§11.3, §20). */
export const HELD_LIMIT = 64;
/** Refusal detail for a slot below ackedFloor whose receipt was already pruned (not slot conflict, so never re-run). */
export const PRUNED_SLOT_DETAIL = "The slot was already acknowledged and its receipt was pruned.";
const DETAIL_LIMIT = 2_000;

/** One command copy as the owner checks it. `scope` is the one the accepting server stated (§11.1). */
export interface SlotInput {
  slot: Slot;
  floor: number;
  inc: LogId;
  cmd: Command;
  scope: Scope;
  basis?: Cursor;
  /** The plugin the command came from (N1): checked against this owner's grant for `codeHash` (M5-15). */
  via?: Via;
  /** cmdHash over cmd, scope, basis and via when present (never floor or inc). */
  hash: string;
}

/** What the checks say about a copy, before anything is written (also what a legacy-apply path asks first). */
export type Admission =
  | { kind: "retry"; inc: LogId }
  | { kind: "duplicate"; outcome: Outcome; seq: number | null; skip: Skip | null }
  | { kind: "pruned"; skip: Skip | null }
  | { kind: "conflict"; skip: Skip | null }
  | { kind: "hold"; skip: Skip | null }
  | { kind: "ready"; cancelled: boolean; reserved: boolean; skip: Skip | null };
export interface Skip { from: number; to: number }

export type ReceiveStatus =
  /** `fresh`: this copy committed the outcome now. Replayed and unrecorded results have `fresh: false`. */
  | { status: "result"; message: CmdResultMessage; fresh: boolean }
  | { status: "retry"; message: CmdRetryMessage }
  | { status: "held" }
  /** Above `next` with the held buffer full of nearer slots: not kept; the sender's re-send brings it again. */
  | { status: "dropped" };

export type CancelStatus = { status: "too late"; message: CmdResultMessage } | { status: "cancelled ahead" };
/** How a begun slot's handler run ended (`SlotEngine.begin`). */
export type BegunEnd = "stored" | "ran" | "not run";

interface Begun { hash: string; copies: number; ran: boolean; settled: Promise<void>; settle: () => void }
export type CancelNotedMessage = MessageOf<"cancel.noted">;
/** What a `cancel` is answered with (D59): exactly one per cancel the owner committed or found too late. */
export type CancelAnswer = CmdResultMessage | CancelNotedMessage;

/** The answer the canceller gets for a `cancel` (D59): the stored outcome when too late, otherwise `cancel.noted`. */
export function cancelAnswer(slot: Slot, status: CancelStatus): CancelAnswer {
  return status.status === "too late" ? status.message : { t: "cancel.noted", slot };
}

/**
 * The slot a message answers a `cancel` for, or null (D59). M3's forwarding server keeps a forwarded `cancel` in its
 * `forwardq` until this returns the cancel's slot for a message from the owner; only then may it delete the row (a
 * `cmd.retry` or `held` is not an answer). The slot must match origin, originEpoch, target and n.
 */
export function cancelAnswered(message: { t: string; slot?: Slot }): Slot | null {
  return (message.t === "cancel.noted" || message.t === "cmd.result") && message.slot ? message.slot : null;
}

export interface SlotEngineOptions {
  /** The writer's submit (ServerStore.submit): runs a synchronous command in the group-commit transaction. */
  submit<T>(command: StoreCommand<T>): Promise<T>;
  log: SlotLog;
  /** The apply step (step 6 plugs the intent handlers in here). */
  apply: ApplyFn;
  basis?: BasisReader;
  authorize?: Authorize;
  audit?: Audit;
  heldLimit?: number;
}

interface HeldCopy { body: CmdBody; scope: Scope; reply?: ReplySink }

/** This server's `plugin:<name>` row, or null when there is none or it cannot be read (fail closed: no row, no grant). */
function readPluginRow(tx: Db, plugin: string): PluginRow | null {
  try {
    const parsed = PluginRow.safeParse(readRowBody(tx, ownTableStream(tx), `plugin:${plugin}`));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The names of this server's live `plugin:` rows (to tell `my.plugin.go` of plugin `my.plugin` from plugin `my`).
 * null when the query fails: the nested-name guard cannot run, so the caller refuses (L-009, fail closed).
 */
function installedPlugins(tx: Db): string[] | null {
  try {
    return tx.prepare("SELECT key FROM rows WHERE stream = ? AND deleted = 0 AND substr(key, 1, 7) = 'plugin:'").all(ownTableStream(tx)).map((row) => String(row.key).slice("plugin:".length));
  } catch {
    return null;
  }
}


const queueOf = (slot: Slot): QueueRef => ({ origin: slot.origin, originEpoch: slot.originEpoch, target: slot.target });
const truncate = (text: string) => (text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT - 1)}…` : text);


/** The checks of §11.3 in order, read-only. `next` is read in `tx`, so the answer holds for that transaction. */
export function admit(tx: Db, log: SlotLog, input: SlotInput, begunHash?: string): Admission {
  const inc = log.serverInc(tx);
  if (input.inc !== inc) return { kind: "retry", inc };
  const next = readNext(tx, queueOf(input.slot));
  const skip = input.floor > next ? { from: next, to: input.floor - 1 } : null;
  const effective = skip ? input.floor : next;
  const n = input.slot.n;
  if (n < effective) {
    const receipt = findReceipt(tx, input.slot);
    if (receipt && (receipt.skipped || receipt.cmdHash === input.hash)) return { kind: "duplicate", outcome: receipt.outcome, seq: receipt.seq, skip };
    if (!receipt && n < readAckedFloor(tx, queueOf(input.slot))) return { kind: "pruned", skip };
    return { kind: "conflict", skip };
  }
  if (n > effective) return { kind: "hold", skip };
  const reservedHash = legacyReservation(tx, input.slot);
  const pendingHash = reservedHash ?? begunHash;
  if (pendingHash !== undefined && pendingHash !== input.hash) return { kind: "conflict", skip: null };
  return { kind: "ready", cancelled: isCancelled(tx, input.slot), reserved: reservedHash !== undefined, skip };
}

type Step =
  | { kind: "result"; message: CmdResultMessage; fresh: boolean; next: number }
  | { kind: "unrecorded"; message: CmdResultMessage }
  | { kind: "retry"; message: CmdRetryMessage }
  | { kind: "hold"; next: number };

export class SlotEngine {
  private readonly held = new Map<string, Map<number, HeldCopy>>();
  /** Slots whose legacy handler began and whose outcome is not committed yet, by queue key, then n. */
  private readonly begun = new Map<string, Map<number, Begun>>();
  private readonly heldLimit: number;
  private readonly basis: BasisReader;
  private readonly authorize: Authorize;

  constructor(private readonly options: SlotEngineOptions) {
    this.heldLimit = Math.max(1, options.heldLimit ?? HELD_LIMIT);
    this.basis = options.basis ?? dbBasisReader;
    this.authorize = options.authorize ?? localOnly;
  }

  /** Slots held ahead of `next` (for a queue, or in all). */
  heldCount(queue?: QueueRef): number {
    if (queue) return this.held.get(queueKey(queue))?.size ?? 0;
    let total = 0;
    for (const copies of this.held.values()) total += copies.size;
    return total;
  }

  /**
   * The scope and origin check alone (§11.3 "origin invalid or scope forbids"), read-only. Legacy apply runs it before a
   * command's handler, so a command the owner would refuse never runs its handler (the slot is then decided as usual).
   */
  denies(tx: Db, input: { slot: Slot; cmd: Command; scope: Scope; via?: Via }): { reason: "scope" | "origin" | "grant"; detail?: string } | null {
    // §11.3 / D53 / M5-15: the device's scope first (N7), then the plugin's installed state (by name, not by code hash), read from this
    // owner's own `srv:` row inside the decision transaction. Only the owner refuses for a grant (D58).
    const denied = this.authorize(tx, input);
    if (denied) return denied;
    if (input.via) {
      // D54 / M5-14a F3: a plugin never sends `plugin.grant`. Kept ahead of the grant lookup on purpose.
      if (input.cmd.type === "plugin.grant") return { reason: "grant", detail: "plugin.grant cannot be sent by a plugin" };
      const installed = installedPlugins(tx);
      // L-009: without the list of installed plugins the nested-name guard cannot run, so the grant check refuses.
      if (installed === null) return { reason: "grant", detail: `plugin ${input.via.plugin} may not do this on ${serverName()}` };
      const decision = grantAllows(readPluginRow(tx, input.via.plugin), input.via, input.cmd, serverName(), installed);
      if (!decision.ok) return { reason: "grant", detail: decision.detail };
      return null;
    }
    // M5-16: with the four plugin commands at `reply`, only the local window may send one without `via`.
    return pluginCommandNeedsGrant(input.cmd, input.scope);
  }

  /** The owner's `next` for a queue (`welcome.next`, §11.4). */
  next(tx: Db, queue: QueueRef): number {
    return readNext(tx, queue);
  }

  /**
   * One copy of a command from an origin. `scope` is the scope the accepting server states (a front end's `cmd` never
   * carries one); it is required, and the envelope's own `scope` is never used in its place (a missing one throws).
   * Every message about this copy, including the result of a held copy applied later, goes to `reply`; the returned
   * status repeats the immediate one.
   */
  async receive(body: CmdBody, options: ReceiveOptions): Promise<ReceiveStatus> {
    const scope = requiredSlotScope(options, "slots");
    const input: SlotInput = {
      slot: body.slot, floor: body.floor, inc: body.inc, cmd: body.cmd, scope, basis: body.basis, ...(body.via ? { via: body.via } : {}),
      hash: cmdHash({ cmd: body.cmd, scope, basis: body.basis, via: body.via }),
    };
    let holdResult: ReceiveStatus = { status: "held" };
    const step = await this.options.submit((tx) => {
      const decided = this.step(tx, input);
      // Kept in memory inside the transaction's turn, so a predecessor later in the same batch finds it when it pumps.
      if (decided.kind === "hold") holdResult = this.hold(input.slot, { body, scope, reply: options.reply });
      return decided;
    });
    if (step.kind === "retry") {
      options.reply?.(step.message);
      return { status: "retry", message: step.message };
    }
    if (step.kind === "unrecorded") {
      options.reply?.(step.message);
      return { status: "result", message: step.message, fresh: false };
    }
    if (step.kind === "result") options.reply?.(step.message);
    this.settleBelow(queueOf(input.slot), step.next);
    await this.pump(queueOf(input.slot), step.next);
    return step.kind === "result" ? { status: "result", message: step.message, fresh: step.fresh } : holdResult;
  }

  /** Inspect the owner queue, including an in-flight legacy slot whose receipt is still pending. */
  admission(tx: Db, input: SlotInput): Admission {
    const { slot } = input;
    return admit(tx, this.options.log, input, this.begun.get(queueKey(slot))?.get(slot.n)?.hash);
  }

  /** Persist the fence before dispatch, or record a refusal if no reservation can be reclaimed. */
  reserveLegacy(tx: Db, context: CommandContext, slot: Slot, hash: string, skip: Skip | null): {
    recovered?: Slot;
    refusal?: CmdResultMessage;
  } {
    if (skip) this.skipSlots(tx, queueOf(slot), skip);
    let recovered: Slot | undefined;
    if (legacyReservationsFull(tx)) {
      [recovered] = this.recoverLegacyReservations(tx, "reclaim");
      if (!recovered) {
        return { refusal: this.refuseLegacy(tx, slot, hash, "The server has too many unfinished legacy commands.") };
      }
    }
    insertLegacyReservation(tx, slot, hash);
    context.durable?.();
    return { recovered };
  }

  /** At startup recover orphaned reservations and delete malformed rows. At capacity reclaim one valid orphan. */
  recoverLegacyReservations(tx: Db, phase: "startup" | "reclaim"): Slot[] {
    const recovered: Slot[] = [];
    for (const { slot, hash } of oldestLegacyReservations(tx, phase)) {
      if (this.begun.get(queueKey(slot))?.has(slot.n)) continue;
      if (slot.n !== readNext(tx, slot)) continue;
      this.refuseLegacy(tx, slot, hash, LEGACY_OUTCOME_UNKNOWN);
      recovered.push(slot);
      if (phase === "reclaim") break;
    }
    return recovered;
  }

  /** Releases the in-memory queue after a committed recovery or capacity refusal moves its FIFO cursor. */
  async advanceAfterLegacyRefusal(slot: Slot): Promise<void> {
    const queue = queueOf(slot);
    const next = slot.n + 1;
    this.settleBelow(queue, next);
    await this.pump(queue, next);
  }

  private refuseLegacy(tx: Db, slot: Slot, hash: string, detail: string): CmdResultMessage {
    const outcome = { kind: "refused", reason: "invalid", detail } as const;
    const { seq } = this.options.log.appendEntry(tx, slot.target, "cmd.refused", { slot, reason: outcome.reason, detail }, slot);
    this.recordOutcome(tx, slot, hash, outcome, seq);
    return this.result(tx, slot, outcome, seq);
  }

  /**
   * Marks slot `n` begun: its legacy handler is about to run. Call it inside the writer transaction that admitted the
   * copy (ready, not cancelled), so no cancel can commit between that check and the mark. The returned function ends
   * this copy's part: `stored` once the slot's outcome is committed, `ran` when the handler ran but nothing was stored,
   * `not run` when the admission did not commit (the handler never ran).
   */
  begin(slot: Slot, hash: string): (end: BegunEnd) => void {
    const key = queueKey(slot);
    let queue = this.begun.get(key);
    if (!queue) this.begun.set(key, (queue = new Map()));
    let entry = queue.get(slot.n);
    if (!entry) {
      let settle!: () => void;
      const settled = new Promise<void>((resolve) => { settle = resolve; });
      entry = { hash, copies: 0, ran: false, settled, settle };
      queue.set(slot.n, entry);
    }
    entry.copies += 1;
    const mine = entry;
    let done = false;
    return (end) => {
      if (done) return;
      done = true;
      mine.copies -= 1;
      if (end === "ran") mine.ran = true;
      if (end === "stored" || (mine.copies === 0 && !mine.ran)) this.unbegin(slot, mine);
    };
  }

  /** Slots marked begun (for a queue, or in all): a legacy handler ran or runs and the outcome is not committed. */
  begunCount(queue?: QueueRef): number {
    if (queue) return this.begun.get(queueKey(queue))?.size ?? 0;
    let total = 0;
    for (const slots of this.begun.values()) total += slots.size;
    return total;
  }

  private unbegin(slot: Slot, entry: Begun): void {
    const key = queueKey(slot);
    const queue = this.begun.get(key);
    if (queue?.get(slot.n) === entry) {
      queue.delete(slot.n);
      if (queue.size === 0) this.begun.delete(key);
    }
    entry.settle();
  }

  /** Drops the marks of slots below `next` (decided, or skipped past): their outcome is committed. */
  private settleBelow(queue: QueueRef, next: number): void {
    const slots = this.begun.get(queueKey(queue));
    if (!slots) return;
    for (const [n, entry] of [...slots]) if (n < next) this.unbegin({ ...queue, n } as Slot, entry);
  }

  /**
   * The origin no longer wants slot `n` (§11.3). Once n's legacy handler began, the cancel is too late: it waits until
   * n's outcome is committed and answers with it (D59: the answer is the real outcome, never a cancel after the effect).
   */
  async cancel(slot: Slot): Promise<CancelStatus> {
    for (;;) {
      const decided = await this.options.submit((tx): CancelStatus | { status: "begun"; settled: Promise<void> } | { status: "recovered"; message: CmdResultMessage } => {
        if (slot.n < readNext(tx, queueOf(slot))) {
          const receipt = findReceipt(tx, slot);
          if (receipt) return { status: "too late", message: this.result(tx, slot, receipt.outcome, receipt.seq) };
          if (slot.n < readAckedFloor(tx, queueOf(slot))) {
            return { status: "too late", message: this.result(tx, slot, { kind: "refused", reason: "invalid", detail: PRUNED_SLOT_DETAIL }, null) };
          }
          // Below next with no receipt cannot happen (every slot below next has one, or a skip row covers it).
          throw new Error("slots: a slot below next has no receipt");
        }
        const begun = this.begun.get(queueKey(slot))?.get(slot.n);
        if (begun) return { status: "begun", settled: begun.settled };
        const hash = legacyReservation(tx, slot);
        if (hash !== undefined) {
          return { status: "recovered", message: this.refuseLegacy(tx, slot, hash, LEGACY_OUTCOME_UNKNOWN) };
        }
        addCancel(tx, slot);
        return { status: "cancelled ahead" };
      });
      if (decided.status === "recovered") {
        await this.advanceAfterLegacyRefusal(slot);
        return { status: "too late", message: decided.message };
      }
      if (decided.status !== "begun") return decided;
      await decided.settled;
    }
  }

  /** The §11.3 checks and writes for one copy, inside the writer transaction. */
  private step(tx: Db, input: SlotInput): Step {
    const admission = this.admission(tx, input);
    if (admission.kind === "retry") return { kind: "retry", message: { t: "cmd.retry", slot: input.slot, inc: admission.inc } };
    const targetRefusal = checkTarget(input.slot.target, input.cmd, serverStreamOf(tx));
    if (targetRefusal?.foreignServer) {
      const outcome = { kind: "refused", reason: "invalid", detail: truncate(targetRefusal.detail) } as const;
      // Admission checked this inc against the owner's log. Looking up the foreign stream could create it.
      return { kind: "unrecorded", message: { t: "cmd.result", slot: input.slot, outcome, logId: input.inc, seq: null } };
    }
    const queue = queueOf(input.slot);
    const next = admission.skip ? this.skipSlots(tx, queue, admission.skip) : readNext(tx, queue);
    switch (admission.kind) {
      case "duplicate":
        if (input.floor > 1) writeAckedFloor(tx, queue, Math.min(input.floor, next));
        return { kind: "result", message: this.result(tx, input.slot, admission.outcome, admission.seq), fresh: false, next };
      case "pruned":
        return { kind: "result", message: this.result(tx, input.slot, { kind: "refused", reason: "invalid", detail: PRUNED_SLOT_DETAIL }, null), fresh: false, next };
      case "conflict":
        this.options.audit?.(tx, { kind: "slot conflict", slot: input.slot });
        return { kind: "result", message: this.result(tx, input.slot, { kind: "refused", reason: "slot conflict" }, null), fresh: false, next };
      case "hold":
        if (input.floor > 1 && this.denies(tx, input) === null) writeAckedFloor(tx, queue, Math.min(input.floor, next));
        return { kind: "hold", next };
      case "ready": {
        const { outcome, seq } = admission.cancelled ? this.appendCancelled(tx, input) : this.decide(tx, input, targetRefusal);
        const next = this.recordOutcome(tx, input.slot, input.hash, outcome, seq);
        const authDenied = outcome.kind === "refused" && (outcome.reason === "scope" || outcome.reason === "origin" || outcome.reason === "grant");
        if (!authDenied && input.floor > 1 && (!admission.cancelled || this.denies(tx, input) === null)) writeAckedFloor(tx, queue, Math.min(input.floor, next));
        return { kind: "result", message: this.result(tx, input.slot, outcome, seq), fresh: true, next };
      }
    }
  }

  private skipSlots(tx: Db, queue: QueueRef, { from, to }: Skip): number {
    const at = this.options.log.appendEntry(tx, queue.target, "cmd.skipped", { ...queue, from, to });
    writeSkip(tx, queue, from, to, at.seq);
    const next = to + 1;
    writeNext(tx, queue, next);
    evictLegacyReservations(tx, queue, next);
    this.options.audit?.(tx, { kind: "skipped", slot: queue, from, to });
    return next;
  }

  private recordOutcome(tx: Db, slot: Slot, hash: string, outcome: Outcome, seq: number): number {
    writeReceipt(tx, slot, hash, outcome, seq);
    const next = slot.n + 1;
    writeNext(tx, slot, next);
    evictLegacyReservations(tx, slot, next);
    return next;
  }

  private appendCancelled(tx: Db, input: SlotInput): { outcome: Outcome; seq: number } {
    removeCancel(tx, input.slot);
    const at = this.options.log.appendEntry(tx, input.slot.target, "cmd.cancelled", { slot: input.slot }, input.slot);
    return { outcome: { kind: "cancelled" }, seq: at.seq };
  }

  /** Scope, remaining target checks, basis, then the apply step in its own savepoint. */
  private decide(tx: Db, input: SlotInput, targetRefusal: TargetRefusal | null): { outcome: Outcome; seq: number } {
    const { log } = this.options;
    let outcome: Outcome;
    const denied = this.denies(tx, { slot: input.slot, cmd: input.cmd, scope: input.scope, via: input.via });
    if (denied) {
      outcome = { kind: "refused", reason: denied.reason, ...(denied.detail ? { detail: truncate(denied.detail) } : {}) };
    } else if (targetRefusal) {
      outcome = { kind: "refused", reason: "invalid", detail: truncate(targetRefusal.detail) };
    } else {
      tx.exec("SAVEPOINT slot_apply");
      try {
        checkBasis(tx, this.basis, log, input.slot.target, input.cmd, input.basis);
        const applied = this.options.apply({ tx, slot: input.slot, cmd: input.cmd, scope: input.scope, basis: input.basis, ...(input.via ? { via: input.via } : {}), log });
        if (applied && typeof (applied as unknown as PromiseLike<unknown>).then === "function") {
          (applied as unknown as Promise<unknown>).then(undefined, () => {});
          throw new TypeError("slots: an apply step must be synchronous (it returned a promise)");
        }
        let result = applied ? applied.result : undefined;
        // A result `cmd.applied` cannot hold (one frame): storing it failed the store, which ended the session, and the
        // front end re-sent the slot forever (2026-11-15). Refusing it was wrong too, for a handler that already ran
        // (`plugins.call`, N2). The owner keeps it beside the receipt and the outcome carries a marker; the front end
        // fetches the result with a `slot.result` req (kept-results.ts).
        if (result !== undefined && !log.fits("cmd.applied", { slot: input.slot, result })) result = keepResult(tx, input.slot, result);
        tx.exec("RELEASE slot_apply");
        outcome = result === undefined ? { kind: "applied" } : { kind: "applied", result };
      } catch (error) {
        if (!tx.inTransaction) throw error;
        tx.exec("ROLLBACK TO slot_apply");
        tx.exec("RELEASE slot_apply");
        if (!(error instanceof SlotRefusal)) throw error;
        outcome = { kind: "refused", reason: error.reason, ...(error.detail ? { detail: truncate(error.detail) } : {}) };
      }
    }
    const body: Record<string, unknown> = outcome.kind === "applied"
      ? { slot: input.slot, ...(outcome.result !== undefined ? { result: outcome.result } : {}) }
      : { slot: input.slot, reason: (outcome as { reason: string }).reason, ...((outcome as { detail?: string }).detail ? { detail: (outcome as { detail?: string }).detail } : {}) };
    const at = log.appendEntry(tx, input.slot.target, outcome.kind === "applied" ? "cmd.applied" : "cmd.refused", body, input.slot);
    return { outcome, seq: at.seq };
  }

  private result(tx: Db, slot: Slot, outcome: Outcome, seq: number | null): CmdResultMessage {
    return { t: "cmd.result", slot, outcome, logId: this.options.log.logId(tx, slot.target), seq };
  }

  /** Keeps a copy above `next`: the nearest slots win when the buffer is full. */
  private hold(slot: Slot, copy: HeldCopy): ReceiveStatus {
    const key = queueKey(slot);
    let copies = this.held.get(key);
    if (!copies) this.held.set(key, (copies = new Map()));
    if (!copies.has(slot.n) && copies.size >= this.heldLimit) {
      const farthest = Math.max(...copies.keys());
      if (slot.n > farthest) {
        this.options.audit?.(null, { kind: "held dropped", slot });
        return { status: "dropped" };
      }
      copies.delete(farthest);
      this.options.audit?.(null, { kind: "held dropped", slot: { ...slot, n: farthest } });
    }
    copies.set(slot.n, copy);
    return { status: "held" };
  }

  /** Re-runs held copies at or below `next` in order; each goes through every check again. */
  private async pump(queue: QueueRef, next: number): Promise<void> {
    const key = queueKey(queue);
    const copies = this.held.get(key);
    if (!copies) return;
    const due = [...copies.keys()].filter((n) => n <= next).sort((a, b) => a - b);
    for (const n of due) {
      const copy = copies.get(n);
      if (!copy) continue;
      copies.delete(n);
      if (copies.size === 0) this.held.delete(key);
      // A copy that fails (the store refused the transaction) is dropped; the sender re-sends it.
      await this.receive(copy.body, { scope: copy.scope, reply: copy.reply }).catch(() => undefined);
    }
  }
}
