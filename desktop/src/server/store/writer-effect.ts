import * as Effect from "effect/Effect";

/** Run one drain fiber. The writer joins it before starting a successor or releasing SQLite. */
export function runWriterDrain(runBatch: () => boolean): Promise<void> {
  // An immediate per batch lets I/O (including online SQLite backup) run between transactions.
  const nextBatch = Effect.callback<boolean>((resume) => {
    const scheduled = setImmediate(() => resume(Effect.sync(runBatch)));
    return Effect.sync(() => clearImmediate(scheduled));
  });
  let hasWork = true;
  return Effect.runPromise(Effect.whileLoop({
    while: () => hasWork,
    body: () => nextBatch,
    step: (more) => { hasWork = more; },
  }));
}
