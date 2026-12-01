interface RequestOptions {
  timeoutMs?: number;
  timeoutError?: Error;
  signal?: AbortSignal;
}

interface Pending<Value> {
  resolve(value: Value): void;
  reject(error: unknown): void;
  cleanup(): void;
}

/** Tracks replies for transport-owned IDs. Use a fresh ID for each request so a late reply cannot match its successor. */
export class PendingRequests<Id extends string | number, Value> {
  private readonly pending = new Map<Id, Pending<Value>>();
  private unmatched = 0;

  get unmatchedCount(): number { return this.unmatched; }

  /** Registers the waiter synchronously, before the caller sends the request. */
  ask(id: Id, { timeoutMs, timeoutError, signal }: RequestOptions = {}): Promise<Value> {
    if (this.pending.has(id)) return Promise.reject(new Error("Request ID is already pending."));
    if (signal?.aborted) return Promise.reject(signal.reason);

    return new Promise<Value>((resolve, reject) => {
      const abort = () => this.take(id)?.reject(signal?.reason);
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        this.take(id)?.reject(timeoutError ?? new Error("Request timed out."));
      }, timeoutMs);
      timer?.unref?.();
      this.pending.set(id, {
        resolve,
        reject,
        cleanup: () => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        },
      });
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  resolve(id: Id, value: Value): void {
    this.takeReply(id)?.resolve(value);
  }

  reject(id: Id, error: unknown): void {
    this.takeReply(id)?.reject(error);
  }

  /** Rejects all current waiters. The owner controls whether new requests may start afterward. */
  closeAll(error: unknown): void {
    for (const id of this.pending.keys()) this.take(id)?.reject(error);
  }

  private takeReply(id: Id): Pending<Value> | undefined {
    const entry = this.take(id);
    if (!entry) this.unmatched++;
    return entry;
  }

  private take(id: Id): Pending<Value> | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    entry.cleanup();
    return entry;
  }
}
