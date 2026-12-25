// Start-up work the window's first view does not need (the `plugin:` rows' first sync, the 2.x exports): run after the
// socket listens and after the first front end has its first `chat.snapshot`, so neither keeps the window empty.
// Held work is never dropped: a stop or a plugin admin request releases it at once and waits for it.

export interface AfterListenOptions {
  /** Released when no front end has connected this long after listening (a headless server). */
  noFrontEndMs: number;
  /** After the first snapshot left the server: time for the window's next reads (`plugins.web`) to be answered. */
  settleMs: number;
  /** Released this long after listening whatever happened. */
  maxMs: number;
}

export class AfterListen {
  private release!: () => void;
  private readonly released = new Promise<void>((resolve) => { this.release = resolve; });
  private readonly timers: NodeJS.Timeout[] = [];
  private job: Promise<void> = Promise.resolve();
  private viewed = false;

  constructor(private readonly options: AfterListenOptions | undefined) {}

  /** True when the work is held for the first view; false: the caller runs it in place. */
  get holds(): boolean { return this.options !== undefined; }

  /** Holds `work`, then runs it once. A failure is logged and ends nothing. */
  hold(work: () => Promise<unknown>, frontEnds: () => number, log: (line: string) => void): void {
    const options = this.options;
    if (!options) return;
    this.after(options.maxMs, () => this.release());
    this.after(options.noFrontEndMs, () => { if (frontEnds() === 0 && !this.viewed) this.release(); });
    this.job = this.released.then(async () => {
      for (const timer of this.timers.splice(0)) clearTimeout(timer);
      await work();
    }).catch(async (error) => {
      // Loaded here: nothing of it belongs on the start-up path.
      const { errorText } = await import("../core/error-text");
      log(`after listen: ${errorText(error)}`);
    });
  }

  /** A `chat.snapshot` answer has left this process. */
  viewSent(): void {
    if (this.viewed || !this.options) return;
    this.viewed = true;
    this.after(this.options.settleMs, () => this.release());
  }

  /** Releases the work now and resolves when it has run. */
  now(): Promise<void> {
    this.release();
    return this.job;
  }

  private after(ms: number, run: () => void): void {
    this.timers.push(setTimeout(run, ms));
  }
}
