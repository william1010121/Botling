/**
 * Run one drain: a batch per `setImmediate`, until `runBatch` reports no more work. The writer awaits it before
 * starting a successor or releasing SQLite. The immediate between batches lets I/O (including online SQLite backup)
 * run between transactions. A throw from `runBatch` rejects with that error.
 */
export function runWriterDrain(runBatch: () => boolean): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const next = (): void => {
      setImmediate(() => {
        try {
          if (runBatch()) next();
          else resolve();
        } catch (error) {
          reject(error);
        }
      });
    };
    next();
  });
}
