import { switchClock, switchPerf, type SwitchTrace } from "../../../Web/src/switch-perf";
// The workspace as the renderer knows it: every bot (for the left column) and the chat of the bot
// on screen, from a snapshot plus the events after it. Events carry the core's epoch and a
// gapless seq; a new epoch (the core restarted) or a gap means the view may be wrong, so the store
// takes a fresh snapshot instead of patching on guesses. Events that arrive while a snapshot is
// on its way are buffered and replayed if newer than it. Chat events for other bots are not
// kept (their chats are fetched when shown); `bot.updated` is kept for every bot.
import type { BotView, EventEnvelope, ResultOf, SubagentView } from "../contract";
import { panelFor, apply, type ChatView, type RunState, type WorkspaceView } from "../contract/workspace-view";

// The view types and the reducer live in `contract/workspace-view.ts` (main's adapter uses them too); re-exported here.
export { apply };
export type { ChatView, RunState, WorkspaceView };

/** Only inputs used by the selected chat page; sidebar activity is deliberately excluded. */
export type ChatRenderView = Pick<WorkspaceView, "chat" | "subagent" | "settings" | "components" | "resyncs" | "bots" | "plugins" | "offline"> & { libraryVersion: number };

// Worker progress changes the selected bot's sidebar row on every step. Compare only
// its chat inputs before invalidating the expensive history conversion. Keep unknown/new
// fields conservative; only these three known sidebar-only fields are excluded.
const chatBotKey = (bot: BotView): string => {
  const { subagentRows: _rows, unread: _unread, lastActivity: _activity, ...chat } = bot;
  return JSON.stringify(chat);
};

type Snapshot = ResultOf<"chat.snapshot">;

/** The most workers whose last view is kept, the one left longest ago going first. */
const WORKERS_KEPT = 12;
const workerKey = (botId: string, subagentId: string) => `${botId}\0${subagentId}`;

export class WorkspaceStore {
  private view: WorkspaceView = { ready: false, bots: [], imported: null, chat: null, subagent: null, resyncs: 0, components: {}, plugins: null, settings: null, waiting: { items: [], doing: {} } };
  private epoch: string | null = null;
  private seq = 0;
  private syncing = false;
  private selectionGeneration = 0;
  private again = false;
  private wanted: string | undefined;
  private navigation: SwitchTrace | undefined;
  private appliedNavigation: SwitchTrace | undefined;
  private buffer: EventEnvelope[] = [];
  private listeners = new Set<() => void>();
  /** Moves with every chat or worker the user turns to: an answer for one left meanwhile does not bring it back. */
  private turn = 0;
  private workers = new Map<string, SubagentView>();
  /** Drawn from the row or the kept view while the core's answer is on its way. */
  private standIns = new WeakSet<SubagentView>();

  /**
   * The version of `view.components` as the last snapshot gave it (`componentsStamp`); null once a `components.updated` event
   * changed the list (it is then not any version) or when no snapshot gave one. It goes with each snapshot request, and an
   * answer that says `componentsUnchanged` keeps the list held, so a bot switch does not bring 750 KB of templates again.
   */
  private componentsStamp: string | null = null;

  constructor(
    private fetchSnapshot: (botId?: string, haveComponents?: string, switchTrace?: string) => Promise<Snapshot>,
    private fetchHistory?: (botId: string, before: string, until?: string) => Promise<ResultOf<"chat.history">>,
  ) {}

  /** A second chat can follow the same event feed with its own selection and history. */
  chatPane(): WorkspaceStore { return new WorkspaceStore(this.fetchSnapshot, this.fetchHistory); }

  private loadingOlder = false;

  /**
   * Older lines of the shown chat (the snapshot holds only its newest page): the page before the first line held,
   * or, with `until`, back to at least that line. Does nothing when the chat has no more, or a page is on its way.
   */
  async loadOlder(until?: string): Promise<void> {
    const chat = this.view.chat;
    const before = chat?.messages[0]?.id;
    if (!chat?.history?.hasMore || !before || this.loadingOlder || !this.fetchHistory) return;
    const generation = this.selectionGeneration;
    this.loadingOlder = true;
    try {
      const page = await this.fetchHistory(chat.botId, before, until);
      const now = this.view.chat;
      // A resync, another chat or a newer first line meanwhile: this page no longer fits, drop it.
      if (generation !== this.selectionGeneration || !now || now.botId !== chat.botId || now.messages[0]?.id !== before) return;
      const have = new Set(now.messages.map((message) => message.id));
      const { history: _history, ...rest } = now;
      this.set({ ...this.view, chat: { ...rest, messages: [...page.messages.filter((message) => !have.has(message.id)), ...now.messages], ...(page.hasMore ? { history: { hasMore: true, older: page.older } } : {}) } });
    } catch {
      // The reader asks again by scrolling; a resync sets everything right.
    } finally {
      this.loadingOlder = false;
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getView = () => this.view;
  private libraryVersion = 0;
  private chatView: ChatRenderView | undefined;

  getChatView = (): ChatRenderView => {
    const view = this.view, previous = this.chatView;
    const bots = previous && previous.bots.length === view.bots.length && previous.bots.every((old, index) => {
      const bot = view.bots[index];
      return old.id === bot.id && (bot.id === view.chat?.botId ? old === bot || chatBotKey(old) === chatBotKey(bot)
        : old.name === bot.name && old.avatar === bot.avatar && old.role === bot.role);
    }) ? previous.bots : view.bots;
    if (previous && previous.chat === view.chat && previous.subagent === view.subagent
      && previous.settings === view.settings && previous.libraryVersion === this.libraryVersion
      && previous.resyncs === view.resyncs && previous.bots === bots && previous.plugins === view.plugins && previous.offline === view.offline) return previous;
    return this.chatView = { chat: view.chat, subagent: view.subagent, settings: view.settings,
      components: view.components, libraryVersion: this.libraryVersion, resyncs: view.resyncs, bots, plugins: view.plugins, offline: view.offline };
  };

  subscribeChat = (listener: () => void) => {
    let previous = this.getChatView();
    return this.subscribe(() => {
      const next = this.getChatView();
      if (next !== previous) { previous = next; listener(); }
    });
  };

  private set(view: WorkspaceView) {
    if (view === this.view) return;
    if (view.components !== this.view.components) {
      // Snapshots can contain a new object for the same library. Compare only on library events
      // or snapshots, never on streamed tokens; retain the object so templates can be cached.
      if (JSON.stringify(view.components) === JSON.stringify(this.view.components)) view = { ...view, components: this.view.components };
      else this.libraryVersion++;
    }
    this.view = view;
    for (const listener of this.listeners) listener();
  }

  /** Shows another bot's chat (fetched fresh). */
  select(botId: string) {
    // A navigation must not wait behind an older snapshot (which may never reply).
    // Its eventual response must not overwrite the newer chat or release its buffer.
    this.selectionGeneration++;
    this.keepShownWorker();
    this.turn++;
    this.syncing = false;
    this.again = false;
    this.buffer = [];
    this.wanted = botId;
    const trace = { id: crypto.randomUUID(), startMs: switchClock() };
    this.navigation = trace;
    switchPerf("switch.click", trace, botId, { gen: this.selectionGeneration });
    // Give subscribers an immutable snapshot for the rail even though the current chat did not change.
    this.set({ ...this.view, subagent: null });
    return this.resync(trace);
  }


  /** The panel a plugin opened was closed. */
  closePluginPanel() {
    this.set({ ...this.view, pluginPanel: null });
  }

  /** Watches one of the shown bot's subagents (null: back to the chat). */
  watch(subagent: SubagentView | null) {
    this.keepShownWorker();
    this.turn++;
    this.set({ ...this.view, subagent });
  }

  /**
   * Opens one of a bot's workers at once, with what the window already knows (its row, and what it showed last time),
   * then fills in the core's answer. An answer for a worker the user has left since changes nothing on screen.
   * Nothing is acted on from the stand-in: it names no run to resume.
   */
  async openWorker(botId: string, subagentId: string, ask: () => Promise<{ subagent: SubagentView }>): Promise<void> {
    const selected = this.selected === botId && this.view.chat?.botId === botId ? null : this.select(botId);
    // The worker on screen is left too: kept as it is now, with what arrived since its answer.
    this.keepShownWorker();
    const turn = ++this.turn;
    const current = () => turn === this.turn && this.view.chat?.botId === botId;
    let answered = false;
    const standIn = () => {
      if (answered || !current() || this.view.subagent?.id === subagentId) return;
      const known = this.knownWorker(botId, subagentId);
      if (known) this.set({ ...this.view, subagent: known });
    };
    // A refused chat switch is reported by the `await` below.
    if (selected) void selected.then(standIn, () => {});
    else standIn();
    try {
      const { subagent } = await ask();
      answered = true;
      if (selected) await selected;
      this.keep(botId, subagent);
      if (current()) this.set({ ...this.view, subagent });
    } catch (failure) {
      answered = true;
      if (selected) await selected;
      // A stand-in with nothing kept to show goes back to the chat; content seen before stays.
      const shown = this.view.subagent;
      if (current() && shown?.id === subagentId && this.standIns.has(shown) && !this.workers.has(workerKey(botId, subagentId))) this.set({ ...this.view, subagent: null });
      throw failure;
    }
  }

  private keep(botId: string, subagent: SubagentView) {
    const key = workerKey(botId, subagent.id);
    this.workers.delete(key);
    this.workers.set(key, subagent);
    if (this.workers.size > WORKERS_KEPT) this.workers.delete(this.workers.keys().next().value!);
  }

  private keepShownWorker() {
    const { chat, subagent } = this.view;
    if (chat && subagent && !this.standIns.has(subagent)) this.keep(chat.botId, subagent);
  }

  private knownWorker(botId: string, subagentId: string): SubagentView | null {
    const bot = this.view.bots.find((candidate) => candidate.id === botId);
    const row = bot?.subagentRows.find((candidate) => candidate.id === subagentId && !candidate.subBot);
    const held = this.workers.get(workerKey(botId, subagentId));
    if (!bot || (!row && !held)) return null;
    const base: SubagentView = held ?? { id: subagentId, title: row!.title, owner: bot.name, status: row!.status, type: null, model: row!.workerModel ?? null,
      engine: row!.workerEngine ?? null, prompt: row!.prompt, steps: [], result: null, startedAt: "", endedAt: null };
    // The row is live; the kept words are only for reading.
    const known: SubagentView = { ...base, resumeRun: null, execution: null, waitingOn: null, wait: undefined, ...(row ? {
      title: row.title, status: row.status, startedAt: new Date(row.startedAt).toISOString(), endedAt: row.endedAt === null ? null : new Date(row.endedAt).toISOString(),
      waitingOn: row.waitingOn ?? null, wait: row.wait, host: row.host?.name ?? null, result: row.status === "running" ? null : base.result,
    } : {}) };
    this.standIns.add(known);
    return known;
  }

  get selected(): string | undefined {
    return this.wanted ?? this.view.chat?.botId;
  }

  get railTrace() { return this.navigation; }
  get chatTrace() { return this.appliedNavigation; }

  async resync(navigation?: SwitchTrace): Promise<void> {
    if (this.syncing) {
      this.again = true;
      return;
    }
    this.syncing = true;
    const generation = this.selectionGeneration;
    let refusal: { error: unknown } | undefined;
    try {
      const held = this.componentsStamp;
      const snapshot = await (navigation ? this.fetchSnapshot(this.wanted, held ?? undefined, navigation.id)
        : held ? this.fetchSnapshot(this.wanted, held) : this.fetchSnapshot(this.wanted));
      if (generation !== this.selectionGeneration) return;
      // Events wait in the buffer while a snapshot is asked, so the list is still the one `held` names.
      // An answer that leaves the list out always keeps the one shown (never an empty list); when it is not the version asked
      // about (it should not happen), that version is not trusted and the list is fetched whole right after.
      const unchanged = snapshot.componentsUnchanged === true;
      const trusted = unchanged && held !== null && snapshot.componentsStamp === held;
      if (unchanged && !trusted) this.again = true;
      this.componentsStamp = unchanged && !trusted ? null : snapshot.componentsStamp ?? null;
      const sameEpoch = snapshot.epoch === this.epoch;
      this.epoch = snapshot.epoch;
      this.seq = snapshot.seq;
      const subagent = this.view.subagent && snapshot.chat?.botId === this.view.chat?.botId ? this.view.subagent : null;
      const chat = snapshot.chat ? { ...snapshot.chat, runs: (snapshot.chat.runs ?? []).map((run) => ({ ...run })) } : null;
      if (this.view.chat?.botId !== chat?.botId) this.appliedNavigation = undefined;
      if (navigation && chat) {
        this.appliedNavigation = navigation;
        switchPerf("switch.applied", navigation, chat.botId, { gen: generation });
      }
      // Keep the same `plugins` reference across same-epoch bot switches when unchanged so frames do not re-ask `plugins.web`.
      const plugins = sameEpoch && this.view.plugins !== null && snapshot.plugins !== undefined
        && JSON.stringify(snapshot.plugins) === JSON.stringify(this.view.plugins)
        ? this.view.plugins : snapshot.plugins ?? null;
      this.set({ ready: true, bots: snapshot.bots, imported: snapshot.imported, chat, subagent, resyncs: this.view.resyncs + 1, components: unchanged ? this.view.components : snapshot.components ?? {}, plugins, settings: snapshot.settings ?? this.view.settings, doctor: snapshot.doctor ?? this.view.doctor, waiting: snapshot.waiting ?? this.view.waiting, offline: snapshot.offline, coreSwap: null, pluginPanel: panelFor(this.view.pluginPanel, snapshot.plugins) });
    } catch (error) {
      // A failed obsolete request must not discard a later user's selection.
      if (generation !== this.selectionGeneration) return;
      if (!navigation) throw error;
      refusal = { error };
      this.navigation = undefined;
      this.wanted = this.view.chat?.botId;
      this.set({ ...this.view });
    } finally {
      if (generation === this.selectionGeneration) this.syncing = false;
    }
    if (generation !== this.selectionGeneration) return;
    const buffered = this.buffer;
    this.buffer = [];
    for (const envelope of buffered) this.receive(envelope);
    if (refusal) throw refusal.error;
    if (this.again) {
      this.again = false;
      await this.resync();
    }
  }

  receive(envelope: EventEnvelope) {
    if (this.syncing) {
      this.buffer.push(envelope);
      return;
    }
    if (envelope.epoch !== this.epoch || envelope.seq > this.seq + 1) {
      void this.resync();
      return;
    }
    if (envelope.seq <= this.seq) return; // Already in the snapshot.
    this.seq = envelope.seq;
    // A plugin's push to its frames (the frames hear it through `Client.onEvent`): nothing in the view changes.
    if (envelope.event.type === "plugins.emit") return;
    if (envelope.event.type === "components.updated") this.componentsStamp = null;
    // A bot it has not seen (a project just added): the snapshot has it in its place in the list.
    const event = envelope.event;
    if (event.type === "bot.updated" && !this.view.bots.some((bot) => bot.id === event.bot.id)) {
      void this.resync();
      return;
    }
    // A bot taken out of the column: its chat, if shown, gives way to the main bot's.
    if (event.type === "bot.removed") {
      if (this.selected === event.botId) {
        this.wanted = undefined;
        this.navigation = undefined;
        this.appliedNavigation = undefined;
        this.set({ ...this.view, bots: this.view.bots.filter((bot) => bot.id !== event.botId), subagent: null });
        void this.resync();
        return;
      }
    }
    this.set(apply(this.view, event));
  }
}
