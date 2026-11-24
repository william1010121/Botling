// Lazy shared Botling 4 T3 services owned by `Core` (without growing `server.ts` past 800 lines):
// - Single shared `UnifiedMcpAggregator` (wired to `Core.ledger` + `ExternalMcpProxyPool`)
// - Single shared `T3BridgeRuntime` (lazy Effect 4 ManagedRuntime over `out/t3/t3-providers.mjs`)
// Neither starts until an engine with `engineBackend.<engine> === "t3"` actually launches
// (zero startup overhead when all engines stay on default `"legacy"`).
import type { ProcessLedger } from "../process/ledger";
import { UnifiedMcpAggregator } from "../agent/mcp-aggregator";
import { T3BridgeRuntime } from "../agent/t3-bridge/runtime";
import type { T3AgyHeadServices } from "../agent/t3-bridge/agy-head";

export interface CoreT3ServicesDeps {
  readonly ledger: ProcessLedger;
  readonly outDir?: string;
  readonly stateDir?: string;
}

export class CoreT3Services implements T3AgyHeadServices {
  private aggregator: UnifiedMcpAggregator | null = null;
  private aggregatorStart: Promise<UnifiedMcpAggregator> | null = null;
  private runtime: T3BridgeRuntime | null = null;
  private closed = false;

  constructor(private readonly deps: CoreT3ServicesDeps) {}

  /** True only after either the shared UnifiedMcpAggregator or T3BridgeRuntime was lazily instantiated. */
  get started(): boolean {
    return this.aggregator !== null || this.runtime !== null;
  }

  /** Lazily creates and starts the shared `UnifiedMcpAggregator` (single-flight, CS-02 safe). */
  ensureMcpAggregator(): Promise<UnifiedMcpAggregator> {
    if (this.closed) return Promise.reject(new Error("Core T3 services are closed."));
    if (this.aggregatorStart) return this.aggregatorStart;
    const next = new UnifiedMcpAggregator({ ledger: this.deps.ledger });
    this.aggregator = next;
    this.aggregatorStart = next
      .start()
      .then(() => {
        if (this.closed) throw new Error("Core T3 services closed during aggregator startup.");
        return next;
      })
      .catch((error: unknown) => {
        this.aggregatorStart = null;
        if (this.aggregator === next) this.aggregator = null;
        void next.close().catch(() => {});
        throw error;
      });
    return this.aggregatorStart;
  }

  /** Lazily creates the shared `T3BridgeRuntime` (never imports `t3-providers.mjs` until a session opens). */
  ensureT3Runtime(): T3BridgeRuntime {
    if (this.closed) throw new Error("Core T3 services are closed.");
    return (this.runtime ??= new T3BridgeRuntime({
      outDir: this.deps.outDir,
      stateDir: this.deps.stateDir,
    }));
  }

  /** Cleanly disposes both `T3BridgeRuntime` and `UnifiedMcpAggregator` if started (no-op when unused). */
  async close(): Promise<void> {
    this.closed = true;
    const rt = this.runtime;
    this.runtime = null;
    const agg = this.aggregator;
    this.aggregator = null;
    this.aggregatorStart = null;
    await Promise.allSettled([rt?.dispose(), agg?.close()]);
  }
}
