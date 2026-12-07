// The v3 window's client to Core v5 (plan §3.2), with the same public interface as ServerClient.
// Contract commands use PilotSocket over the Unix socket. BotTrack turns refreshed Core snapshots
// into contract events and applies live SSE frames between snapshots. Mirror checks and numbers events.
// SettingsBridgeHost handles local settings. PluginsBridge, PluginCompat and PluginPrograms expose plugins.
// Virtual plugin frames use the request owner (via). HtmlRenderStore keeps Core v5 document cards.
import { NOTE_PLUGIN, type NoteRequest } from "../../contract/pilot-note";
import { ImageRegistry } from "../../core/components/service";
import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import {
  errorResponse, okResponse,
  type BotView, type Command, type CommandType, type DoctorView, type Event, type EventEnvelope, type PluginsView, type ResponseEnvelope, type ResultOf,
  type WireError,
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
import { EMPTY_WAITING, answerCommand, sendEngine, type Answer, type CommandHost } from "./commands";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO, HtmlRenderStore } from "./html-renders";
import { BOARD, BoardCards } from "./board-cards";
import type { BoardComponents } from "./board-components";
import type { CoreClientLike } from "./core-client-like";
import type { LocalStore } from "./local-store";
import { Mirror } from "./mirror";
import { notifyProgram, presentProgramEvent, presentProgramMessage, ProgramData, programBot } from "./plugin-data";
import type { PluginPrograms, ProgramMethod, ProgramWorld } from "./plugin-programs";
import type { PluginCompat } from "./plugin-compat";
import { PluginsBridge, type BuiltinScan } from "./plugins-bridge";
import { readRoutines } from "./routines";
import type { SettingsBridgeHost } from "./settings-bridge";
import { SubBotRequests, subBotHead, tellChildren } from "./sub-bots";
import { BotTrack, hidesProgramMessage, type SyncHost } from "./sync";
import { Refused, V5_EVENTS, V5_SURFACES, V5Exclusives, isVirtual, type MachineInput, type MachineRow } from "./v5-exclusives";

/** Core v5's events as the client takes them: the change notices, and live frames of running turns. */
export type V5Event = PilotEvent | { type: "live"; frame: PilotLiveFrame };

/** What the client needs of a Core v5 connection: post, files up and down, and its events. */
export interface V5Connection {
  connect(): void;
  post(input: PilotInput): Promise<PilotResult>;
  note?(input: NoteRequest): Promise<PilotResult>;
  noteAsset?(id: string, name: string): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }>;
  upload(projectId: string, file: { name: string; mimeType: string; bytes: Buffer }): Promise<PilotResult>;
  download(projectId: string, messageId: number, position: number): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }>;
  /** An `html_render` document (GET /api/bots/:id/html-renders/:render); absent: none are read, the cards say so. */
  html?(projectId: string, renderId: string): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }>;
  close(): Promise<void>;
  /** The machines it can show and the one it shows (absent: the local machine only). */
  machines?(): { machines: readonly MachineRow[]; active: string };
  /** Shows another machine: only its events come from now on (`Refused` for one it does not know). */
  use?(machineId: string): void;
  addMachine?(input: MachineInput): void;
  removeMachine?(machineId: string): void;
  /** How to restart the app-managed local Core v5 now, or why it cannot be. */
  restartCore?(): (() => Promise<void>) | string;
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
  /** Reloads the window's page (the hot update's Reload UI); absent: it is not offered. */
  reloadUi?: () => Promise<boolean>;
  /** The plugin list carries Core v5's own features as virtual plugins (`createV5CoreClient` sets it; tests of other parts leave it out). */
  virtualPlugins?: boolean;
  /** Serves the v3 built-ins' web parts (`plugin-compat.ts`), told `changed` when one failed in the page; absent: none are served. */
  compat?: (changed: () => void, program: PluginPrograms["status"]) => PluginCompat;
  board?: BoardComponents;
  programs?: (world: ProgramWorld, methods: Map<string, ProgramMethod>) => PluginPrograms;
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
  private firstSnapshotFailed = false;
  private offlineReason: string | undefined;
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
  private readonly exclusives: V5Exclusives;
  private readonly programs: PluginPrograms | undefined;
  private readonly programData: ProgramData;
  private readonly board: BoardCards | undefined;
  private readonly noteImages = new ImageRegistry();
  private readonly compat: PluginCompat | null;
  /** Core v5 offers surfaces and the Event Center on the machine on screen (its `ready{surfaces}`). */
  private surfacesOn = false;
  /** Bumped when another machine goes on screen: a read of the old one that settles late is dropped. */
  private generation = 0;
  private listQueue = Promise.resolve();
  private readonly subBots = new SubBotRequests();
  /** The machine on screen when it is not the local one (its bots' rows carry it, `BotView.machine`). */
  private onScreen: { id: string; label: string } | null = null;
  private readonly settingsHost: SettingsBridgeHost;
  /** `html_render` documents of the machine on screen, for every bot's track. */
  private readonly renders: HtmlRenderStore;

  constructor(private readonly options: V5CoreClientOptions) {
    this.clock = options.clock ?? systemClock;
    this.renders = new HtmlRenderStore((projectId, renderId) => {
      const connection = this.connection;
      return connection?.html && !this.stopped ? connection.html(projectId, renderId) : Promise.resolve({ ok: false as const, status: 503 });
    }, options.audit);
    this.mirror = new Mirror({ emit: options.onEvent, audit: options.audit, ...(options.newEpoch ? { newEpoch: options.newEpoch } : {}) });
    this.sync = {
      emit: (event) => {
        const shown = this.programs ? presentProgramEvent(this.programs, event) : event;
        if ((!shown || this.mirror.emit(this.withMachine(shown))) && this.programs) notifyProgram(this.programs, event, (id) => this.tracks.get(id));
      },
      setChat: (botId, chat) => this.mirror.setChat(botId, this.onScreen || !this.programs ? chat : {
        ...chat, messages: chat.messages.flatMap((raw) => { const shown = this.sync.presentMessage!(raw); return hidesProgramMessage(raw, shown) ? [] : [shown]; }),
        pluginData: this.programData.view(botId),
      }),
      presentMessage: (message) => this.programs ? presentProgramMessage(this.programs, message) : message,
      chat: (botId) => this.mirror.chats.get(botId),
      shown: () => this.shown,
      now: () => new Date(this.clock.now()).toISOString(),
      nowMs: () => this.clock.now(),
    };
    const tell = (event: Event) => this.tell(event);
    const doctorChanged = (doctor: DoctorView) => tell({ type: "doctor.updated", doctor });
    this.exclusives = new V5Exclusives({
      post: (input) => this.post(input),
      hasBot: (botId) => this.tracks.has(botId),
      surfaces: () => this.surfacesOn && this.online,
      newId: () => (this.options.newId ?? (() => randomBytes(8).toString("hex")))(),
      reloadPlugins: async () => {
        const { rejected, reloaded } = await this.plugins.reload();
        return { rejected, reloaded };
      },
      reloadUi: options.reloadUi ?? null,
      restartCore: () => this.restartCore(),
      machines: () => this.machines(),
      useMachine: (machineId) => this.useMachine(machineId),
      addMachine: (input) => this.machineConnection("addMachine").addMachine!(input),
      removeMachine: (machineId) => this.machineConnection("removeMachine").removeMachine!(machineId),
      reconnect: () => this.connection?.connect(),
      changed: () => { if (!this.stopped) this.plugins.extended(); },
      audit: options.audit,
    });
    const changed = () => { if (!this.stopped) void this.readPlugins(); };
    this.programData = new ProgramData({
      track: (id) => this.tracks.get(id), tracks: () => this.tracks.values(), chat: this.sync.chat, post: (input) => this.post(input), emit: tell,
      noteEngine: (id) => sendEngine(options.store, id),
      note: (input) => this.connection?.note?.(input) ?? Promise.resolve({ ok: false, status: 503 }),
      noteAsset: async (id, name, type, live) => {
        const asset = await this.connection?.noteAsset?.(id, name);
        if (!live() || !asset?.ok || !options.files) return null;
        return this.noteImages.register(options.files.keep(asset.bytes, type), type);
      },
    });
    this.board = options.board && new BoardCards(options.board, {
      active: () => !this.stopped && this.online && this.onScreen === null,
      servesBoard: () => this.programs?.status(BOARD)?.problem === null && this.compat?.serves(BOARD) === true,
      generation: () => this.generation,
      track: (id) => this.tracks.get(id), post: (input) => this.post(input), emit: tell,
      published: (id) => this.programData.view(id)[BOARD],
      message: (id, line) => this.mirror.chats.get(id)?.messages.find((message) => message.id === line),
      cardChanged: (card) => this.programs?.event("cardChanged", { card }),
      componentsChanged: () => this.programs?.event("componentsChanged", {}),
    });
    this.programs = options.programs?.({
      active: () => !this.stopped && this.connection !== null && this.onScreen === null,
      serves: (name) => this.compat?.serves(name) === true, hasBot: (id) => this.tracks.has(id),
      emit: tell, changed, generation: () => this.generation,
    }, new Map([...this.programData.methods(), ...(this.board?.methods() ?? [])]));
    this.compat = options.compat?.(changed, (name) => this.programs?.status(name) ?? null) ?? null;
    const compat = this.compat;
    this.plugins = new PluginsBridge({
      post: (input) => this.post(input), builtins: options.builtins ?? (() => NO_BUILTINS), emit: tell,
      ...(options.virtualPlugins ? { extend: (view: PluginsView) => this.exclusives.extend(view) } : {}),
      ...(compat ? { compat: () => compat.overlay() } : {}),
    });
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
        track.heads = [subBotHead(track.project, store.primaryOf(botId))];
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
    this.options.board?.close();
    try { await this.programs?.stop(); } catch (error) { this.options.audit(`Desktop plugin host did not stop cleanly: ${errorText(error)}`); }
    try { await connection?.close(); } catch (error) { this.options.audit(`Core v5 connection did not close cleanly: ${errorText(error)}`); }
  }

  /** Sends a command; resolves with the response (never rejects), as `ServerClient` does. */
  async request(cmd: Command, id = `main.${++this.counter}`, via?: RequestVia): Promise<ResponseEnvelope> {
    // A plugin's commands come with `via`: only a virtual plugin's frame, or a served v3 built-in's (`plugin-compat.ts`), about
    // its own panel, call or command, may act in its name; no other plugin runs against Core v5 here yet.
    if (via !== undefined && !ownRequest(cmd, via, (name) => this.compat?.serves(name) === true)) {
      return errorResponse(id, { code: "forbidden", message: "not sent: plugin commands are not wired to Core v5 yet (Phase 2)" });
    }
    if (this.stopped || !this.connection) return errorResponse(id, { code: "core_unavailable", message: "Core v5 is not connected." });
    if (cmd.type === "card.image" && this.onScreen === null && this.programs?.status(NOTE_PLUGIN)) {
      const image = this.noteImages.file(cmd.token);
      if (image) return okResponse(id, image);
    }
    let answer: Answer;
    try {
      if (cmd.type === "plugins.failed" && this.programs && this.onScreen === null && this.compat?.serves(cmd.name)) {
        this.compat.failed(cmd.name, cmd.message);
        this.programData.revoke(cmd.name);
        await this.programs.revoke(cmd.name);
      }
      const owner = cmd.type === "plugins.command" && cmd.name === undefined ? this.compat?.owner(cmd.id) : null;
      const program = cmd.type === "plugins.call" || cmd.type === "plugins.command"
        ? await this.programs?.call(owner ? { ...cmd, name: owner } : cmd, via?.plugin) : null;
      answer = program ?? await this.board?.request(cmd) ?? (cmd.type === "chat.snapshot" ? await this.snapshot(cmd.botId) : await this.answer(cmd));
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

  // -------------------------------------------------------------------------------------------
  // Core v5's own features (`v5-exclusives.ts`)

  /** Before the first snapshot the window holds no epoch (the snapshot carries the view); after `stop` nothing is told. */
  private tell(event: Event): void {
    if (!this.stopped && this.mirror.served) this.mirror.emit(event);
  }

  private machines(): { machines: readonly MachineRow[]; active: string } {
    return this.connection?.machines?.() ?? { machines: [{ id: LOCAL, label: "Local", online: this.online, removable: false }], active: LOCAL };
  }

  private machineConnection(what: "addMachine" | "removeMachine"): V5Connection {
    const connection = this.connection;
    if (this.stopped || !connection?.[what]) throw new Refused("forbidden", "This window shows the local machine only.");
    return connection;
  }

  /**
   * Puts another machine on screen: everything of the old one goes (its bots, chats, waits and surface tabs; a read of it that
   * settles late is dropped), a new epoch makes the renderer take a fresh snapshot, and that snapshot waits for the new machine.
   */
  private async useMachine(machineId: string): Promise<void> {
    const connection = this.connection;
    if (this.stopped || !connection?.use || !connection.machines) throw new Refused("forbidden", "This window shows the local machine only.");
    const listed = connection.machines();
    const row = listed.machines.find((one) => one.id === machineId);
    if (!row) throw new Refused("not_found", `No machine ${JSON.stringify(machineId)}.`);
    if (listed.active === machineId) return;
    this.forgetMachine();
    this.onScreen = machineId === LOCAL ? null : { id: machineId, label: row.label.slice(0, 80) };
    try {
      connection.use(machineId);
    } catch (error) {
      connection.connect();
      throw error;
    } finally {
      this.mirror.bumpEpoch();
      this.scheduleNotice();
    }
  }

  private forgetMachine(): void {
    this.generation += 1;
    this.hideNotice();
    this.online = false;
    this.everReady = false;
    this.firstSnapshotFailed = false;
    this.offlineReason = undefined;
    this.surfacesOn = false;
    this.loading = null;
    this.tracks.clear();
    this.dirty.clear();
    this.listDirty = false;
    this.chains.clear();
    this.renders.clear();
    this.routineBots.clear();
    this.answering.clear();
    if (this.mergeTimer !== undefined) { this.clock.clearTimeout(this.mergeTimer); this.mergeTimer = undefined; }
    for (const wake of [...this.turnWaiters]) wake();
    this.exclusives.clear();
    this.mirror.chats.clear();
    this.mirror.setBots([]);
    this.mirror.served = false;
  }

  /** Restart Local Core: the renderer shows v3's own "core is being replaced" line (`core.swap`) while it runs. */
  private restartCore(): (() => Promise<void>) | string {
    const restart = this.connection?.restartCore?.();
    if (restart === undefined) return "This window has no app-managed Core v5 to restart.";
    if (typeof restart === "string") return restart;
    return async () => {
      this.tell({ type: "core.swap", phase: "updating" });
      try { await restart(); } finally { this.tell({ type: "core.swap", phase: null }); }
    };
  }

  /** Which surfaces the bots granted, once the bot list is read (a machine switch meanwhile drops it). */
  private async readSurfaces(botIds?: readonly string[]): Promise<void> {
    const generation = this.generation;
    await this.loading;
    if (generation !== this.generation || this.stopped) return;
    try { await this.exclusives.readSurfaces(botIds ?? [...this.tracks.keys()]); } catch (error) {
      this.options.audit(`Core v5 surfaces not read: ${errorText(error)}`);
    }
  }

  private withMachine(event: Event): Event {
    return event.type === "bot.updated" ? { ...event, bot: this.machineRow(event.bot) } : event;
  }

  private machineRow(bot: BotView): BotView {
    return this.onScreen ? { ...bot, machine: { ...this.onScreen, online: this.online } } : bot;
  }

  /** Another machine's connection came or went: its bots' rows say so. */
  private retellMachine(): void {
    if (!this.onScreen || !this.mirror.served) return;
    for (const track of this.tracks.values()) this.mirror.emit(this.withMachine({ type: "bot.updated", bot: track.view() }));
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

  private commandHost(): CommandHost {
    return {
      post: (input) => this.post(input),
      track: (botId) => this.stopped ? undefined : this.tracks.get(botId),
      tracks: () => this.tracks.values(),
      store: this.options.store,
      sync: this.sync,
      refresh: (botId) => this.refreshBot(botId),
      refreshList: () => this.refreshList(),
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
      ...(this.programs ? {
        beforeSend: (track: BotTrack, text: string) => this.programs!.beforeSend(programBot(track), text),
        sent: (data: { botId: string; text: string; id: string }) => this.programs!.event("messagePosted", { role: "user", ...data }),
      } : {}),
      watchRoutines: (botId, view) => {
        const state = this.routineBots.get(botId);
        if (state) state.told = JSON.stringify(view);
        else this.routineBots.set(botId, { told: JSON.stringify(view), running: false, again: false });
      },
      settings: this.settingsHost,
      plugins: this.plugins,
      exclusives: this.exclusives,
      ...(this.compat ? { compat: this.compat } : {}),
    };
  }

  private answer(cmd: Command): Promise<Answer> {
    if (cmd.type === "chat.shown") {
      this.show(cmd.botId);
      return Promise.resolve({ ok: true, result: { shown: true } satisfies ResultOf<"chat.shown"> });
    }
    return this.subBots.once(cmd, this.generation, () => answerCommand(cmd, this.commandHost()));
  }
  private async snapshot(botId?: string): Promise<Answer> {
    if (!this.everReady && !(await this.whenReady(this.options.firstReadyWaitMs ?? 15_000))) {
      this.firstSnapshotFailed = true;
      return { ok: false, error: { code: "core_unavailable", message: this.offlineReason ?? "Core v5 is not connected." } };
    }
    await this.loading;
    if (this.stopped) return { ok: false, error: { code: "core_unavailable", message: "The window is closing." } };
    const id = botId ?? [...this.tracks.values()].find((track) => track.project.role === "main")?.botId ?? this.tracks.keys().next().value;
    if (id !== undefined && !this.tracks.has(id) && this.online) await this.refreshList();
    // A listed project whose chat was not read at start (past `startLimit`, or its first read failed): read it now.
    if (id !== undefined && this.tracks.has(id) && !this.mirror.chats.has(id) && this.online) await this.refreshBot(id);
    if (!this.mirror.served) {
      this.mirror.served = true;
      this.mirror.setBots([...this.tracks.values()].map((track) => { track.markTold(); return this.machineRow(track.view()); }));
    }
    const chat = id !== undefined ? this.mirror.chats.get(id) : undefined;
    const view = chat && !this.onScreen && this.programs ? { ...chat, pluginData: this.programData.view(chat.botId) } : chat;
    const result: ResultOf<"chat.snapshot"> = {
      epoch: this.mirror.epoch, seq: this.mirror.seq, bots: this.mirror.bots, imported: null,
      chat: view ? chatSnapshot(view) : null,
      components: this.onScreen === null && this.board ? this.board.infos() : { [HTML_RENDER_COMPONENT]: HTML_RENDER_INFO },
      plugins: this.plugins.view(), settings: this.options.store.settings(), waiting: EMPTY_WAITING,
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
    if (this.stopped || this.offlineReason) return Promise.resolve(false);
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
    if (event.type === "note") {
      const { note } = event;
      if (this.onScreen === null && this.tracks.has(note.botId) && this.programs?.status(NOTE_PLUGIN)) {
        this.tell({
          type: "plugins.emit", plugin: NOTE_PLUGIN, name: "mtime" in note ? "noteChanged" : "noteConflict",
          forBot: note.botId, data: note,
        });
      }
      return;
    }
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
      const retryFirstSnapshot = this.firstSnapshotFailed;
      this.firstSnapshotFailed = false;
      this.online = true;
      this.offlineReason = undefined;
      this.surfacesOn = event.surfaces === true;
      this.hideNotice();
      for (const done of [...this.readyWaiters]) done(true);
      this.retellMachine();
      if (!this.everReady) {
        this.everReady = true;
        const loading = this.loading = Promise.all([this.loadAll(), this.readPlugins()]).then(() => undefined)
          .finally(() => { if (this.loading === loading) this.loading = null; });
        void this.readSurfaces();
        if (retryFirstSnapshot) this.mirror.bumpEpoch();
      } else {
        void this.readPlugins();
        void this.readSurfaces();
        // Back after a loss: everything may have moved meanwhile; the snapshots tell what (events, same epoch).
        this.listDirty = true;
        for (const id of this.tracks.keys()) this.dirty.add(id);
        this.scheduleMerge();
      }
      return;
    }
    if (event.type === "offline") {
      this.online = false;
      if (event.reason && event.reason !== this.offlineReason) {
        this.offlineReason = event.reason;
        this.hideNotice();
        for (const done of [...this.readyWaiters]) done(false);
        if (this.firstSnapshotFailed) this.mirror.bumpEpoch();
      }
      this.scheduleNotice();
      this.retellMachine();
      return;
    }
    if (event.type === "changed") {
      for (const id of event.projectIds) {
        if (this.tracks.has(id)) {
          this.dirty.add(id);
          // The Event Center and surface frames of that bot read again (their data lives beside its chat).
          if (this.surfacesOn) for (const plugin of [V5_EVENTS, V5_SURFACES]) this.tell({ type: "plugins.emit", plugin, name: "changed", forBot: id, data: null });
        } else {
          this.listDirty = true;
        }
      }
      this.scheduleMerge();
      return;
    }
    if (event.type === "refresh") {
      this.listDirty = true;
      for (const id of this.tracks.keys()) this.dirty.add(id);
      this.scheduleMerge();
      void this.readSurfaces();
      return;
    }
    if (event.type === "plugins") {
      void this.readPlugins();
      void this.readSurfaces();
    }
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
    const generation = this.generation;
    const projects = await this.readProjects();
    if (!projects || generation !== this.generation) return;
    for (const project of projects) this.tracks.set(project.id, this.newTrack(project));
    this.programs?.start();
    const first = projects.filter((project, index) => index < (this.options.startLimit ?? 64) || project.pendingSubBotReplies);
    await runLimited(first.map(({ id }) => id), 4, (id) => this.refreshBot(id));
    // Another machine went on screen meanwhile (CS-02): its rows are not this read's to tell.
    if (generation !== this.generation) return;
    tellChildren(this.tracks, this.sync, this.mirror.served);
    if (this.mirror.served) for (const track of this.tracks.values()) track.tellRow(this.sync, true);
  }

  private newTrack(project: PilotProject): BotTrack {
    const head = subBotHead(project, this.options.store.primaryOf(project.id));
    return new BotTrack(project, [head], this.renders, (track, line) => this.board?.project(track, line) ?? line);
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
  private refreshList(): Promise<void> {
    const generation = this.generation;
    const next = this.listQueue.then(() => this.readList(generation));
    this.listQueue = next.catch((error: unknown) => this.options.audit(`Core v5 list refresh failed: ${errorText(error)}`));
    return this.listQueue;
  }

  private async readList(generation: number): Promise<void> {
    if (this.stopped || generation !== this.generation) return;
    const projects = await this.readProjects();
    if (!projects || this.stopped || generation !== this.generation) return;
    const seen = new Set(projects.map((project) => project.id));
    for (const project of projects) {
      const track = this.tracks.get(project.id);
      if (track) {
        track.project = { ...track.project, ...project };
        if (this.mirror.served) track.tellRow(this.sync);
        continue;
      }
      const fresh = this.newTrack(project);
      this.tracks.set(project.id, fresh);
      await this.refreshBot(project.id);
      if (generation !== this.generation) return;
      if (this.mirror.served) fresh.tellRow(this.sync, true);
      void this.readSurfaces([project.id]);
    }
    for (const id of [...this.tracks.keys()]) {
      if (seen.has(id)) continue;
      if (this.onScreen === null && this.programs) {
        this.programs.event("botRemoved", { botId: id });
        this.programData.drop(id);
      }
      this.tracks.delete(id);
      this.exclusives.setTabs(id, null);
      if (this.mirror.served) this.mirror.emit({ type: "bot.removed", botId: id });
      else this.mirror.dropChat(id);
    }
    tellChildren(this.tracks, this.sync, this.mirror.served);
  }

  /** Reads one project's snapshot and tells what changed; one at a time per bot, in order. */
  private refreshBot(botId: string): Promise<void> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const generation = this.generation;
    const next = previous.then(async () => {
      if (this.stopped || generation !== this.generation) return;
      const result = await this.post({ type: "snapshot", id: botId });
      const track = this.tracks.get(botId);
      if (!track || this.stopped || generation !== this.generation) return;
      if (!result.ok) {
        if (result.status === 404) {
          this.listDirty = true;
          if (track.project.parentId) this.scheduleMerge();
        }
        else this.options.audit(`Core v5 snapshot of ${JSON.stringify(botId)} not read (${result.status})`);
        return;
      }
      const snapshot = result.value as PilotSnapshot;
      await Promise.all([track.loadRenders(snapshot.messages), this.board?.prepare(track)]);
      // The bot or the machine went while its documents were read (CS-02): this snapshot is not to be told.
      if (this.tracks.get(botId) !== track || this.stopped || generation !== this.generation) return;
      track.applySnapshot(snapshot, this.sync);
      if (track.project.parentId) tellChildren(this.tracks, this.sync, this.mirror.served);
      if (snapshot.subBotReplies?.length) this.subBots.apply(snapshot, track, this.commandHost(), this.options.audit);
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
    const generation = this.generation;
    state.running = true;
    try {
      do {
        state.again = false;
        const view = await readRoutines(botId, { post: (input) => this.post(input), sync: this.sync });
        // Re-checked after the read (CS-02): a bot of the same id on a machine switched to meanwhile is not this one.
        if (this.stopped || generation !== this.generation || !this.tracks.has(botId)) return;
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
    const text = this.offlineReason ?? noticeText(model);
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

const LOCAL = "local";

/**
 * A virtual plugin's frame, or a v3 built-in's whose web part this window serves (`served`), asking about its own panel, call
 * or command: the only requests made in a plugin's name here.
 */
export function ownRequest(cmd: Command, via: RequestVia, served: (name: string) => boolean = () => false): boolean {
  if (!isVirtual(via.plugin) && !served(via.plugin)) return false;
  if (cmd.type === "plugins.call" || cmd.type === "plugins.panel") return cmd.name === via.plugin;
  if (cmd.type === "plugins.command") return cmd.name === via.plugin && cmd.id.startsWith(`${via.plugin}.`);
  return false;
}

function chatSnapshot(chat: ChatView): ChatSnapshot {
  return {
    botId: chat.botId, messages: chat.messages, running: chat.running, live: chat.live,
    runs: (chat.runs ?? []).map((run) => ({ turnId: run.turnId, messageId: run.messageId, live: run.live, ...(run.head ? { head: run.head } : {}) })),
    heads: null,
    ...(chat.pluginData ? { pluginData: chat.pluginData } : {}),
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
