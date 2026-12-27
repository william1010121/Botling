// The object a plugin's `activate(api)` receives (plugin-platform.md §4.2): one per plugin, its name
// bound in. `BotlingApi` is the 3.x name; `CcbHost` (2.x) is the same object, so old plugins keep
// working: its old members (`name`, `notify`, `web.handle`, `storage.dir`) stay beside the new.
// What needs Botling is asked over the host's JSON-RPC (`request`, `notify`), always naming the plugin;
// the core checks every ask (desktop/src/core/plugins/index.ts). `exec` and `spawn` run here.
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../../../desktop/src/core/durable/atomic";
import { exec, spawn } from "./exec";
import { EVENT_NAMES, WORKSPACE_EVENT } from "./api-types";
import type {
  AgyQuota, AgyUsage, AgyWorker, AppSettingKey, AppState, BotInfo, BotNote, BotSummary, ChatData, CommandRun, CurrentChat,
  DepBoard, Dispose, EngineCli, JSONValue, Keybinding, NoteAsset, NoteCardState, NoteComponent, NoteLocalized, NoteOutline, NoteParsed, NoteSave,
  RoutinesList, SessionBot, TaskView, UsageView, WaitingView,
} from "./api-types";
import { addTableMethods, clientFor } from "./api-table";
import type { BotlingApi, HostSide, Loaded } from "./api-types-botling";

// Everything api.ts exported before the split is still exported from here (the types and constants live in the two files below).
export * from "./api-types";
export * from "./api-types-botling";

/** A request whose promise a plugin may ignore (2.x `bots.send` returned nothing): no unhandled rejection then. */
function quiet<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

export function createApi(host: HostSide, plugin: Loaded): BotlingApi {
  const name = plugin.spec.name;
  const own = (dispose: Dispose): Dispose => {
    if (host.own) return host.own(plugin, dispose);
    plugin.disposers.push(dispose);
    return dispose;
  };
  const remove = <T>(list: T[], item: T) => own(() => {
    const at = list.indexOf(item);
    if (at !== -1) list.splice(at, 1);
  });
  const announceLater = () => host.announceLater(plugin);
  // The code this instance was loaded from: a request says so, and the core refuses one from code it has since replaced.
  const code = plugin.spec.fingerprint;
  const ask = (method: string, params: Record<string, JSONValue> = {}) => host.request(method, { ...params, plugin: name, code });
  const calls = clientFor(ask);
  const limit = (opts: { limit?: number } | undefined) => (opts?.limit === undefined ? {} : { limit: opts.limit });
  let stored: Record<string, unknown> | null = null;
  const storageFile = join(plugin.spec.storageDir, "storage.json");
  let keepFile = false; // a damaged file that could not be renamed is never written over
  // Only a missing file is empty; every other read error is thrown, so nothing is saved over a file nobody has read.
  const storage = (): Record<string, unknown> => {
    if (stored) return stored;
    let text: string;
    try { text = readFileSync(storageFile, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return (stored = {});
    }
    let value: unknown;
    try { value = JSON.parse(text); } catch { value = undefined; } // damaged: set aside below
    if (value && typeof value === "object" && !Array.isArray(value)) return (stored = value as Record<string, unknown>);
    // Each damaged file gets a backup of its own; a rename replaces silently, so the name must be free.
    let backup = `${storageFile}.bad-${Date.now()}`;
    while (existsSync(backup)) backup += "-1";
    try { renameSync(storageFile, backup); } catch { keepFile = true; }
    host.notify("log", { plugin: name, text: keepFile
      ? `storage.json is damaged and could not be renamed in ${plugin.spec.storageDir}: left as it is, nothing is saved`
      : `storage.json was damaged: kept as ${backup}, starting empty` });
    return (stored = {});
  };
  mkdirSync(plugin.spec.storageDir, { recursive: true });
  const expose = (method: string, fn: (params: unknown) => unknown, opts?: { readOnly?: boolean }): Dispose => {
    plugin.web.set(method, fn);
    plugin.exposed.add(method);
    if (opts?.readOnly === true) plugin.readOnlyExposed.add(method);
    else plugin.readOnlyExposed.delete(method);
    announceLater();
    return own(() => {
      plugin.web.delete(method);
      plugin.exposed.delete(method);
      plugin.readOnlyExposed.delete(method);
      announceLater();
    });
  };
  const notify = (text: string, opts: { level?: string; actions?: { title: string; command: string }[] } = {}) =>
    host.notify("notify", { plugin: name, text: String(text), ...(opts.level ? { level: opts.level } : {}), ...(opts.actions?.length ? { actions: opts.actions } : {}) });
  const subscriptions: Dispose[] = [];
  own(() => { for (const dispose of subscriptions.splice(0).reverse()) { try { dispose(); } catch { /* the rest still go */ } } });
  own(() => plugin.children.endAll());
  const where = { get cwd() { return plugin.spec.storageDir; } };

  const api: BotlingApi = addTableMethods({
    plugin: {
      name, version: plugin.spec.version, dir: plugin.spec.dir ?? dirname(plugin.spec.main), storageDir: plugin.spec.storageDir,
      ...(plugin.spec.appDataDir ? { appDataDir: plugin.spec.appDataDir } : {}),
    },
    subscriptions,
    name,
    exec: (command, opts = {}) => exec(String(command), opts, where, plugin.children),
    spawn: (file, args, opts = {}) => spawn(String(file), (args ?? []).map(String), opts, where, plugin.children),
    bots: {
      list: async () => (await ask("bots.list")) as BotInfo[],
      folder: async (botId) => (await ask("bots.folder", { bot: botId })) as string | null,
      send: (botId, text, opts = {}) => quiet(ask("bots.send", { bot: botId, text, as: opts.as === "user" ? "user" : "plugin" }) as Promise<{ messageId: string }>),
      wake: async (botId, prompt) => { await ask("bots.wake", { bot: botId, ...(prompt === undefined ? {} : { prompt }) }); },
      interrupt: async (botId) => { await ask("bots.interrupt", { bot: botId }); },
      create: async (bot) => (await ask("bots.create", { name: bot?.name, job: bot?.job, avatar: bot?.avatar, parent: bot?.parent, instructions: bot?.instructions, delegation: bot?.delegation })) as BotInfo,
      onReply: (fn) => {
        plugin.replyListeners.push(fn);
        return remove(plugin.replyListeners, fn);
      },
    },
    hooks: {
      beforeSend: (fn) => {
        plugin.beforeSend.push(fn);
        announceLater();
        return remove(plugin.beforeSend, fn);
      },
      afterReply: (fn) => {
        plugin.afterReply.push(fn);
        announceLater();
        return remove(plugin.afterReply, fn);
      },
    },
    commands: {
      register: (id, run) => {
        plugin.commands.set(id, run);
        announceLater();
        return own(() => plugin.commands.delete(id));
      },
    },
    keybindings: {
      list: async () => (await ask("keybindings.list")) as Keybinding[],
      set: async (command, key) => (await ask("keybindings.set", { command, key })) as { ok: true } | { ok: false; conflict: string },
    },
    routines: {
      add: async (botId, cron, task) => { await ask("routines.add", { bot: botId, cron, task }); },
      list: async (botId) => (await ask("routines.list", { bot: botId })) as RoutinesList,
      change: async (botId, operation, id) => (await ask("routines.change", { bot: botId, operation, id })) as RoutinesList,
    },
    usage: { view: async () => (await ask("usage.view")) as UsageView },
    plugins: { deps: async () => (await ask("plugins.deps")) as DepBoard },
    app: {
      state: async () => (await ask("app.state")) as AppState,
      installAndRestart: async (command, log) => { await ask("app.installAndRestart", { command, log }); },
      captureWindow: async () => (await ask("app.captureWindow")) as string | null,
      card: async (text, opts = {}) => ((await ask("app.card", { text, ...(opts.choices ? { choices: opts.choices } : {}), ...(opts.source ? { source: opts.source } : {}), ...(opts.install ? { install: opts.install } : {}) })) as { index: number } | null)?.index ?? null,
      tell: async (bot, kind, text, files) => { await ask("app.tell", { bot, kind, text, ...(files?.length ? { files } : {}) }); },
      briefing: async (briefing) => { await ask("app.briefing", { briefing }); },
    },
    studio: { request: async (method, params) => ask(`studio.${String(method)}`, (params ?? {}) as Record<string, JSONValue>) },
    notes: {
      read: async (botId) => (await ask("notes.read", { bot: botId })) as BotNote,
      write: async (botId, text, opts = {}) => (await ask("notes.write", { bot: botId, text, ...(opts.base === undefined ? {} : { base: opts.base }) })) as NoteSave,
      importAsset: async (botId, source) => (await ask("notes.importAsset", { bot: botId, ...("path" in source ? { path: source.path } : { data: source.data, name: source.name }) })) as NoteAsset & { url: string },
      assetUrls: async (botId, refs) => (await ask("notes.assetUrls", { bot: botId, refs })) as Record<string, string | null>,
      localizeImages: async (botId, opts = {}) => (await ask("notes.localizeImages", { bot: botId, ...(opts.base === undefined ? {} : { base: opts.base }) })) as NoteLocalized,
      parse: async (text, picks, opts = {}) => (await ask("notes.parse", { text, ...(picks ? { picks } : {}), ...(opts.lines ? { lines: true } : {}) })) as NoteParsed,
      outline: async (botId, opts = {}) => (await ask("notes.outline", { bot: botId, ...(opts.text === undefined ? {} : { text: opts.text }) })) as NoteOutline,
      mode: async (botId, mode) => (await ask("notes.mode", { bot: botId, ...(mode ? { mode } : {}) })) as { mode: "db" | "file"; reason: string | null },
      components: async (botId) => (await ask("notes.components", { bot: botId })) as { folder: string; readOnly: boolean; components: NoteComponent[] },
      cards: async (botId, opts = {}) => (await ask("notes.cards", { bot: botId, ...(opts.text === undefined ? {} : { text: opts.text }) })) as NoteCardState[],
      runCard: async (botId, key, opts = {}) => (await ask("notes.runCard", { bot: botId, key, ...(opts.force ? { force: true } : {}), ...(opts.text === undefined ? {} : { text: opts.text }) })) as { started: boolean; needsApproval: { command: string; folder: string; card: string } | null },
    },
    sessions: {
      setFolder: async (botId, folder, reason) => { await ask("sessions.folder", { bot: botId, folder, ...(reason ? { reason } : {}) }); },
      syncFolders: async (folders) => { await ask("sessions.folders", { folders }); },
      bots: async () => (await ask("sessions.bots")) as SessionBot[],
    },
    workspace: {
      bots: async () => (await ask("workspace.bots")) as BotSummary[],
      memory: async (botId) => (await ask("workspace.memory", { bot: botId })) as never,
      tasks: async (botId, opts) => (await ask("workspace.tasks", { bot: botId, ...limit(opts) })) as TaskView[],
      taskHistory: async (botId, days) => (await ask("workspace.taskHistory", { bot: botId, days })) as never,
      results: async (botId, opts) => (await ask("workspace.results", { bot: botId, ...limit(opts) })) as never,
      waiting: async () => (await ask("workspace.waiting")) as WaitingView,
      ignoreWaiting: async (botId, text) => { await ask("workspace.ignoreWaiting", { bot: botId, text }); },
      pendingApprovals: async (botId) => (await ask("workspace.pendingApprovals", { bot: botId })) as never,
      face: async (botId, look) => (await ask("workspace.face", { bot: botId, look })) as string,
      current: async () => (await ask("workspace.current")) as CurrentChat | null,
      agyUsage: async (sessionId) => (await ask("workspace.agyUsage", { sessionId })) as AgyUsage | null,
      agyWorkers: async (sessionId) => (await ask("workspace.agyWorkers", { sessionId })) as AgyWorker[],
      agyWorkerUsage: async (workerId) => (await ask("workspace.agyWorkerUsage", { workerId })) as AgyUsage | null,
      agyQuota: async () => (await ask("workspace.agyQuota")) as AgyQuota,
      component: async (botId, name, spec) => (await ask("workspace.component", { bot: botId, name, ...(spec?.data !== undefined ? { data: spec.data } : {}), ...(spec?.command !== undefined ? { command: spec.command } : {}) })) as never,
      onChange: (fn) => {
        const list = plugin.events.get(WORKSPACE_EVENT) ?? [];
        list.push(fn as (data: unknown) => void);
        plugin.events.set(WORKSPACE_EVENT, list);
        // Botling starts watching when told, so it is told before any read this plugin makes next:
        // what that read gives is then never older than the watch's start.
        host.announceNow(plugin);
        const off = remove(list, fn as (data: unknown) => void);
        return own(() => { off(); announceLater(); });
      },
    },
    replyTags: {
      on: (tag, fn) => {
        const list = plugin.replyTags.get(String(tag)) ?? [];
        list.push(fn);
        plugin.replyTags.set(String(tag), list);
        return remove(list, fn);
      },
    },
    approvals: {
      check: async (botId, command) => (await ask("approvals.check", { bot: botId, command })) as { folder: string; approved: boolean },
      state: async (botId, command, key) => (await ask("approvals.state", { bot: botId, command, key })) as CommandRun,
      run: async (botId, command, key, opts) => (await ask("approvals.run", { bot: botId, command, key, ...(opts?.minIntervalMs === undefined ? {} : { minIntervalMs: opts.minIntervalMs }) })) as CommandRun & { started: boolean },
    },
    live: {
      watch: (botId, view, sources) => calls["live.watch"]({ bot: botId, view, sources }),
      unwatch: async (view) => { await calls["live.unwatch"]({ view }); },
    },
    cards: {
      library: (botId) => calls["cards.library"]({ bot: botId }),
      shown: async (botId) => (await calls["cards.shown"]({ bot: botId })) ?? [],
      states: async (botId, cards) => (await calls["cards.states"]({ bot: botId, cards })) ?? [],
      run: async (botId, card, command, force) => (await calls["cards.run"]({ bot: botId, card, command, force })) === true,
      ask: (botId, card, command, component) => calls["cards.ask"]({ bot: botId, card, command, name: component }),
      setNotes: async (botId, notes) => { await calls["cards.setNotes"]({ bot: botId, notes }); },
      legacyPins: (botId) => calls["cards.legacyPins"]({ bot: botId }),
    },
    settings: {
      get: <T>(key: string) => plugin.spec.settings[key] as T,
      update: async (key, value) => { await ask("settings.update", { key, value: value === undefined ? null : value }); },
      onChange: (key, fn) => {
        const list = plugin.settingHandlers.get(key) ?? [];
        list.push(fn);
        plugin.settingHandlers.set(key, list);
        return remove(list, fn);
      },
      app: <T>(key: AppSettingKey) => (plugin.spec.app?.[key] ?? null) as T,
    },
    storage: {
      dir: plugin.spec.storageDir,
      get: (key) => storage()[key],
      set: (key, value) => {
        const data = { ...storage(), [key]: value };
        if (keepFile) throw new Error("Not saved: storage.json is damaged and could not be renamed.");
        writeFileAtomic(storageFile, JSON.stringify(data, null, 2));
        stored = data; // only what was saved: a failed save changes nothing
      },
    },
    secrets: {
      get: async (key) => (await ask("secrets.get", { key })) as string | null,
      set: async (key, value) => { await ask("secrets.set", { key, value: value ?? null }); },
    },
    ui: {
      notify: (text, opts) => notify(text, opts),
      quickPick: async (items, opts = {}) => (await ask("ui.quickPick", { items, ...(opts.title ? { title: opts.title } : {}) })) as never,
      input: async (opts) => (await ask("ui.input", { title: opts?.title, ...(opts?.placeholder ? { placeholder: opts.placeholder } : {}), ...(opts?.secret ? { secret: true } : {}) })) as string | null,
      openView: async (id, args) => { await ask("ui.openView", { id, ...(args === undefined ? {} : { args }) }); },
      takeover: async (view, opts = {}) => { await ask("ui.takeover", { view, ...(opts.bot ? { bot: opts.bot } : {}), ...(opts.wide ? { wide: true } : {}) }); },
      showTab: async (botId, viewId, on, opts = {}) => { await ask("ui.showTab", { bot: botId, view: viewId, on: on === true, ...(opts.open ? { open: true } : {}) }); },
      setStatus: (id, item) => host.notify("ui.setStatus", { plugin: name, id, item: item ?? null }),
      expose,
      emit: (event, data, opts = {}) => host.notify("ui.emit", { plugin: name, name: String(event), data: data === undefined ? null : data, ...(opts.botId ? { botId: opts.botId } : {}) }),
    },
    workers: {
      start: async (opts) => (await ask("workers.start", opts as unknown as Record<string, JSONValue>)) as { taskId: string; run: number },
      send: async (taskId, message) => (await ask("workers.send", { taskId, message })) as { run: number; how: string },
      cancel: async (taskId) => (await ask("workers.cancel", { taskId })) as { stopped: boolean },
    },
    events: {
      on: (event, fn) => {
        if (!EVENT_NAMES.includes(event)) throw new Error(`No event "${String(event)}" (there are ${EVENT_NAMES.join(", ")}).`);
        const list = plugin.events.get(event) ?? [];
        // `workerReport` is told to the plugin that started the worker only (the core sends it to that plugin's host; a shared host also checks).
        const listener = event === "workerReport" ? (data: unknown) => { if ((data as { startedBy?: unknown } | null)?.startedBy === name) (fn as (data: unknown) => void)(data); } : fn as (data: unknown) => void;
        list.push(listener);
        plugin.events.set(event, list);
        announceLater();
        const off = remove(list, listener);
        return own(() => { off(); announceLater(); });
      },
    },
    chat: {
      messages: async (botId, opts = {}) => (await ask("chat.messages", { bot: botId, ...(opts.limit === undefined ? {} : { limit: opts.limit }) })) as ChatData,
      decorate: async (botId, decorations) => { await ask("chat.decorate", { bot: botId, decorations: decorations as JSONValue }); },
      setData: async (botId, data) => { await ask("chat.setData", { bot: botId, data: data as JSONValue }); },
    },
    content: {
      read: async (ref, offset, length) => {
        const { data } = (await ask("content.read", { ref: ref as unknown as JSONValue, offset, length })) as { data: string };
        const buf = Buffer.from(data, "base64");
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      },
      fetch: async (ref) => {
        const { path } = (await ask("content.fetch", { ref: ref as unknown as JSONValue })) as { path: string };
        return path;
      },
    },
    engines: {
      cli: async (engine) => (await ask("engines.cli", { engine })) as EngineCli | null,
    },
    tools: {
      handle: (key, handler) => {
        if (!/^[a-z][a-z0-9_]{0,39}$/.test(key) || typeof handler !== "function") throw new Error("Invalid tab tool handler.");
        const handlers = plugin.tools ??= new Map();
        if (handlers.has(key)) throw new Error("A tab tool handler is already registered.");
        handlers.set(key, handler);
        return own(() => { if (handlers.get(key) === handler) handlers.delete(key); });
      },
    },
    tabs: { bot: async tabId => (await ask("tabs.bot", { tabId })) as string | null },
    web: { handle: expose },
    notify: (text) => notify(text),
  }, calls);
  if (!plugin.spec.researchTickets) return api;
  return Object.assign(api, {
    tickets: {
      workerCapacity: (bot: string) => ask("tickets.workerCapacity", { bot }),
      deliver: (bot: string, text: string, context: string, requestId: string, retry: boolean) =>
        ask("tickets.deliver", { bot, text, context, requestId, retry }),
    },
  });
}
