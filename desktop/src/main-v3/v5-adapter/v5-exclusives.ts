// Core v5's own features on the real v3 window, as virtual plugins ("only more, never less", plan §6). Four rows the window
// adds to its `PluginsView` and registers in v3's existing slots, so v3's renderer draws them with no change of its own:
//   events    AI Event Center: a chat header button (popover) and a right panel block, over `/api/bots/:id/event-center` and its
//             decisions (`eventCenter` / `eventResolve`).
//   surfaces  Surface OS: one main tab per Core v5 surface a project granted (`surfaceCatalog`), shown only on those bots
//             (`forRole: "marked"`), over `surfaceView` / `surfaceThread` / `surfaceSend`.
//   updates   Three-tier hot update: a Settings page and command palette entries for Reload Plugins (`POST /api/plugins/reload`),
//             Reload UI (the window loads its page again) and Restart Local Core (the app-managed sidecar, told as `core.swap`).
//   machines  SSH machines: a block in the sidebar gear's popover listing `machines.json`'s machines, which one this window
//             shows, and adding, removing or switching one (`V5Connection.machines`).
// Their web parts come from `v5-frames.ts` (`plugins.panel`); their frames' `ccb.call`s (`plugins.call`) and the palette's
// commands (`plugins.command`) are answered here. Their names are reserved: a v3 built-in or Core v5 plugin of the same name is
// shown as a broken row instead (a row is never dropped without a word, CS-14).
import { z } from "zod";
import type { PluginsView, PluginView } from "../../contract";
import { pilotId, pilotPluginId, type PilotInput, type PilotResult } from "../../contract/pilot";
import { eventCenter as eventCenterPage, surfaceCatalog } from "../../contract/pilot-surfaces";
import { errorText } from "../../core/error-text";
import { fail, ok, statusError, type Answer } from "./answer";
import { eventCenterSource, machinesSource, surfaceSource, updatesSource } from "./v5-frames";

/** v3's own plugin prefix; the virtual plugins' names are built from it once, here (the window's declaration of them). */
const OWN = "botling.";
export const V5_EVENTS = `${OWN}v5-events`;
export const V5_SURFACES = `${OWN}v5-surfaces`;
export const V5_UPDATES = `${OWN}v5-updates`;
export const V5_MACHINES = `${OWN}v5-machines`;
export const VIRTUAL_NAMES: readonly string[] = [V5_EVENTS, V5_SURFACES, V5_UPDATES, V5_MACHINES];
export const isVirtual = (name: string): boolean => VIRTUAL_NAMES.includes(name);

export const EVENTS_BELL = "bell";
export const EVENTS_PANEL = "center";
export const UPDATES_PAGE = "updates";
export const MACHINES_BLOCK = "machines";
const TAB_PREFIX = "s.";
export const UPDATE_COMMANDS = {
  reloadPlugins: `${V5_UPDATES}.reloadPlugins`,
  reloadUi: `${V5_UPDATES}.reloadUi`,
  restartCore: `${V5_UPDATES}.restartCore`,
} as const;

/** One machine as the selector lists it. */
export interface MachineRow { id: string; label: string; online: boolean; removable: boolean }
/** What a new SSH machine is (written to `machines.json` after the same checks the loader makes). */
export interface MachineInput { id: string; label: string; host: string; port: string; socket: string }

/** A host refusal with the contract code it answers (a machine that does not pass the checks, the machine on screen). */
export class Refused extends Error {
  constructor(readonly code: "bad_request" | "forbidden" | "not_found" | "conflict", message: string) { super(message); }
}

/** What the virtual plugins need of the client (`XHost`, plan S4). */
export interface ExclusivesHost {
  post(input: PilotInput): Promise<PilotResult>;
  /** The bot is a project of the machine this window shows now. */
  hasBot(botId: string): boolean;
  /** Core v5 offers Surface OS and the Event Center on this connection (`ready{surfaces}`; never over SSH). */
  surfaces(): boolean;
  newId(): string;
  reloadPlugins(): Promise<{ rejected: readonly string[]; reloaded: boolean }>;
  /** Null: this window cannot reload its page from here. */
  readonly reloadUi: (() => Promise<boolean>) | null;
  /** How to restart the app-managed local Core v5 now, or why it cannot be (an outside one, another machine on screen). */
  restartCore(): (() => Promise<void>) | string;
  machines(): { machines: readonly MachineRow[]; active: string };
  useMachine(id: string): Promise<void>;
  addMachine(input: MachineInput): void;
  removeMachine(id: string): void;
  reconnect(): void;
  /** The view changed (granted surfaces): the plugin list is told again. */
  changed(): void;
  audit(entry: string): void;
}

/** One granted surface of one bot. */
interface SurfaceTab { surfaceId: string; title: string }

const clip = (text: string, max: number): string => text.slice(0, max);
const BotParam = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const Params = {
  center: z.strictObject({ botId: BotParam, before: z.int().positive().optional() }),
  resolve: z.strictObject({ botId: BotParam, decisionId: pilotId, optionId: pilotId, expectedVersion: z.int().min(1).max(Number.MAX_SAFE_INTEGER - 2) }),
  view: z.strictObject({ botId: BotParam, surfaceId: pilotPluginId, entityId: pilotId.optional() }),
  send: z.strictObject({ botId: BotParam, surfaceId: pilotPluginId, entityId: pilotId.optional(), text: z.string().min(1).max(8_192) }),
  empty: z.strictObject({}),
  machine: z.strictObject({ id: pilotId }),
  add: z.strictObject({
    id: pilotId, label: z.string().trim().min(1).max(80), host: z.string().trim().min(1).max(300),
    port: z.string().trim().min(1).max(5), socket: z.string().trim().min(1).max(200),
  }),
};

const SURFACES_OFF = "Core v5 does not offer surfaces on this connection (it needs BOTLING_ENABLE_SURFACES=1 and the local machine).";
const NOT_A_BOT = (botId: string) => `No bot ${JSON.stringify(botId)} on the machine this window shows.`;

function row(name: string, title: string, description: string, extra: Partial<PluginView> = {}): PluginView {
  return {
    name, title, version: "", description, enabled: true, failure: null, hostState: "none", installedFrom: "core-v5:virtual",
    builtIn: true, permissions: [], parts: [], settings: [], commands: [], panels: [], ...extra,
  };
}

/** The virtual plugins: their rows and the state their views depend on. */
export class V5Exclusives {
  private readonly tabs = new Map<string, readonly SurfaceTab[]>();
  private readonly resolving = new Set<string>();
  private lastReload: { at: number; rejected: readonly string[] } | null = null;
  private restarting: Promise<void> | null = null;
  private generation = 0;

  constructor(private readonly host: ExclusivesHost, private readonly now: () => number = Date.now) {}

  /** The base view with the virtual rows and their slots added after the base's own (the base keeps every row it had). */
  extend(base: PluginsView): PluginsView {
    const plugins = base.plugins.filter((plugin) => !isVirtual(plugin.name));
    const broken = [...base.broken];
    for (const plugin of base.plugins) {
      if (isVirtual(plugin.name)) broken.push({ folder: plugin.name, problems: ["Its name is reserved for a Core v5 feature of this window; this copy is not used."] });
    }
    const keep = <T extends { plugin: string }>(list: readonly T[] | undefined): T[] => (list ?? []).filter((entry) => !isVirtual(entry.plugin));
    const { tabs, skipped } = this.mainTabs();
    const updates = UPDATE_COMMANDS;
    const virtual = [
      row(V5_EVENTS, "Event Center", "Core v5's AI Event Center: events by priority and the decisions waiting on you.",
        { panels: [{ id: EVENTS_BELL, title: "Event Center" }, { id: EVENTS_PANEL, title: "Event Center" }] }),
      row(V5_SURFACES, "Surfaces", "Core v5's Surface OS: a tab for each surface a project granted.",
        { panels: tabs.slice(0, 20).map((tab) => ({ id: tab.id, title: tab.title })), ...(skipped.length ? { skipped: skipped.slice(0, 50) } : {}) }),
      row(V5_UPDATES, "Hot Update", "Reload Core v5's plugins, this window's page, or the local Core v5.", {
        commands: [
          { id: updates.reloadPlugins, title: "Reload Plugins", registered: true },
          { id: updates.reloadUi, title: "Reload UI", registered: true },
          { id: updates.restartCore, title: "Restart Local Core", registered: true },
        ],
        panels: [{ id: UPDATES_PAGE, title: "Hot Update" }],
      }),
      row(V5_MACHINES, "Machines", "The machines this window can show over SSH (machines.json).", { panels: [{ id: MACHINES_BLOCK, title: "Machines" }] }),
    ];
    const room = Math.max(0, 200 - plugins.length);
    for (const dropped of virtual.slice(room)) broken.push({ folder: dropped.name, problems: ["More plugins than the window lists (200)."] });
    return {
      ...base,
      plugins: [...plugins, ...virtual.slice(0, room)],
      broken: broken.slice(0, 200),
      chatHeaderViews: [...keep(base.chatHeaderViews), { plugin: V5_EVENTS, id: EVENTS_BELL, title: "Event Center" }].slice(0, 5),
      rightPanelSections: [...keep(base.rightPanelSections), { plugin: V5_EVENTS, id: EVENTS_PANEL, title: "Event Center", forRole: "any" as const }].slice(0, 20),
      mainTabs: [...keep(base.mainTabs), ...tabs].slice(0, 50),
      settingsSections: [...keep(base.settingsSections), { plugin: V5_UPDATES, id: UPDATES_PAGE, title: "Hot Update", terms: "reload plugins ui restart core hot update" }].slice(0, 20),
      quickSettings: [...keep(base.quickSettings), { plugin: V5_MACHINES, id: MACHINES_BLOCK, title: "Machines" }].slice(0, 10),
      menus: [...keep(base.menus), ...([
        [updates.reloadPlugins, "Reload Plugins", "grid"], [updates.reloadUi, "Reload UI", "refresh"], [updates.restartCore, "Restart Local Core", "chip"],
      ] as const).map(([command, title, icon]) => ({ menu: "commandPalette" as const, command, plugin: V5_UPDATES, title, icon }))].slice(0, 200),
    };
  }

  /** One main tab per granted surface id, shown on the bots that granted it; ids too long for a tab id are named in `skipped`. */
  private mainTabs(): { tabs: NonNullable<PluginsView["mainTabs"]>; skipped: string[] } {
    const bySurface = new Map<string, { title: string; bots: string[] }>();
    for (const [botId, list] of this.tabs) {
      for (const tab of list) {
        const entry = bySurface.get(tab.surfaceId);
        if (entry) entry.bots.push(botId);
        else bySurface.set(tab.surfaceId, { title: tab.title, bots: [botId] });
      }
    }
    const tabs: NonNullable<PluginsView["mainTabs"]> = [];
    const skipped: string[] = [];
    for (const [surfaceId, { title, bots }] of bySurface) {
      const id = TAB_PREFIX + surfaceId;
      if (id.length > 100) { skipped.push(clip(`Surface ${surfaceId}: its id is too long for a tab.`, 2_000)); continue; }
      tabs.push({ plugin: V5_SURFACES, id, title: clip(title || surfaceId, 200), icon: "grid", forRole: "marked", bots: bots.slice(0, 500) });
    }
    for (const dropped of tabs.slice(50)) skipped.push(clip(`Surface ${dropped.id.slice(TAB_PREFIX.length)}: more tabs than the window shows (50).`, 2_000));
    return { tabs: tabs.slice(0, 50), skipped };
  }

  /** The surfaces a bot granted (null: forget it). The plugin list is told again when they changed. */
  setTabs(botId: string, tabs: readonly SurfaceTab[] | null): void {
    const before = JSON.stringify(this.tabs.get(botId) ?? []);
    if (tabs && tabs.length) this.tabs.set(botId, tabs); else this.tabs.delete(botId);
    if (JSON.stringify(tabs ?? []) !== before) this.host.changed();
  }

  /** Another machine on screen, or Core v5 lost its surfaces: no tab of the old projects stays. */
  clear(): void {
    this.generation += 1;
    if (!this.tabs.size) return;
    this.tabs.clear();
    this.host.changed();
  }

  /** Reads which surfaces these bots granted (four at a time); a bot whose catalog cannot be read keeps no tab. */
  async readSurfaces(botIds: readonly string[]): Promise<void> {
    const generation = this.generation;
    if (!this.host.surfaces()) { this.clear(); return; }
    let next = 0;
    const lane = async () => {
      while (next < botIds.length) {
        const botId = botIds[next++]!;
        const result = await this.host.post({ type: "surfaceCatalog", id: botId });
        // Re-checked after the read (CS-02): the machine may have changed, or the bot gone, meanwhile.
        if (generation !== this.generation || !this.host.hasBot(botId)) continue;
        if (!result.ok) {
          if (result.status !== 404) this.host.audit(`Core v5 surfaces of ${JSON.stringify(botId)} not read (${result.status})`);
          this.setTabs(botId, null);
          continue;
        }
        const parsed = surfaceCatalog.safeParse(result.value);
        if (!parsed.success) { this.setTabs(botId, null); continue; }
        this.setTabs(botId, parsed.data.filter((entry) => entry.granted && entry.surfaceId !== "chat" && entry.view?.kind !== "chat")
          .map((entry) => ({ surfaceId: entry.surfaceId, title: entry.title })));
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, botIds.length) }, lane));
  }

  /** `plugins.panel` for a virtual plugin: its web part; null when the name is not one. */
  panel(name: string, panel: string): Answer | null {
    if (!isVirtual(name)) return null;
    const source = name === V5_EVENTS ? (panel === EVENTS_BELL || panel === EVENTS_PANEL ? eventCenterSource([EVENTS_BELL, EVENTS_PANEL]) : null)
      : name === V5_SURFACES ? (panel.startsWith(TAB_PREFIX) && pilotPluginId.safeParse(panel.slice(TAB_PREFIX.length)).success
        ? surfaceSource(panel, panel.slice(TAB_PREFIX.length)) : null)
        : name === V5_UPDATES ? (panel === UPDATES_PAGE ? updatesSource(panel) : null)
          : panel === MACHINES_BLOCK ? machinesSource(panel) : null;
    if (source === null) return fail("not_found", `${name} has no panel ${JSON.stringify(panel)}.`);
    return ok({ title: name === V5_EVENTS ? "Event Center" : name === V5_UPDATES ? "Hot Update" : name === V5_MACHINES ? "Machines" : "Surface", source, settings: {} });
  }

  /** `plugins.call` from a virtual plugin's frame; null when the name is not one. */
  async call(name: string, method: string, params: unknown): Promise<Answer | null> {
    if (!isVirtual(name)) return null;
    try {
      const answer = name === V5_EVENTS ? await this.events(method, params) : name === V5_SURFACES ? await this.surface(method, params)
        : name === V5_UPDATES ? await this.updates(method, params) : await this.machineCall(method, params);
      return answer.ok ? ok({ result: answer.result }) : answer;
    } catch (error) {
      if (error instanceof Refused) return fail(error.code, `${name}.${method}: ${error.message}`);
      if (error instanceof z.ZodError) return fail("bad_request", `${name}.${method}: ${error.issues[0]?.message ?? "bad parameters"}.`);
      return fail("internal", `${name}.${method}: ${errorText(error)}`);
    }
  }

  /** `plugins.command` for a virtual plugin's command (the command palette); null when the id is not one of theirs. */
  async command(id: string): Promise<Answer | null> {
    if (!VIRTUAL_NAMES.some((name) => id.startsWith(`${name}.`))) return null;
    const method = id === UPDATE_COMMANDS.reloadPlugins ? "reloadPlugins" : id === UPDATE_COMMANDS.reloadUi ? "reloadUi"
      : id === UPDATE_COMMANDS.restartCore ? "restartCore" : null;
    if (method === null) return fail("not_found", `No command ${JSON.stringify(id)}.`);
    return (await this.call(V5_UPDATES, method, {})) ?? fail("not_found", `No command ${JSON.stringify(id)}.`);
  }

  private bot(botId: string): Answer | null {
    return this.host.hasBot(botId) ? null : fail("not_found", NOT_A_BOT(botId));
  }

  private async events(method: string, params: unknown): Promise<Answer> {
    if (method === "center") {
      const { botId, before } = Params.center.parse(params);
      const missing = this.bot(botId);
      if (missing) return missing;
      if (!this.host.surfaces()) return ok({ available: false, reason: SURFACES_OFF });
      const result = await this.host.post({ type: "eventCenter", id: botId, ...(before ? { before } : {}) });
      if (!result.ok) return statusError(result.status, "The Event Center was not read");
      const page = eventCenterPage.safeParse(result.value);
      return page.success ? ok({ available: true, page: page.data }) : fail("internal", "Core v5's Event Center answer cannot be read.");
    }
    if (method === "resolve") {
      const { botId, decisionId, optionId, expectedVersion } = Params.resolve.parse(params);
      const missing = this.bot(botId);
      if (missing) return missing;
      if (!this.host.surfaces()) return fail("forbidden", SURFACES_OFF);
      // A double tap sends one decision (CS-11); Core v5's expected version refuses a decision already taken.
      const key = `${botId}\u0000${decisionId}`;
      if (this.resolving.has(key)) return fail("conflict", "This decision is being sent already.");
      this.resolving.add(key);
      try {
        const result = await this.host.post({ type: "eventResolve", id: botId, decisionId, optionId, expectedVersion, requestId: this.host.newId() });
        return result.ok ? ok({ decision: result.value }) : statusError(result.status, "The decision was not taken");
      } finally {
        this.resolving.delete(key);
      }
    }
    return fail("not_found", `No method ${JSON.stringify(method)}.`);
  }

  private async surface(method: string, params: unknown): Promise<Answer> {
    if (method === "view") {
      const { botId, surfaceId, entityId } = Params.view.parse(params);
      const missing = this.bot(botId);
      if (missing) return missing;
      if (!this.host.surfaces()) return ok({ available: false, reason: SURFACES_OFF });
      const granted = (this.tabs.get(botId) ?? []).find((tab) => tab.surfaceId === surfaceId);
      if (!granted) return ok({ available: false, reason: "This project has not granted this surface." });
      const target = { surfaceId, ...(entityId ? { entityId } : {}) };
      const [view, thread] = await Promise.all([
        this.host.post({ type: "surfaceView", id: botId, target }), this.host.post({ type: "surfaceThread", id: botId, target }),
      ]);
      if (!view.ok) return statusError(view.status, "The surface was not read");
      return ok({ available: true, title: granted.title, view: view.value, thread: thread.ok ? thread.value : null });
    }
    if (method === "send") {
      const { botId, surfaceId, entityId, text } = Params.send.parse(params);
      const missing = this.bot(botId);
      if (missing) return missing;
      if (!this.host.surfaces()) return fail("forbidden", SURFACES_OFF);
      if (!(this.tabs.get(botId) ?? []).some((tab) => tab.surfaceId === surfaceId)) return fail("forbidden", "This project has not granted this surface.");
      const target = { surfaceId, ...(entityId ? { entityId } : {}) };
      const result = await this.host.post({ type: "surfaceSend", id: botId, target, requestId: this.host.newId(), text });
      return result.ok ? ok({ receipt: result.value }) : statusError(result.status, "The message was not sent");
    }
    return fail("not_found", `No method ${JSON.stringify(method)}.`);
  }

  private async updates(method: string, params: unknown): Promise<Answer> {
    Params.empty.parse(params ?? {});
    const restart = this.host.restartCore();
    if (method === "status") {
      return ok({
        canReloadUi: this.host.reloadUi !== null, canRestartCore: typeof restart === "function",
        restartNote: typeof restart === "string" ? restart : "", lastReload: this.lastReload,
      });
    }
    if (method === "reloadPlugins") {
      const { rejected, reloaded } = await this.host.reloadPlugins();
      if (!reloaded) return fail("core_unavailable", "Core v5 did not reload its plugins.");
      this.lastReload = { at: this.now(), rejected: rejected.slice(0, 200) };
      return ok({ rejected: this.lastReload.rejected });
    }
    if (method === "reloadUi") {
      if (!this.host.reloadUi) return fail("forbidden", "This window cannot reload its page from here.");
      return ok({ reloaded: await this.host.reloadUi() });
    }
    if (method === "restartCore") {
      if (typeof restart === "string") return fail("forbidden", restart);
      // One restart at a time: a second press joins the one running (CS-11).
      this.restarting ??= restart().finally(() => { this.restarting = null; });
      await this.restarting;
      return ok({ restarted: true });
    }
    return fail("not_found", `No method ${JSON.stringify(method)}.`);
  }

  private async machineCall(method: string, params: unknown): Promise<Answer> {
    if (method === "list") { Params.empty.parse(params ?? {}); return ok(this.host.machines()); }
    if (method === "reconnect") { Params.empty.parse(params ?? {}); this.host.reconnect(); return ok(this.host.machines()); }
    if (method === "use") {
      const { id } = Params.machine.parse(params);
      if (!this.host.machines().machines.some((one) => one.id === id)) return fail("not_found", `No machine ${JSON.stringify(id)}.`);
      await this.host.useMachine(id);
      return ok(this.host.machines());
    }
    if (method === "add") {
      this.host.addMachine(Params.add.parse(params));
      return ok(this.host.machines());
    }
    if (method === "remove") {
      const { id } = Params.machine.parse(params);
      this.host.removeMachine(id);
      return ok(this.host.machines());
    }
    return fail("not_found", `No method ${JSON.stringify(method)}.`);
  }
}
