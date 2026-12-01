// WorkerHost has synchronous callers. Acquire and release a synchronous operation on the same stack;
// asynchronous adapter work and waiters use Effect at the existing Promise seam.
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { fromPromise } from "../effect/from-promise";

export type Maybe<A> = A | Promise<A>;

interface Gate {
  pending: number;
  idle: Deferred.Deferred<void>;
}

const unit = Effect.succeed(undefined);

function fromMaybe<A>(op: () => Maybe<A>): Effect.Effect<A, unknown> {
  return Effect.flatMap(
    Effect.try({ try: op, catch: (cause) => cause }),
    (value) => value instanceof Promise ? fromPromise(() => value) : Effect.succeed(value),
  );
}

/** One gate per busy task. Holding it across run changes lets queued callers recheck their original run. */
export class WorkerOperations {
  private readonly gates = new Map<string, Gate>();

  busy(id: string): boolean { return this.gates.has(id); }

  exclusive<A>(id: string, op: () => Maybe<A>, busy: (() => A) | "wait"): Maybe<A> {
    const current = this.gates.get(id);
    if (current) {
      if (busy !== "wait") return busy();
      return Effect.runPromise(Effect.flatMap(Deferred.await(current.idle), () =>
        fromMaybe(() => this.exclusive(id, op, busy))));
    }
    const release = this.hold(id);
    let result: Maybe<A>;
    try { result = op(); } catch (error) { release(); throw error; }
    if (result instanceof Promise) return this.finish(fromPromise(() => result), release);
    release();
    return result;
  }

  /** An engine end can arrive while its start (or steer) still holds the gate. Join it through cleanup. */
  track<A, E>(id: string, work: Effect.Effect<A, E>): Promise<A> {
    return this.finish(work, this.hold(id));
  }

  private hold(id: string): () => void {
    const gate = this.gates.get(id) ?? { pending: 0, idle: Deferred.makeUnsafe<void>() };
    gate.pending++;
    this.gates.set(id, gate);
    return () => {
      if (--gate.pending > 0) return;
      this.gates.delete(id);
      Deferred.doneUnsafe(gate.idle, unit);
    };
  }

  private finish<A, E>(work: Effect.Effect<A, E>, release: () => void): Promise<A> {
    // This boundary owns only the gate and joins legacy adapter work that does not support interruption.
    return Effect.runPromise(Effect.ensuring(work, Effect.sync(release)));
  }
}
