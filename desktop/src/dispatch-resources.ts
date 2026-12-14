// Private desktop shell bridge. Not a core command, plugin capability or browser message.
export const DISPATCH_RESOURCES = "botling:dispatchResources";
export interface MemoryReading {
  pressure: "normal" | "warning" | "critical" | null;
  swapUsed: number | null;
  swapTotal: number | null;
}

export interface DispatchResources extends MemoryReading {
  sampledAt: number;
  cpu: number | null;
  internal: number | null;
  external: number | null;
}
