// Private desktop shell bridge. Not a core command, plugin capability or browser message.
export const DISPATCH_RESOURCES = "botling:dispatchResources";
export interface MemoryReading {
  pressure: "normal" | "warning" | "critical" | null;
  swapUsed: number | null;
  swapTotal: number | null;
}

/** One reading of this Mac, taken when the Resource dispatch tab asks. */
export interface DispatchSample extends MemoryReading {
  sampledAt: number;
  cpu: number | null;
  internal: number | null;
  external: number | null;
}

/** One minute of the background history: the CPU share over that minute and the memory pressure at its end. */
export interface ResourcePoint {
  at: number;
  cpu: number | null;
  pressure: MemoryReading["pressure"];
}

export interface DispatchResources extends DispatchSample {
  /** The last hour, oldest first (at most 60 points, kept in memory only; empty right after the app starts). */
  history: ResourcePoint[];
}
