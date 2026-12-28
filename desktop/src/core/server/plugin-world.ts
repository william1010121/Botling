// M7-S68: `CorePluginWorld` cut out of `Core` (core/server.ts). The argument of `new Plugins(...)` that was 157 lines of the constructor: the
// plugin host's paths, and the `world` the plugins see (the bots, the chat, the cards, the routines, the app, the studio seam), every callback
// reading the core when it is asked. Same convention as `CoreWatch` (core/server/watch.ts, in its header): what it borrows from `Core`
// is the narrow `PluginWorldHost` below, used as `this.host.x`; then the argument as it was in the constructor, its callbacks unchanged (`this` is this
// collaborator). Not named `options()`: `host.options` is the `CoreOptions`.
import { DevInstallRequest } from "./dev-install";
import type { Core } from "../server";
import { PROTOCOL_VERSION } from "../../contract";
import { notePath } from "../bot-note";
import { devWorkRoot, installAndQuit } from "../self-update";
import { readSettings, settingsView } from "../settings";
import { Layout } from "../store/workspace";
import { usageView } from "../usage";
import type { Plugins } from "../plugins";
import { capabilitiesOf } from "../agent/capabilities";
import { CoreTabs, type TabHost } from "../tabs/service";
import { LiveSources } from "../live-sources/service";

/**
 * The plugins that may start workers on Maintainer (the plugin library's bot). Every other plugin is refused there: its worker could rewrite plugins.
 * The user decided on 2026-11-18 that the design arena (design-duel) may open its designers on Maintainer (a duel to redesign a plugin's own page
 * is opened in Maintainer's chat). Named by plugin name; a plugin is added only on the user's word.
 */
export const MAINTAINER_WORKER_PLUGINS: ReadonlySet<string> = new Set(["design-duel"]);

/** What `CorePluginWorld` borrows from `Core`. */
export type PluginWorldHost = Readonly<Pick<Core,
  | "activated"
  | "activePluginWriter"
  | "botInfo"
  | "bots"
  | "cancelRestart"
  | "components"
  | "componentsTick"
  | "createPluginBot"
  | "developerProject"
  | "doctor"
  | "epoch"
  | "event"
  | "followClaudeParts"
  | "isSubBot"
  | "ledger"
  | "log"
  | "mainBot"
  | "maintainer"
  | "maintainerId"
  | "markPluginsShown"
  | "nextSeq"
  | "options"
  | "order"
  | "outId"
  | "pluginBot"
  | "plugins"
  | "prepareRestart"
  | "profiles"
  | "removed"
  | "studioNow"
  | "usage"
  | "watchWorkspace"
  | "workspaceSource"
>> & TabHost;

export class CorePluginWorld {
  constructor(private readonly host: PluginWorldHost) {}
  private madeTabs?: CoreTabs;
  get tabs(): CoreTabs { return (this.madeTabs ??= new CoreTabs(this.host)); }
  /** The install card the sidebar's Update button offers (dev-install.ts). */
  readonly devInstall = new DevInstallRequest();
  private pluginsStarting: Promise<void> | null = null;
  private pluginsWanted = false;
  /** Opens the sealed secrets and starts the plugin programs, once (`deferPluginStart` holds it, and the start's Doctor check, until this call). */
  startPlugins(): Promise<void> {
    // An update candidate that is not committed yet runs no plugin program: `activate` starts them then.
    if (!this.host.activated) { this.pluginsWanted = true; return Promise.resolve(); }
    if (!this.pluginsStarting) {
      // Held with the plugin programs: the start check verifies signatures synchronously, and is only a status view.
      if (this.host.options.deferPluginStart) this.checkAtStart();
      this.pluginsStarting = this.host.plugins.start().catch((error) => this.host.log(`plugins: ${(error as Error).message}`));
    }
    return this.pluginsStarting;
  }
  /** `activate`, before anything there can begin a turn: a held start waits for `startPlugins`, else the start check runs now. */
  holdOrCheck(): void {
    if (this.host.options.deferPluginStart) this.host.plugins.holdStart(() => void this.startPlugins());
    else this.checkAtStart();
  }
  /** `activate`, once everything there is restored: the programs start now unless held, or were asked for before. */
  startIfDue(): void {
    if (!this.host.options.deferPluginStart || this.pluginsWanted) void this.startPlugins();
  }
  private checkAtStart(): void {
    if (this.host.options.doctor) void this.host.doctor.run(false).catch(() => this.host.log("Doctor check failed."));
  }
  private madeLive?: LiveSources;
  /** Live sources views watch (`live.*`): a remote host reads only where the user allowed it, as a plugin's command. */
  get live(): LiveSources {
    return (this.madeLive ??= new LiveSources({
      approval: (botId, command) => this.host.pluginBot(botId)?.cards.commandApproval(command) ?? null,
      folder: (botId) => this.host.pluginBot(botId)?.profile.folder ?? null,
    }));
  }
  /** Core shutdown: no live source is read again. */
  stopLive(): void { this.madeLive?.dispose(); }

  /** What `new Plugins(...)` is given: read at the one point of the constructor where `Core` made it before this card. */
  pluginOptions(): ConstructorParameters<typeof Plugins>[0] {
    const options = this.host.options;
    // The plugins (their host starts later, in start()); the world they see is read when they ask.
    const host = options.plugins ?? null;
    const self = this;
    return {
      dataDir: options.dataDir,
      ...(options.phaseLog ? { phaseLog: options.phaseLog } : {}),
      node: host?.node ?? null,
      hostScript: host?.hostScript ?? "",
      builtIns: host?.builtIns ?? null,
      developerMode: () => settingsView(readSettings(Layout.settings(options.dataDir))).developerMode,
      sealer: host?.sealer ?? null,
      boundSecrets: host?.boundSecrets,
      timing: host?.timing,
      onPid: (pid, alive) => (alive ? this.host.ledger.record(pid) : this.host.ledger.forget(pid)),
      ...(options.mayRunServerPart ? { mayRunServerPart: options.mayRunServerPart } : {}),
      ...(options.separateHosts !== undefined ? { separateHosts: options.separateHosts } : {}),
      ...(typeof options.deferPluginStart === "object" ? { heldStartBounds: options.deferPluginStart } : {}),
      ...(options.pluginGrant ? { pluginGrant: options.pluginGrant } : {}),
      ...(options.pluginAsks ? { pluginAsks: options.pluginAsks } : {}),
      world: {
        bots: () => this.host.order.filter((id) => !this.host.isSubBot(id)).map((id) => this.host.botInfo(this.host.bots.get(id)!)),
        send: (botId, text, via, from) => {
          const bot = this.host.pluginBot(botId);
          if (!bot) throw new Error("No such bot.");
          return { messageId: bot.send(text, { ...(via ? { via } : {}), ...(from ? { from } : {}) }).messageId };
        },
        ticketWorkerCapacity: (botId) => {
          const bot = this.host.pluginBot(botId);
          if (!bot || bot.profile.role !== "manager" || bot.profile.parent || bot.id === this.host.maintainerId) {
            throw new Error("Worker capacity needs its project coordinator.");
          }
          const workers = bot.members.flatMap(member => member.workers.workerHost?.listWorkers() ?? []);
          const limited = bot.members.every(member => capabilitiesOf(member.engine).workersRunIn === "own-process" && member.workers.claudeWorkersOn());
          const limit = limited ? settingsView(readSettings(Layout.settings(options.dataDir))).claudeWorkerLimit : null;
          return {
            limit,
            running: workers.filter(worker => worker.state === "running" && !worker.queued).length,
            queuedTaskIds: workers.filter(worker => worker.queued).map(worker => worker.id),
          };
        },
        live: {
          watch: (owner, view, botId, sources) => this.live.watch(owner, view, botId, sources),
          unwatch: (owner, view) => this.live.unwatch(owner, view),
        },
        deliverTicket: ({ bot: botId, text, context, requestId, retry }) => {
          const bot = this.host.pluginBot(botId);
          if (!bot || bot.profile.role !== "manager" || bot.profile.parent || bot.id === this.host.maintainerId) {
            throw new Error("A research ticket needs its project coordinator.");
          }
          return bot.group.deliverTicket(text, { text: context, requestId }, retry);
        },
        interrupt: async (botId) => {
          const bot = this.host.pluginBot(botId);
          if (!bot) return null;
          // Every turn under way, as the stop button sends them (with two heads, both may work).
          const stopped = await Promise.all(bot.snapshot().runs.map((run) => bot.stop(run.turnId)));
          return stopped.some((outcome) => outcome.stopped);
        },
        notice: (text, actions) => {
          this.host.mainBot()?.appNotice(text, actions?.map((action) => ({ label: action.label })), actions ? (index) => actions[index]?.run() : undefined);
        },
        ask: (question) => new Promise((resolve) => {
          const main = this.host.mainBot();
          if (!main) { resolve({ index: Math.max(0, question.choices.length - 1) }); return; }
          // The last choice is Cancel: null, as the plugin sees it (Plugins' ui.quickPick / ui.input).
          const id: string = main.appNotice(question.text, question.choices, (index) => resolve({ index }), question.typed ? {
            onAnswer: (words) => {
              if (!words) return false;
              main.settleAppQuestion(id, { answer: words });
              resolve({ text: words });
              return true;
            },
          } : {});
        }),
        openPanel: (plugin, panel, title) => this.host.event({ type: "plugins.open", plugin, panel, title }),
        tabBot: (plugin, tabId) => this.tabs.pluginBot(plugin, tabId),
        openTab: (plugin, view, botId) => this.host.event({ type: "plugins.openTab", plugin, view, botId }),
        // Straight to the app page, not through `event()`: no plugin, workspace or phone listener has anything to do with it.
        frameEvent: (plugin, name, botId, data) => this.host.options.emit({ v: PROTOCOL_VERSION, epoch: this.host.epoch, seq: this.host.nextSeq(), event: { type: "plugins.emit", plugin, name, ...(botId ? { forBot: botId === "main" ? (this.host.mainBot()?.id ?? botId) : botId } : {}), data } }),
        botFolder: (botId) => this.host.pluginBot(botId)?.profile.folder ?? null,
        botNote: (botId) => {
          const bot = this.host.pluginBot(botId);
          return bot ? notePath(bot.profile) : null;
        },
        imageUrl: (path, type) => this.host.components.images.register(path, type),
        appSettings: () => {
          const settings = settingsView(readSettings(Layout.settings(this.host.options.dataDir)));
          return { language: settings.effectiveLanguage, botLook: settings.botLook, workerLimit: settings.claudeWorkerLimit };
        },
        shortcutOverrides: () => settingsView(readSettings(Layout.settings(this.host.options.dataDir))).shortcuts,
        createBot: (plugin, title, name, job, avatar, more) => this.host.createPluginBot(plugin, title, { name, job, ...(avatar ? { avatar } : {}), ...more }),
        commandApproval: (botId, command) => this.host.pluginBot(botId)?.cards.commandApproval(command) ?? null,
        commandRun: (botId, key, command, run) => this.host.pluginBot(botId)?.cards.pluginCommand(key, command, run) ?? null,
        component: (botId, name, data, command) => this.host.pluginBot(botId)?.cards.libraryEntry(name, data, command) ?? null,
        imageUrls: (botId, data) => this.host.pluginBot(botId)?.cards.imageUrls(data) ?? null,
        cardAsk: (botId, card, command, component) => this.host.pluginBot(botId)?.cards.cardAskFor(card, command, component) ?? null,
        cardApprove: (botId, command, component, folder, detail) => this.host.pluginBot(botId)?.cards.cardApproveFor(command, component, folder, detail) ?? false,
        noteCards: {
          components: (botId) => this.host.pluginBot(botId)?.cards.noteComponents() ?? null,
          states: (botId, cards) => this.host.pluginBot(botId)?.cards.noteCardStates(cards) ?? null,
          run: (botId, key, command, force) => this.host.pluginBot(botId)?.cards.noteCardRun(key, command, force) ?? null,
        },
        cards: {
          library: (botId) => this.host.pluginBot(botId)?.cards.cardLibrary() ?? null,
          shown: (botId) => this.host.pluginBot(botId)?.cards.cardsShown() ?? null,
          states: (botId, cards, plugin) => this.host.pluginBot(botId)?.cards.cardStates(cards, plugin) ?? null,
          run: (botId, card, command, force, plugin) => this.host.pluginBot(botId)?.cards.cardRun(card, command, force, plugin) ?? null,
          ask: (botId, card, command, component) => this.host.pluginBot(botId)?.cards.cardAskFor(card, command, component) ?? null,
          setNotes: (botId, notes, plugin) => {
            const bot = this.host.pluginBot(botId);
            if (!bot) return false;
            bot.cards.setCardNotes(notes, plugin);
            return true;
          },
          legacyPins: (botId) => this.host.pluginBot(botId)?.cards.legacyPins() ?? null,
        },
        dataChanged: (botId, plugin, data) => { if (this.host.bots.has(botId)) this.host.event({ type: "chat.pluginData", botId, plugin, data }); },
        approveCommand: (botId, command) => this.host.pluginBot(botId)?.cards.approveCommand(command) ?? false,
        chat: (botId, limit) => {
          const bot = this.host.pluginBot(botId);
          if (!bot) return null;
          const chat = bot.views.pluginChat(limit);
          return { ...chat, botId: this.host.outId(chat.botId) };
        },
        botId: (botId) => this.host.pluginBot(botId)?.id ?? null,
        decorated: (botId) => { if (this.host.bots.has(botId)) this.host.event({ type: "chat.decorations", botId, decorations: this.host.plugins.decorations(botId) }); },
        engineCli: (engine) => options.engineCli?.(engine) ?? null,
        addRoutine: (botId, cron, task) => {
          const bot = botId === "main" ? this.host.mainBot() : this.host.bots.get(botId);
          if (!bot) return "no-bot";
          return bot.addRoutine(cron, task) ? "added" : "bad-schedule";
        },
        routinesList: (botId) => this.host.pluginBot(botId)?.routines.routinesView() ?? null,
        routinesChange: (botId, operation, id) => {
          const bot = this.host.pluginBot(botId);
          // Not `ContractError`'s wording to a plugin: the store's own message, as the app's panel showed it.
          return bot ? bot.changeRoutine({ operation, id }) : null;
        },
        changed: (view) => {
          this.tabs.refreshInstructions();
          this.host.followClaudeParts();
          // A built-in plugin turned on or off brings or takes away its cards (botling.cards).
          if (this.host.components.library.rescan()) for (const bot of this.host.bots.values()) bot.cards.componentsChanged();
          this.host.componentsTick();
          const text = JSON.stringify(view);
          if (!this.host.markPluginsShown(text)) return;
          this.host.event({ type: "plugins.updated", plugins: view });
        },
        pluginWritten: (name) => { const botId = this.host.activePluginWriter(); if (botId) options.pluginWritten?.(name, botId); },
        broken: (plugin, problem) => this.host.maintainer.broken(plugin, problem),
        updated: (title, version, allowed) => this.host.maintainer.pluginLive(title, version, allowed),
        log: (line) => this.host.log(line),
        app: {
          state: () => ({
            pid: options.app?.pid ?? null, dataDir: options.dataDir, appDataDir: options.app?.dataDir ?? null, bundle: options.app?.bundle ?? null,
            server: options.app?.server ?? null,
            developerMode: settingsView(readSettings(Layout.settings(options.dataDir))).developerMode,
            developer: (() => { const bot = this.host.developerProject(); return bot ? { id: bot.id, name: bot.profile.name, folder: bot.profile.folder } : null; })(),
          }),
          // Running work resumes on the new build (restart-continuation.ts); a failed checkpoint stops the install.
          installAndRestart: (command, log) => installAndQuit(command, log, {
            prepareRestart: () => this.host.prepareRestart(), cancelRestart: () => { this.devInstall.stopped(); this.host.cancelRestart(); }, app: options.app, log: (line) => this.host.log(line),
          }),
          captureWindow: async () => {
            if (!options.app) return null;
            try { const answer = await options.app.request("screenshot"); return answer.ok && answer.file ? answer.file : null; } catch { return null; }
          },
          card: (text, choices, source, install) => new Promise((resolve) => {
            const main = this.host.mainBot();
            if (!main) { resolve(null); return; }
            // The install plugin's own words without buttons are how it says an install was refused or failed.
            if (!choices) this.devInstall.stopped();
            const picked = choices ? (index: number) => { if (install) this.devInstall.answered(install, index); resolve(index); } : undefined;
            const card = main.appNotice(text, choices, picked, source ? { sourceID: source } : {});
            if (install && choices) this.devInstall.offer(card, install);
            if (!choices) resolve(null);
          }),
          tell: (botId, kind, text, files) => {
            const bot = this.host.pluginBot(botId);
            if (!bot) return false;
            if (kind === "note") bot.queueNote(text); else bot.relay(text, files.length ? { files } : {});
            return true;
          },
        },
        // The component studio's seam (plugins/studio-seam.ts); built when first asked, once Maintainer and the library exist.
        get studio() { return self.host.studioNow(); },
        // The worker primitives (orchestration/plugin-workers.ts): a bot's Claude-process workers, started for a plugin (`startFor`: fewer rights).
        orchestration: {
          granted: (name) => options.pluginCapability?.(name, "orchestrate") === true,
          installed: (name) => options.pluginCapability?.(name, "installed") === true,
          workers: (botId, plugin) => {
            const bot = this.host.pluginBot(botId);
            if (!bot) return "No such bot.";
            // Maintainer owns the plugin library: a plugin's worker there could rewrite plugins, so it is a target only for the plugins named in MAINTAINER_WORKER_PLUGINS.
            if (bot.id === this.host.maintainerId && !(plugin !== undefined && MAINTAINER_WORKER_PLUGINS.has(plugin))) return "A plugin may not start workers on Maintainer. Nothing was started.";
            return bot.workers.pluginWorkerPort();
          },
          made: (plugin, botId) => { const id = this.host.pluginBot(botId)?.id; return id !== undefined && this.host.profiles.some((profile) => profile.id === id && profile.plugin === plugin); },
          ...(options.orchestrateQuota ? { quota: options.orchestrateQuota } : {}),
        },
        sessionMoved: (botId, reason) => this.host.bots.get(botId)?.folderMoved(reason),
        sessionBots: () => this.host.profiles.filter((profile) => profile.role !== "main" && profile.id !== this.host.maintainerId && !this.host.removed.has(profile.id)).map((profile) => ({
          id: profile.id, name: profile.name, role: profile.role as "manager" | "bot", parent: profile.parent ?? null, folder: profile.folder,
          memoryPath: profile.memoryPath, storeDir: profile.storeDir, problem: profile.problem,
          workRoot: this.host.developerProject()?.id === profile.id ? devWorkRoot() : null,
        })),
        usageView: async () => { await this.host.usage.refresh(); return usageView(this.host.usage.view()); },
        workspace: this.host.workspaceSource(),
        workspaceWatch: (on) => this.host.watchWorkspace(on),
        ...(options.content ? { content: options.content } : {}),
        ...(options.lineContent ? { lineContent: options.lineContent } : {}),
      },
    };
  }
}
