// What this window knows about updates and every press on it, kept per client for as long as the window. The sidebar's
// button (UpdateEntry.tsx) and Settings → Updates (Updates.tsx) read and press the same state, so they show the same
// thing. A reloaded window starts empty and asks main again; nothing here restarts without a press in this window.
import type { OldServiceView, UpdateView } from "../contract";
import type { DevInstallView, DevInstallWarning } from "../contract/dev-install";
import type { Client } from "./client";
import { why } from "./settings-controls";
import { combinedEntry, needsConfirm, updateEntry, withService, type UpdateEntry, type UpdateLocal } from "./update-entry";

/** Main checks at most every 6 hours (Updater.check); asking more often only reads what it saved. */
const ASK_EVERY_MS = 30 * 60_000;
const PROGRESS_EVERY_MS = 700;
/** The core answers from memory; this is how soon a card posted or answered in chat shows on the button. */
const BUILD_EVERY_MS = 3_000;
/** A release restart quits within seconds; a window still here after this did not restart. */
const RESTARTING_LIMIT_MS = 60_000;

/** Where a press was made: its popover opens there. */
export type Place = "rail" | "settings";
/** `key`: the card the popover is about ("release" for a newer release). */
export type Ask = { key: string; version: string; workers: number; turns: number; updates?: number; warnings: DevInstallWarning[]; unseen: boolean; place: Place;
  /** The question is about the older background service; its numbers are read as they are now. */
  service?: OldServiceView };
export interface UpdateState {
  view: UpdateView | null;
  dev: DevInstallView | null;
  /** A press that failed, and the card it was on: a newer card does not inherit it. */
  devError: { cardId: string; message: string } | null;
  local: UpdateLocal;
  restarting: string | null;
  ask: Ask | null;
  /** Where the download page was asked for and did not open, until that is closed. */
  openFailed: Place | null;
  /** A check the user can see is under way, and why the last one got no answer at all. */
  checking: boolean;
  checkFailed: string | null;
}

/** The first line of why something failed, without the internal code a failed request's message starts with: an HTTP
 *  error goes on with the response's headers. */
export const causeLine = (failure: unknown): string => why(failure).split("\n")[0]!.trim().slice(0, 300);

const IDLE: UpdateLocal = { downloading: false, error: null, failedStep: null };
const START: UpdateState = { view: null, dev: null, devError: null, local: IDLE, restarting: null, ask: null, openFailed: null, checking: false, checkFailed: null };

/** The sidebar's one entry: a release, or a developer build whose install card waits. */
export function railEntry(state: UpdateState): UpdateEntry {
  const { view, local, dev, devError, restarting } = state;
  return withService(combinedEntry(updateEntry(view, local), dev, devError && devError.cardId === dev?.pending?.cardId ? devError.message : null, restarting), view);
}

/** Settings' entry is the release alone, and shows with the automatic check off too: the user looked. */
export function settingsEntry(state: UpdateState): UpdateEntry {
  const { view, local, dev, restarting } = state;
  return withService(combinedEntry(updateEntry(view && { ...view, enabled: true }, local), dev && { ...dev, pending: null }, null, restarting), view);
}

const entryAt = (state: UpdateState, place: Place) => (place === "rail" ? railEntry(state) : settingsEntry(state));
/** The card a popover may be about now: one about another closes, its warnings were that card's. */
function askable(state: UpdateState, entry: UpdateEntry): string | null {
  if (entry.kind === "build") return entry.cardId;
  if (entry.kind === "error" && entry.retry === "install") return state.dev?.pending?.cardId ?? null;
  if (entry.kind === "service") return "service";
  return entry.kind === "ready" || (entry.kind === "error" && entry.retry === "restart") ? "release" : null;
}

export class UpdateStore {
  private state = START;
  private readonly listeners = new Set<() => void>();
  private watchers = 0;
  private polls: ReturnType<typeof setInterval>[] = [];
  private progress: ReturnType<typeof setInterval> | null = null;
  private restartLimit: ReturnType<typeof setTimeout> | null = null;
  private busy = false;
  private lastDev: DevInstallView | null = null;

  constructor(private readonly client: Client) {}

  readonly get = () => this.state;
  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  /** Keeps the state fresh while something shows it; returns the stop. */
  watch(): () => void {
    if (this.watchers++ === 0) {
      this.refresh();
      void this.askBuild();
      this.polls = [setInterval(() => this.refresh(), ASK_EVERY_MS), setInterval(() => { void this.askBuild(); this.peek(); }, BUILD_EVERY_MS)];
      this.followProgress();
    }
    return () => {
      if (--this.watchers > 0) return;
      for (const poll of this.polls) clearInterval(poll);
      this.polls = [];
      this.followProgress();
    };
  }

  /** What main knows now (it looks at GitHub only when one is due). */
  readonly refresh = (): void => {
    void this.client.request({ type: "updates.check", manual: false }).then(
      (view) => this.set({ view, checkFailed: null }),
      (failure) => { if (!this.state.view) this.set({ checkFailed: causeLine(failure) }); });
  };

  /** Main notices an older background service on its own time: what it knows now, nothing fetched. */
  private peek(): void {
    void this.client.request({ type: "updates.check", manual: false, peek: true }).then((view) => { if (view) this.set({ view }); }, () => {});
  }

  /** "Check for updates": looks now. It never downloads or installs. */
  readonly check = async (): Promise<void> => {
    if (this.state.checking) return;
    this.set({ checking: true, checkFailed: null, openFailed: null });
    try {
      const view = await this.client.request({ type: "updates.check", manual: true });
      this.set({ view, checking: false, ...(this.state.local.downloading ? {} : { local: IDLE }) });
    } catch (failure) { this.set({ checking: false, checkFailed: causeLine(failure) }); }
  };

  /**
   * The button's press. The sidebar downloads, then a second press restarts. Settings does both in one press, and only
   * restarts while its page that was pressed is still there (`stillHere`).
   */
  press(place: Place, stillHere: () => boolean = () => true): void {
    if (this.state.ask) { this.set({ ask: null }); return; }
    const entry = entryAt(this.state, place);
    if (entry.kind === "page" || (entry.kind === "error" && entry.retry === "open")) this.once(() => this.openPage(place));
    else if (entry.kind === "available" || (entry.kind === "error" && entry.retry === "download")) {
      this.once(async () => {
        const view = await this.download();
        const version = view?.readyVersion;
        if (place === "settings" && version && stillHere()) await this.restartPress(place, { kind: "ready", version }, null, stillHere);
      });
    } else if (entry.kind === "build" || entry.kind === "ready" || entry.kind === "error") this.once(() => this.restartPress(place, entry, null, stillHere));
    // The sidebar's narrow button says what is at work before it restarts; Settings has it written beside the button.
    else if (entry.kind === "service") {
      if (place === "settings") this.once(() => this.restartService(entry.version));
      else this.set({ ask: { key: "service", version: entry.version, workers: 0, turns: 0, warnings: [], unseen: false, place } });
    }
  }

  readonly confirm = (): void => {
    const ask = this.state.ask;
    if (!ask) return;
    const entry = entryAt(this.state, ask.place);
    if (entry.kind === "service") this.once(() => this.restartService(entry.version));
    else if (entry.kind !== "none" && entry.kind !== "updating") this.once(() => this.restartPress(ask.place, entry, ask.key));
  };

  readonly close = (): void => this.set({ ask: null, openFailed: null });

  /** A page went away: its popover goes with it. */
  leave(place: Place): void {
    if (this.state.ask?.place === place) this.set({ ask: null });
    if (this.state.openFailed === place) this.set({ openFailed: null });
  }

  private set(patch: Partial<UpdateState>): void {
    let next = { ...this.state, ...patch };
    if (next.ask && next.ask.key !== askable(next, entryAt(next, next.ask.place))) next = { ...next, ask: null };
    this.state = next;
    this.followProgress();
    for (const listener of this.listeners) listener();
  }

  /** The download's progress comes from asking while it runs. */
  private followProgress(): void {
    const wanted = this.watchers > 0 && (this.state.local.downloading || typeof this.state.view?.downloadPercent === "number");
    if (wanted && this.progress === null) this.progress = setInterval(() => this.refresh(), PROGRESS_EVERY_MS);
    if (!wanted && this.progress !== null) { clearInterval(this.progress); this.progress = null; }
  }

  /** The waiting build and what runs now, or null when the server cannot say (the button then offers no build). */
  private async askBuild(): Promise<DevInstallView | null> {
    let next: DevInstallView | null = null;
    try { next = (await this.client.request({ type: "devInstall.view" })) ?? null; }
    // The server stops for an install before the window goes: keep saying "updating" until its time limit.
    catch { const last = this.lastDev; next = last?.installing && Date.now() < last.installing.until ? last : null; }
    this.lastDev = next;
    this.set({ dev: next });
    return next;
  }

  private async download(): Promise<UpdateView | null> {
    this.set({ local: { downloading: true, error: null, failedStep: null } });
    try {
      const view = await this.client.request({ type: "updates.stage" });
      this.set({ view, local: IDLE });
      return view;
    } catch (failure) {
      this.set({ local: { downloading: false, error: causeLine(failure), failedStep: "download" } });
      return null;
    }
  }

  private async openPage(place: Place): Promise<void> {
    this.set({ local: IDLE, openFailed: null });
    try { await this.client.request({ type: "updates.open" }); }
    catch (failure) { this.set({ local: { downloading: false, error: causeLine(failure), failedStep: "open" }, openFailed: place }); }
  }

  private async restart(version: string): Promise<void> {
    this.set({ local: IDLE, restarting: version });
    if (this.restartLimit !== null) clearTimeout(this.restartLimit);
    this.restartLimit = setTimeout(() => this.set({ restarting: null }), RESTARTING_LIMIT_MS);
    try { await this.client.request({ type: "updates.restart" }); }
    catch (failure) { this.set({ restarting: null, local: { downloading: false, error: causeLine(failure), failedStep: "restart" } }); }
  }

  /** A failure is kept by main and comes back with the state. */
  private async restartService(version: string): Promise<void> {
    this.set({ ask: null, restarting: version });
    try {
      await this.client.request({ type: "updates.restart", service: true });
      // Replaced: gone at once, also when the look below cannot be made while the new one starts.
      if (this.state.view) this.set({ view: { ...this.state.view, oldService: null } });
    } catch { /* shown from `oldService.error` */ }
    try { this.set({ view: await this.client.request({ type: "updates.check", manual: false, peek: true }) }); }
    catch { /* the next look says */ }
    this.set({ restarting: null });
  }

  private async install(cardId: string): Promise<void> {
    this.set({ devError: null });
    try { await this.client.request({ type: "devInstall.install", cardId }); }
    catch (failure) { this.set({ devError: { cardId, message: causeLine(failure) } }); }
    await this.askBuild();
  }

  /** What runs is read again now, then either it goes ahead or the popover says what it would interrupt. */
  private async restartPress(place: Place, target: UpdateEntry, confirmed: string | null, stillHere: () => boolean = () => true): Promise<void> {
    const now = await this.askBuild();
    if (!stillHere()) return;
    const build = target.kind === "build" || (target.kind === "error" && target.retry === "install");
    const pending = now?.pending;
    // The card was answered or replaced since the button or the popover was drawn: the button shows what is there now; nothing is pressed.
    if (build && (!pending || (target.kind === "build" && pending.cardId !== target.cardId) || (confirmed !== null && confirmed !== pending.cardId))) return;
    const warnings = build ? pending!.warnings : [];
    // What runs cannot be read: a release restart says so first instead of going ahead as if nothing ran.
    if (confirmed === null && (now === null || needsConfirm(now, warnings))) {
      const key = build ? pending!.cardId : "release";
      this.set({ ask: { key, version: (target as { version: string }).version, warnings, unseen: now === null, place,
        workers: now?.workers ?? 0, turns: now?.turns ?? 0, updates: now?.updates ?? 0 } });
      return;
    }
    this.set({ ask: null });
    if (build) await this.install(pending!.cardId); else await this.restart((target as { version: string }).version);
  }

  /** One press at a time, whichever button it came from. */
  private once(work: () => Promise<void>): void {
    if (this.busy) return;
    this.busy = true;
    void work().finally(() => { this.busy = false; });
  }
}

const stores = new WeakMap<Client, UpdateStore>();
export function updateStore(client: Client): UpdateStore {
  let store = stores.get(client);
  if (!store) stores.set(client, store = new UpdateStore(client));
  return store;
}
