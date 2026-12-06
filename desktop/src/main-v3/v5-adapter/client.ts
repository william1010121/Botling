// The v3 window's client to Core v5 (plan §3.2): the same public face as `ServerClient` (botlingd), so main.ts picks one
// at start-up and the renderer, the chat page and the preload stay exactly as they are. Inside, contract commands become
// Core v5 HTTP calls over its Unix socket (`PilotSocket`, through `pilotConnections`), and Core v5's change notices become
// contract events: each `changed{projectIds}` (merged for 50 ms) re-reads those projects' snapshots and `sync.ts` turns
// the differences into events, numbered under one epoch and checked by `mirror.ts`. Live frames (`/api/events?live=1`)
// stream a running turn's text and tool steps between snapshots (`BotTrack.applyLive`). The plugin list (`PluginsBridge`,
// read at start, on Core v5's `plugins` notice and for `plugins.list`) and the project and local settings commands
// (`SettingsBridgeHost`, one per client) are wired here too.
import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import {
  errorResponse, okResponse,
  type Command, type CommandType, type DoctorView, type Event, type EventEnvelope, type ResponseEnvelope, type ResultOf, type WireError,
} from "../../contract";
import type { PilotEvent, PilotInput, PilotLiveFrame, PilotProject, PilotResult, PilotSnapshot } from "../../contract/pilot";
import type { ChatSnapshot } from "../../contract/results";
import type { ChatView } from "../../contract/workspace-view";
import type { RequestVia } from "../../contract/request-via";
import { initialConn } from "../../fe-link/connection-state";
import { systemClock, type Clock } from "../../fe-link/link-types";
import { NOTICE_ID, noticeText } from "../adapter-types";
import { errorText } from "../../core/error-text";
import { Doctor, DoctorModel } from "../../core/doctor";
import type { SkillsBotRow, SkillsService } from "../../core/skills-service";
import { EMPTY_WAITING, answerCommand, type Answer, type CommandHost } from "./commands";
import type { CoreClientLike } from "./core-client-like";
import type { LocalStore } from "./local-store";
import { Mirror } from "./mirror";
import { PluginsBridge, type BuiltinScan } from "./plugins-bridge";
import { readRoutines } from "./routines";
import type { SettingsBridgeHost } from "./settings-bridge";
import { BotTrack, type SyncHost } from "./sync";

/** Core v5's events as the client takes them: the change notices, and live frames of running turns. */
export type V5Event = PilotEvent | { type: "live"; frame: PilotLiveFrame };

/** What the client needs of a Core v5 connection: post, files up and down, and its events. */
export interface V5Connection {
  connect(): void;
  post(input: PilotInput): Promise<PilotResult>;
  upload(projectId: string, file: { name: string; mimeType: string; bytes: Buffer }): Promise<PilotResult>;
  download(projectId: string, messageId: number, position: number): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }>;
  close(): Promise<void>;
}

/** Where the window keeps local copies of files (the chat origin serves them by path); content-addressed. */
export interface FileCache { keep(bytes: Buffer, type: string): string }

export interface V5CoreClientOptions {
  onEvent: (envelope: EventEnvelope) => void;
  audit: (entry: string) => void;
  /** Opens the connection; its events go to `emit`. */
  connection: (emit: (event: V5Event) => void) => V5Connection;
  store: LocalStore;
  /** The file cache (null or absent: files of lines cannot be shown, files in the box show no picture). */
  files?: FileCache | null;
  clock?: Clock;
  newEpoch?: () => string;
  newId?: () => string;
  /** How long `changed` notices are merged before the snapshots are read (default 50 ms). */
  mergeMs?: number;
  /** Before Core v5 first answers, how long a snapshot waits for it (default 15 s). */
  firstReadyWaitMs?: number;
  /** "Connecting" / "Offline" show only after this long (default 400 ms). */
  noticeDelayMs?: number;
  /** Most projects whose snapshots are read at start (default 64; the rest when they change). */
  startLimit?: number;
  /** The build's v3 built-in plugins (`readBuiltinPlugins`); absent: none. */
  builtins?: () => BuiltinScan;
  /** v3's machine check (Settings → Doctor), told `changed` as it runs; absent: v3's own `DoctorModel`. */
  doctor?: (changed: (view: DoctorView) => void) => Readonly<Pick<DoctorModel, "view" | "run">>;
  /** v3's Settings → Skills over these bots; absent: `skills.view` says it is not set up. */
  skills?: (bots: () => readonly SkillsBotRow[]) => Readonly<Pick<SkillsService, "readView">>;
}

const NO_BUILTINS: BuiltinScan = { plugins: [], broken: [] };

const TERMINAL = new Set(["completed", "failed", "interrupted"]);
const TURN_WAIT_MS = 10 * 60_000;

export class V5CoreClient implements CoreClientLike {
  /** Core v5 runs as its own process group (sidecar.ts), not a child main tracks here. */
  readonly pid: number | undefined = undefined;
  readonly hostPids: number[] = [];
  readonly pluginGroups: number[] = [];
  private readonly mirror: Mirror;
  private readonly clock: Clock;
  private readonly tracks = new Map<string, BotTrack>();
  private connection: V5Connection | null = null;
  private stopped = false;
  private online = false;
  private everReady = false;
  private loading: Promise<void> | null = null;
  private readonly readyWaiters = new Set<(ready: boolean) => void>();
  private readonly turnWaiters = new Set<() => void>();
  private readonly dirty = new Set<string>();
  private listDirty = false;
  private mergeTimer: unknown;
  private readonly chains = new Map<string, Promise<void>>();
  private shown: string | null = null;
  private notice: { botId: string } | null = null;
  private noticeTimer: unknown;
  private counter = 0;
  private readonly answering = new Set<string>();
  /** The last settings change queued (`CommandHost.serial`). */
  private settingsQueue: Promise<unknown> = Promise.resolve();
  private readonly sync: SyncHost;
  /** Bots whose routines were listed here: read again after each change, `routines.updated` when they differ. */
  private readonly routineBots = new Map<string, { told: string; running: boolean; again: boolean }>();
  private readonly plugins: PluginsBridge;
  /** One for the client's life: `settings-bridge.ts` matches a double tap's creations on it (CS-11). */
  private readonly settingsHost: SettingsBridgeHost;

  constructor(private readonly options: V5CoreClientOptions) {
    this.clock = options.clock ?? systemClock;
    this.mirror = new Mirror({ emit: options.onEvent, audit: options.audit, ...(options.newEpoch ? { newEpoch: options.newEpoch } : {}) });
    this.sync = {
      emit: (event) => { this.mirror.emit(event); },
      setChat: (botId, chat) => this.mirror.setChat(botId, chat),
      chat: (botId) => this.mirror.chats.get(botId),
      shown: () => this.shown,
      now: () => new Date(this.clock.now()).toISOString(),
      nowMs: () => this.clock.now(),
    };
    // Before the first snapshot the window holds no epoch: the snapshot carries the view, so nothing is told until then;
    // after `stop` a read that settles late tells nothing either.
    const tell = (event: Event) => { if (!this.stopped && this.mirror.served) this.mirror.emit(event); };
    const doctorChanged = (doctor: DoctorView) => tell({ type: "doctor.updated", doctor });
    this.plugins = new PluginsBridge({ post: (input) => this.post(input), builtins: options.builtins ?? (() => NO_BUILTINS), emit: tell });
    const store = options.store;
    this.settingsHost = {
      post: (input) => this.post(input),
      store,
      projects: () => [...this.tracks.values()].map((track) => ({ project: track.project, working: track.working })),
      refresh: () => this.refreshList(),
      // Its engine choices changed here (`engineDefaults.applyAll`): its heads follow them, then its row is told.
      tellRow: (botId) => {
        const track = this.tracks.get(botId);
        if (!track) return;
        track.heads = [store.primaryOf(botId).engine];
        track.tellRow(this.sync);
      },
      keepJob: (botId, job) => {
        try { store.keepJob(botId, job); } catch (error) {
          options.audit(`v5 adapter kept the job of ${JSON.stringify(botId)} only until the window closes: ${errorText(error)}`);
        }
      },
      doctor: options.doctor?.(doctorChanged) ?? new DoctorModel(new Doctor(), doctorChanged),
      skills: options.skills?.(() => this.skillBots()) ?? { readView: () => Promise.reject(new Error("Skills are not set up in this window.")) },
    };
  }

  start(): void {
    if (this.connection) return;
    this.stopped = false;
    this.connection = this.options.connection((event) => this.onCoreEvent(event));
    this.scheduleNotice();
    this.connection.connect();
  }

  /** The window closes: the connection goes (and with it the app-managed Core v5 sidecar, after it drains its workers). */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const done of this.readyWaiters) done(false);
    this.readyWaiters.clear();
    for (const wake of this.turnWaiters) wake();
    if (this.mergeTimer !== undefined) this.clock.clearTimeout(this.mergeTimer);
    if (this.noticeTimer !== undefined) this.clock.clearTimeout(this.noticeTimer);
    const connection = this.connection;
    this.connection = null;
    try { await connection?.close(); } catch (error) { this.options.audit(`Core v5 connection did not close cleanly: ${errorText(error)}`); }
  }

  /** Sends a command; resolves with the response (never rejects), as `ServerClient` does. */
  async request(cmd: Command, id = `main.${++this.counter}`, via?: RequestVia): Promise<ResponseEnvelope> {
    // A plugin's commands come with `via`; no plugin runs against Core v5 here yet, so none may act in its name.
    if (via !== undefined) return errorResponse(id, { code: "forbidden", message: "not sent: plugin commands are not wired to Core v5 yet (Phase 2)" });
    if (this.stopped || !this.connection) return errorResponse(id, { code: "core_unavailable", message: "Core v5 is not connected." });
    let answer: Answer;
    try {
      answer = cmd.type === "chat.snapshot" ? await this.snapshot(cmd.botId) : await this.answer(cmd);
    } catch (error) {
      const wire = (error as { wire?: WireError }).wire;
      answer = { ok: false, error: wire ?? { code: "core_unavailable", message: errorText(error).slice(0, 2_000) } };
    }
    return answer.ok ? okResponse(id, answer.result) : errorResponse(id, answer.error);
  }

  async call<T extends CommandType>(cmd: Extract<Command, { type: T }>): Promise<ResultOf<T>> {
    const response = await this.request(cmd);
    if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
    return response.result as ResultOf<T>;
  }

  /** A v3 read cannot be withdrawn once sent to Core v5. */
  cancel(_id: string): void { /* nothing to cancel */ }

  /** No restart checkpoint: Core v5 keeps its own turns across window restarts. */
  async prepareRestart(_options: { onlyIfBusy?: boolean; timeoutMs?: number } = {}): Promise<boolean> { return false; }
  cancelRestart(): void { /* nothing armed */ }

  announceRelease(_release: { version: string; name: string; url: string; current: string; unavailable: string | null }): void {
    this.options.audit("release announcement not passed on (Core v5 adapter)");
  }

  /** The bots as Settings → Skills knows them (their rows: role, folder, parent). */
  private skillBots(): SkillsBotRow[] {
    return [...this.tracks.values()].map((track) => {
      const row = track.view();
      return { id: row.id, name: row.name, folder: row.folder, parent: row.parent ?? null, role: row.role, working: track.working };
    });
  }

  /** For tests and diagnostics. */
  get epoch(): string { return this.mirror.epoch; }
  get seq(): number { return this.mirror.seq; }

  // -------------------------------------------------------------------------------------------
  // Commands

  private post(input: PilotInput): Promise<PilotResult> {
    if (this.stopped || !this.connection) return Promise.resolve({ ok: false, status: 503 });
    return this.connection.post(input);
  }

  private answer(cmd: Command): Promise<Answer> {
    if (cmd.type === "chat.shown") {
      this.show(cmd.botId);
      return Promise.resolve({ ok: true, result: { shown: true } satisfies ResultOf<"chat.shown"> });
    }
    const host: CommandHost = {
      post: (input) => this.post(input),
      track: (botId) => this.tracks.get(botId),
      tracks: () => this.tracks.values(),
      store: this.options.store,
      sync: this.sync,
      refresh: (botId) => this.refreshBot(botId),
      awaitTurn: (botId, messageId) => this.awaitTurn(botId, messageId),
      newId: () => (this.options.newId ?? (() => randomBytes(8).toString("hex")))(),
      tellRow: (botId) => this.tracks.get(botId)?.tellRow(this.sync),
      answering: this.answering,
      serial: (work) => {
        const run = this.settingsQueue.then(work, work);
        this.settingsQueue = run.catch(() => undefined);
        return run;
      },
      upload: (botId, file) => (this.stopped || !this.connection ? Promise.resolve({ ok: false, status: 503 }) : this.connection.upload(botId, file)),
      download: (botId, messageId, position) => (this.stopped || !this.connection
        ? Promise.resolve({ ok: false as const, status: 503 }) : this.connection.download(botId, messageId, position)),
      keepFile: (bytes, type) => {
        if (!this.options.files) return null;
        try { return this.options.files.keep(bytes, type); } catch (error) {
          this.options.audit(`v5 adapter could not keep a file: ${errorText(error)}`);
          return null;
        }
      },
      readFile: (path, limit) => readPicked(path, limit),
      watchRoutines: (botId, view) => {
        const state = this.routineBots.get(botId);
        if (state) state.told = JSON.stringify(view);
        else this.routineBots.set(botId, { told: JSON.stringify(view), running: false, again: false });
      },
      settings: this.settingsHost,
      plugins: this.plugins,
    };
    return answerCommand(cmd, host);
  }

  private async snapshot(botId?: string): Promise<Answer> {
    if (!this.everReady && !(await this.whenReady(this.options.firstReadyWaitMs ?? 15_000))) {
      return { ok: false, error: { code: "core_unavailable", message: "Core v5 is not connected." } };
    }
    await this.loading;
    if (this.stopped) return { ok: false, error: { code: "core_unavailable", message: "The window is closing." } };
    const id = botId ?? [...this.tracks.values()].find((track) => track.project.role === "main")?.botId ?? this.tracks.keys().next().value;
    if (id !== undefined && !this.tracks.has(id) && this.online) await this.refreshList();
    // A listed project whose chat was not read at start (past `startLimit`, or its first read failed): read it now.
    if (id !== undefined && this.tracks.has(id) && !this.mirror.chats.has(id) && this.online) await this.refreshBot(id);
    if (!this.mirror.served) {
      this.mirror.served = true;
      this.mirror.setBots([...this.tracks.values()].map((track) => { track.markTold(); return track.view(); }));
    }
    const chat = id !== undefined ? this.mirror.chats.get(id) : undefined;
    const result: ResultOf<"chat.snapshot"> = {
      epoch: this.mirror.epoch, seq: this.mirror.seq, bots: this.mirror.bots, imported: null,
      chat: chat ? chatSnapshot(chat) : null, components: {}, plugins: this.plugins.view(), settings: this.options.store.settings(), waiting: EMPTY_WAITING,
    };
    return { ok: true, result };
  }

  private show(botId: string | null): void {
    this.shown = botId;
    if (this.notice && botId !== null && this.notice.botId !== botId) {
      this.hideNotice();
      this.showNotice();
    }
  }

  private whenReady(ms: number): Promise<boolean> {
    if (this.online) return Promise.resolve(true);
    if (this.stopped) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ready: boolean) => {
        this.readyWaiters.delete(done);
        this.clock.clearTimeout(timer);
        resolve(ready);
      };
      const timer = this.clock.setTimeout(() => done(false), ms);
      this.readyWaiters.add(done);
    });
  }

  private async awaitTurn(botId: string, messageId: number): Promise<string | undefined> {
    const deadline = this.clock.now() + TURN_WAIT_MS;
    let refreshed = false;
    while (!this.stopped) {
      const status = this.tracks.get(botId)?.turns.get(messageId);
      if (status !== undefined && TERMINAL.has(status)) return status;
      if (status === undefined) {
        if (refreshed) return undefined;
        refreshed = true;
        await this.refreshBot(botId);
        continue;
      }
      if (this.clock.now() >= deadline) return status;
      await new Promise<void>((wake) => {
        const done = () => { this.turnWaiters.delete(done); this.clock.clearTimeout(timer); wake(); };
        const timer = this.clock.setTimeout(done, Math.max(0, deadline - this.clock.now()));
        this.turnWaiters.add(done);
      });
    }
    return undefined;
  }

  // -------------------------------------------------------------------------------------------
  // Core v5's events

  private onCoreEvent(event: V5Event): void {
    if (this.stopped) return;
    if (event.type === "live") {
      const track = this.tracks.get(event.frame.projectId);
      if (!track || !this.mirror.chats.has(track.botId)) return;
      if (track.applyLive(event.frame, this.sync) === "refresh") {
        this.dirty.add(track.botId);
        this.scheduleMerge();
      }
      return;
    }
    if (event.type === "ready") {
      this.online = true;
      this.hideNotice();
      for (const done of [...this.readyWaiters]) done(true);
      if (!this.everReady) {
        this.everReady = true;
        this.loading = Promise.all([this.loadAll(), this.readPlugins()]).then(() => undefined).finally(() => { this.loading = null; });
      } else {
        void this.readPlugins();
        // Back after a loss: everything may have moved meanwhile; the snapshots tell what (events, same epoch).
        this.listDirty = true;
        for (const id of this.tracks.keys()) this.dirty.add(id);
        this.scheduleMerge();
      }
      return;
    }
    if (event.type === "offline") {
      this.online = false;
      this.scheduleNotice();
      return;
    }
    if (event.type === "changed") {
      for (const id of event.projectIds) {
        if (this.tracks.has(id)) this.dirty.add(id);
        else this.listDirty = true;
      }
      this.scheduleMerge();
      return;
    }
    if (event.type === "refresh") {
      this.listDirty = true;
      for (const id of this.tracks.keys()) this.dirty.add(id);
      this.scheduleMerge();
      return;
    }
    if (event.type === "plugins") void this.readPlugins();
  }

  /** Core v5's plugins again (`plugins.updated` when the view changed); a failed read is only logged. */
  private async readPlugins(): Promise<void> {
    try { await this.plugins.changed(); } catch (error) { this.options.audit(`Core v5 plugins not read: ${errorText(error)}`); }
  }

  private scheduleMerge(): void {
    if (this.mergeTimer !== undefined || this.stopped) return;
    this.mergeTimer = this.clock.setTimeout(() => {
      this.mergeTimer = undefined;
      void this.flush();
    }, this.options.mergeMs ?? 50);
  }

  private async flush(): Promise<void> {
    if (this.stopped || !this.online) return;
    await this.loading;
    if (this.listDirty) {
      this.listDirty = false;
      await this.refreshList();
    }
    const ids = [...this.dirty];
    this.dirty.clear();
    await Promise.all(ids.map((id) => this.refreshBot(id)));
  }

  private async loadAll(): Promise<void> {
    const projects = await this.readProjects();
    if (!projects) return;
    for (const project of projects) this.tracks.set(project.id, new BotTrack(project, [this.options.store.primaryOf(project.id).engine]));
    const first = projects.slice(0, this.options.startLimit ?? 64).map((project) => project.id);
    await runLimited(first, 4, (id) => this.refreshBot(id));
    if (this.mirror.served) for (const track of this.tracks.values()) track.tellRow(this.sync, true);
  }

  private async readProjects(): Promise<PilotProject[] | null> {
    const result = await this.post({ type: "bots" });
    if (!result.ok) {
      this.options.audit(`Core v5 bot list not read (${result.status})`);
      return null;
    }
    return result.value as PilotProject[];
  }

  /** The bot list again: new projects come in (with their first snapshot), gone ones go out. */
  private async refreshList(): Promise<void> {
    const projects = await this.readProjects();
    if (!projects || this.stopped) return;
    const seen = new Set(projects.map((project) => project.id));
    for (const project of projects) {
      const track = this.tracks.get(project.id);
      if (track) {
        track.project = { ...track.project, ...project };
        if (this.mirror.served) track.tellRow(this.sync);
        continue;
      }
      const fresh = new BotTrack(project, [this.options.store.primaryOf(project.id).engine]);
      this.tracks.set(project.id, fresh);
      await this.refreshBot(project.id);
      if (this.mirror.served) fresh.tellRow(this.sync, true);
    }
    for (const id of [...this.tracks.keys()]) {
      if (seen.has(id)) continue;
      this.tracks.delete(id);
      if (this.mirror.served) this.mirror.emit({ type: "bot.removed", botId: id });
      else this.mirror.dropChat(id);
    }
  }

  /** Reads one project's snapshot and tells what changed; one at a time per bot, in order. */
  private refreshBot(botId: string): Promise<void> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const next = previous.then(async () => {
      if (this.stopped) return;
      const result = await this.post({ type: "snapshot", id: botId });
      const track = this.tracks.get(botId);
      if (!track || this.stopped) return;
      if (!result.ok) {
        if (result.status === 404) this.listDirty = true;
        else this.options.audit(`Core v5 snapshot of ${JSON.stringify(botId)} not read (${result.status})`);
        return;
      }
      track.applySnapshot(result.value as PilotSnapshot, this.sync);
      for (const wake of [...this.turnWaiters]) wake();
      if (this.routineBots.has(botId)) void this.refreshRoutines(botId);
    });
    const settled = next.catch((error: unknown) => this.options.audit(`Core v5 snapshot failed: ${errorText(error)}`));
    this.chains.set(botId, settled);
    void settled.finally(() => { if (this.chains.get(botId) === settled) this.chains.delete(botId); });
    return settled;
  }

  /** The bot's routines again (one read at a time; a change during it reads once more): `routines.updated` when they differ. */
  private async refreshRoutines(botId: string): Promise<void> {
    const state = this.routineBots.get(botId);
    if (!state) return;
    if (state.running) { state.again = true; return; }
    state.running = true;
    try {
      do {
        state.again = false;
        const view = await readRoutines(botId, { post: (input) => this.post(input), sync: this.sync });
        if (this.stopped || !this.tracks.has(botId)) return;
        const text = JSON.stringify(view);
        if (view.error === null && text !== state.told) {
          state.told = text;
          this.mirror.emit({ type: "routines.updated", botId, ...view });
        }
      } while (state.again && !this.stopped);
    } catch (error) {
      this.options.audit(`Core v5 routines of ${JSON.stringify(botId)} not read: ${errorText(error)}`);
    } finally {
      state.running = false;
    }
  }

  // -------------------------------------------------------------------------------------------
  // The connection notice line (v3's words, adapter-types.ts)

  private scheduleNotice(): void {
    if (this.noticeTimer !== undefined || this.notice) return;
    this.noticeTimer = this.clock.setTimeout(() => {
      this.noticeTimer = undefined;
      if (!this.online && !this.stopped) this.showNotice();
    }, this.options.noticeDelayMs ?? 400);
  }

  private showNotice(): void {
    const botId = this.shown;
    if (!botId || !this.mirror.served || !this.mirror.chats.has(botId)) return;
    const model = { ...initialConn(this.clock.now()), ...(this.everReady ? { state: "offline" as const, offline: true } : {}) };
    const text = noticeText(model);
    if (!text) return;
    this.notice = { botId };
    this.mirror.emit({ type: "message.added", botId, message: { id: NOTICE_ID, role: "notice", text, time: this.sync.now() } });
  }

  private hideNotice(): void {
    if (this.noticeTimer !== undefined) { this.clock.clearTimeout(this.noticeTimer); this.noticeTimer = undefined; }
    const notice = this.notice;
    if (!notice) return;
    this.notice = null;
    if (this.mirror.chats.has(notice.botId)) this.mirror.emit({ type: "message.removed", botId: notice.botId, messageId: NOTICE_ID });
  }
}

function chatSnapshot(chat: ChatView): ChatSnapshot {
  return {
    botId: chat.botId, messages: chat.messages, running: chat.running, live: chat.live,
    runs: (chat.runs ?? []).map((run) => ({ turnId: run.turnId, messageId: run.messageId, live: run.live, ...(run.head ? { head: run.head } : {}) })),
    heads: null,
    ...(chat.history ? { history: chat.history } : {}),
  };
}

/** A file the main process's picker chose: an absolute path to a regular file of at most `limit` bytes. */
function readPicked(path: string, limit: number): { name: string; bytes: Buffer } {
  if (!isAbsolute(path)) throw new Error("Not a file path.");
  const name = basename(path);
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`${name} is not a file.`);
  if (stat.size > limit) throw new Error(`${name} is larger than Core v5 takes (16 MB).`);
  const bytes = readFileSync(path);
  if (bytes.length > limit) throw new Error(`${name} is larger than Core v5 takes (16 MB).`);
  return { name, bytes };
}

async function runLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]!);
  });
  await Promise.all(lanes);
}
