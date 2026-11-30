// The core process's way out: the one `quit` that SIGTERM, SIGINT, main's `{botling: "quit"}` and a closed
// stdin all share. Split from main.ts so a test can drive it with a fake process and fake timers.

/** How long the Effect runtime may take to dispose before the exit goes ahead without it. */
export const DISPOSE_DEADLINE_MS = 3_000;

type ExitProcess = {
  on(event: "SIGTERM" | "SIGINT", fn: () => void): unknown;
  exit(code: number): unknown;
  stderr: { write(text: string): unknown };
};

export interface SignalDeps {
  /** What must settle before the process ends. */
  core: { shutdown(): Promise<unknown> };
  disposeAppRuntime(): Promise<unknown>;
  log(text: string): void;
  /** `timers/promises` `setTimeout`: resolves `value` after `ms`, rejects when `signal` aborts. */
  wait(ms: number, value: boolean, options: { signal: AbortSignal }): Promise<boolean>;
  process: ExitProcess;
  /** The stdin line reader of a headless core: its close ends the core too. Absent under Electron. */
  input?: { on(event: "close", fn: () => void): unknown };
}

/**
 * Wires SIGTERM, SIGINT and (when given) the input's close to one quit, and returns that quit for main's
 * own `{botling: "quit"}`. The first call wins; the shutdown runs to its end, the Effect runtime is
 * disposed within a deadline, and the exit code is 0 only when the core shut down cleanly.
 */
export function installSignalHandlers(deps: SignalDeps): () => void {
  let quitting = false;

  async function disposeWithinDeadline() {
    const deadline = new AbortController();
    let warning = "";
    try {
      const disposed = await Promise.race([
        deps.disposeAppRuntime().then(() => true),
        deps.wait(DISPOSE_DEADLINE_MS, false, { signal: deadline.signal }),
      ]);
      if (!disposed) warning = "Effect runtime disposal timed out after 3 seconds.";
    } catch {
      warning = "Effect runtime disposal failed.";
    } finally {
      deadline.abort();
    }
    if (warning) {
      try { deps.log(warning); } catch { /* Diagnostics must not change the shutdown outcome. */ }
    }
  }

  const quit = () => {
    if (quitting) return;
    quitting = true;
    void deps.core.shutdown().finally(disposeWithinDeadline).then(
      () => deps.process.exit(0),
      (error: { cause?: unknown } | null | undefined) => {
        try { deps.process.stderr.write(`core shutdown failed: ${String(error)}${error?.cause ? `; cause: ${String(error.cause)}` : ""}\n`); }
        finally { deps.process.exit(1); }
      },
    );
  };
  deps.input?.on("close", () => quit());
  deps.process.on("SIGTERM", quit);
  deps.process.on("SIGINT", quit);
  return quit;
}
