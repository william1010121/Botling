// The live sources service: the app, not a worker's script, decides when a source is read (contract/live-source.ts).
//
// - A view watches the sources it shows (`watch`, again every few seconds while it is visible: a lease of LEASE_MS) and lets
//   go when hidden (`unwatch`, or it stops renewing and the lease runs out). One poll per (bot, source), shared by every
//   view that watches it.
// - A poll reads every POLL_MS while at least one lease is live, and stops (no timer, nothing spawned) once none is.
//   After a failed read it waits longer: BACKOFF_MS[failures in a row], capped at the last.
// - A remote source reads only a host the user allowed in that bot's folder (the app's approval sheet, as cards' commands).
//   That is checked before each read and again right before the spawn, after the only await (the ssh agent lookup), with
//   the lease (CS-02); until then the reading is "approve" with what the view's `ccb.requestApproval` passes.
import { liveApprovalCommand, LIVE_TAILS_BYTES, LIVE_VIEW_SOURCES, parseLiveSource, type LiveReading, type LiveSource } from "../../contract/live-source";
import { readSource } from "./fetch";
import { cleanLine, fitLines, readProgress, tailLines } from "./progress";

export const POLL_MS = 5_000;
/** The wait after 0, 1, 2, 3+ failed reads in a row. */
export const BACKOFF_MS = [5_000, 10_000, 20_000, 60_000] as const;
/** A watch is held this long without being renewed (the view renews every POLL_MS while visible). */
export const LEASE_MS = 15_000;
/** Polls kept at once (watched or idle with a last reading); an idle one is dropped first. */
export const POLL_LIMIT = 100;
/** An idle poll's last reading is kept this long, so a view shown again starts from it. */
export const IDLE_KEEP_MS = 10 * 60_000;

export interface LiveSourcesDeps {
  /** The bot's folder and whether the user allowed `command` there (approved-commands, the app's sheet); null: no such bot. */
  approval(botId: string, command: string): { folder: string; approved: boolean } | null;
  /** The bot's folder (a relative local path is read from it); null: no such bot. */
  folder(botId: string): string | null;
  /**
   * Reads a source's tail; default `readSource` (the local file, or `tail -c` over ssh). `allowed` is asked again right
   * before a remote read starts: false refuses it. `signal` aborts on dispose: a read under way ends (an ssh run's whole
   * process group), so shutdown leaves nothing running.
   */
  read?(source: LiveSource, folder: string, allowed: () => boolean, signal: AbortSignal): Promise<string>;
  /** The ssh program and agent env for the default read (tests: a fake ssh). */
  ssh?: { program?: string; env?: () => Promise<NodeJS.ProcessEnv> };
  now?(): number;
}

interface Poll {
  readonly key: string;
  readonly botId: string;
  readonly text: string;
  readonly source: LiveSource;
  reading: LiveReading;
  /** The last good read's lines (tailLines); empty before one. */
  tail: string[];
  failures: number;
  timer: ReturnType<typeof setTimeout> | null;
  reading$: Promise<void> | null;
  /** Lease key (owner + view) → when it runs out. */
  readonly leases: Map<string, number>;
  idleSince: number;
}

const fresh = (source: string, status: LiveReading["status"], error: string | null = null): LiveReading =>
  ({ source, status, progress: null, error, readAt: null, approval: null });

export class LiveSources {
  private readonly polls = new Map<string, Poll>();
  /** Lease key → the polls that view watches. */
  private readonly views = new Map<string, Set<string>>();
  private readonly read: (source: LiveSource, folder: string, allowed: () => boolean, signal: AbortSignal) => Promise<string>;
  private readonly now: () => number;
  /** Aborted by dispose: every read under way ends. */
  private readonly stopped = new AbortController();
  private disposed = false;

  constructor(private readonly deps: LiveSourcesDeps) {
    this.read = deps.read ?? ((source, folder, allowed, signal) => readSource(source, folder, allowed, deps.ssh, signal));
    this.now = deps.now ?? Date.now;
  }

  /**
   * `view` of plugin `owner` shows `sources` of `botId` now: its watch set is these (any it watched before and not now is
   * let go at once), each held for LEASE_MS. Answers each source's reading as it is now; a source not read yet, or shown
   * again after its poll stopped, is read at once. Each reading carries the newest lines of its last read (`tail`) that fit
   * an even share of LIVE_TAILS_BYTES.
   */
  watch(owner: string, view: string, botId: string, sources: readonly string[]): LiveReading[] {
    if (this.disposed) throw new Error("Live sources have stopped.");
    if (sources.length > LIVE_VIEW_SOURCES) throw new Error(`A view watches at most ${LIVE_VIEW_SOURCES} live sources.`);
    const lease = `${owner}\n${view}`;
    const until = this.now() + LEASE_MS;
    const keys = new Set<string>();
    const readings = sources.map((text) => {
      let source: LiveSource;
      try { source = parseLiveSource(text); }
      catch (error) { return fresh(text, "error", (error as Error).message); }
      const key = `${botId}\n${text}`;
      let poll = this.polls.get(key);
      if (!poll) {
        this.prune();
        if (this.polls.size >= POLL_LIMIT) return fresh(text, "error", "Too many live sources are watched now.");
        poll = { key, botId, text, source, reading: fresh(text, "waiting"), tail: [], failures: 0, timer: null, reading$: null, leases: new Map(), idleSince: this.now() };
        this.polls.set(key, poll);
      }
      poll.leases.set(lease, until);
      keys.add(key);
      // Idle (never read, or stopped), or waiting on the user's "allow": look now (a not-allowed host still spawns nothing).
      if (!poll.reading$ && (!poll.timer || poll.reading.status === "approve")) this.tick(poll);
      return poll.reading;
    });
    for (const key of this.views.get(lease) ?? []) if (!keys.has(key)) this.release(key, lease);
    if (keys.size) this.views.set(lease, keys);
    else this.views.delete(lease);
    const share = Math.floor(LIVE_TAILS_BYTES / Math.max(1, sources.length));
    return readings.map((reading, index) => {
      const poll = this.polls.get(`${botId}\n${sources[index]}`);
      return { ...reading, tail: poll ? fitLines(poll.tail, share) : [] };
    });
  }

  /** One read now of a source nothing watches (the app's slow look at a registered run), then let go again. */
  async readNow(botId: string, source: string): Promise<LiveReading> {
    const view = `once\n${source}`;
    this.watch("app", view, botId, [source]);
    await this.polls.get(`${botId}\n${source}`)?.reading$;
    const [reading] = this.watch("app", view, botId, [source]);
    this.unwatch("app", view);
    return reading!;
  }

  /** `view` of `owner` is hidden: every source it watched is let go now (a poll nobody else watches stops). */
  unwatch(owner: string, view: string): void {
    const lease = `${owner}\n${view}`;
    for (const key of this.views.get(lease) ?? []) this.release(key, lease);
    this.views.delete(lease);
  }

  /** Every timer stops, every read under way ends (an ssh run's process group); nothing is read again. */
  dispose(): void {
    this.disposed = true;
    this.stopped.abort();
    for (const poll of this.polls.values()) this.stop(poll);
    this.polls.clear();
    this.views.clear();
  }

  /** Whether `botId`'s `source` is being polled now (a timer or a read under way): for tests and diagnostics. */
  polling(botId: string, source: string): boolean {
    const poll = this.polls.get(`${botId}\n${source}`);
    return !!poll && (!!poll.timer || !!poll.reading$);
  }

  private release(key: string, lease: string) {
    const poll = this.polls.get(key);
    if (!poll) return;
    poll.leases.delete(lease);
    if (!poll.leases.size) this.stop(poll);
  }

  private stop(poll: Poll) {
    if (poll.timer) clearTimeout(poll.timer);
    poll.timer = null;
    poll.idleSince = this.now();
  }

  /** Drops idle polls past IDLE_KEEP_MS, and the oldest idle ones while over the limit. */
  private prune() {
    const now = this.now();
    const idle = [...this.polls.values()].filter((poll) => !poll.leases.size && !poll.timer && !poll.reading$).sort((a, b) => a.idleSince - b.idleSince);
    for (const poll of idle) {
      if (now - poll.idleSince > IDLE_KEEP_MS || this.polls.size >= POLL_LIMIT) this.polls.delete(poll.key);
    }
  }

  /** Leases still live after dropping the ones that ran out. */
  private live(poll: Poll): boolean {
    const now = this.now();
    for (const [lease, until] of poll.leases) {
      if (until <= now) {
        poll.leases.delete(lease);
        const keys = this.views.get(lease);
        keys?.delete(poll.key);
        if (keys && !keys.size) this.views.delete(lease);
      }
    }
    return poll.leases.size > 0;
  }

  private schedule(poll: Poll, ms: number) {
    if (this.disposed || !this.live(poll)) { this.stop(poll); return; }
    if (poll.timer) clearTimeout(poll.timer);
    poll.timer = setTimeout(() => { poll.timer = null; this.tick(poll); }, ms);
    poll.timer.unref?.();
  }

  private tick(poll: Poll) {
    if (poll.timer) { clearTimeout(poll.timer); poll.timer = null; }
    if (this.disposed || poll.reading$ || !this.live(poll)) { if (!poll.reading$) this.stop(poll); return; }
    const source = poll.source;
    let folder: string | null;
    let allowed = () => !this.disposed && this.live(poll);
    if (source.kind === "ssh") {
      const command = liveApprovalCommand(source.host);
      const state = this.deps.approval(poll.botId, command);
      if (!state) { poll.reading = { ...poll.reading, status: "error", error: "No such bot.", approval: null }; this.schedule(poll, BACKOFF_MS.at(-1)!); return; }
      if (!state.approved) {
        // Nothing runs: the view shows the app's "allow" for this host, and the next watch looks again.
        poll.reading = { ...poll.reading, status: "approve", error: null, approval: { host: source.host, command, folder: state.folder } };
        this.schedule(poll, POLL_MS);
        return;
      }
      folder = state.folder;
      allowed = () => !this.disposed && this.live(poll) && this.deps.approval(poll.botId, command)?.approved === true;
    } else {
      folder = this.deps.folder(poll.botId);
      if (folder === null) { poll.reading = { ...poll.reading, status: "error", error: "No such bot.", approval: null }; this.schedule(poll, BACKOFF_MS.at(-1)!); return; }
    }
    let run: Promise<string>;
    try { run = this.read(source, folder, allowed, this.stopped.signal); }
    catch (error) { run = Promise.reject(error); }
    poll.reading$ = run.then((text) => {
      poll.failures = 0;
      poll.tail = tailLines(text);
      poll.reading = { source: poll.text, status: "ok", progress: readProgress(text), error: null, readAt: this.now(), approval: null };
    }, (error: unknown) => {
      poll.failures += 1;
      poll.reading = { ...poll.reading, status: "error", error: cleanLine(error instanceof Error ? error.message : String(error), 300), approval: null };
    }).finally(() => {
      poll.reading$ = null;
      this.schedule(poll, BACKOFF_MS[Math.min(poll.failures, BACKOFF_MS.length - 1)]!);
    });
  }
}
