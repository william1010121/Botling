import * as Effect from "effect/Effect";

/** Defer legacy I/O until execution. Forward the signal when the underlying operation supports it. */
export function fromPromise<A>(start: (signal: AbortSignal) => PromiseLike<A>): Effect.Effect<A, unknown>;
export function fromPromise<A, E>(start: (signal: AbortSignal) => PromiseLike<A>, mapError: (cause: unknown) => E): Effect.Effect<A, E>;
export function fromPromise<A, E>(start: (signal: AbortSignal) => PromiseLike<A>, mapError?: (cause: unknown) => E): Effect.Effect<A, unknown> {
  return Effect.tryPromise({ try: start, catch: (cause) => mapError ? mapError(cause) : cause });
}
