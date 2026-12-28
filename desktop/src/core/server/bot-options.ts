// M7-S63b: `CoreBotOptions` cut out of `CoreBots` (core/server/bots.ts). Makes the `Bot` for a profile: what it is given from the core's
// options and the plugins, every callback reading the core when asked. What it borrows from `Core` is the narrow `BotOptionsHost` below,
// used as `this.host.x`; the child-chat rows it also needs come from `CoreBots` (`BotOptionsLists`). The method is the one `CoreBots`
// had, byte for byte.
import { modelPictureFolder } from "../model-picture";
import { machinePromptFor, machinePromptStamp } from "../machine-prompts";
import { join } from "node:path";
import type { ResultOf } from "../../contract/results";
import { Bot } from "../bot";
import { botName } from "../projects";
import { launchSettings, readSettings, satellitesSwitchOn, settingsView } from "../settings";
import { Layout, type BotProfile } from "../store/workspace";
import { agentContributions, agentStamp } from "../plugins/agent-contributions";
import { pluginMcpServers } from "../agent/engine-layer";
import { externalMcpStamp } from "../agent/external-mcp";
import { specialSkillsStamp } from "../special-skills";
import { commonSkillsStamp } from "../plugins/engine-skills";
import { siteToolsFolder } from "../site-tools-guard";
import { graphicReplyRule } from "../prompt-arch/prompt-overrides";
import { appSettingsStamp, withAppSettings, type AppSettingsPort } from "../app-tools/app-settings";
import type { CodexThreads } from "../agent/codex";
import type { maintainerEditorBinding } from "../agent/component-editor";
import type { Core } from "../server";
import type { CoreBots } from "./bots";

/** What `CoreBotOptions` borrows from `Core`: exactly these members (`Core` passes itself; the type is the narrow interface). */
export type BotOptionsHost = Readonly<Pick<Core,
  // Core's own state
  | "activated"
  | "buildTally"
  | "components"
  | "conversations"
  | "ledger"
  | "maintainer"
  | "maintainerId"
  | "options"
  | "plugins"
  | "profiles"
  | "corePluginWorld"
  | "usage"
  // Core's own functions
  | "event"
  | "language"
  | "log"
  // agents (CoreAgents)
  | "bot"
  | "bots"
  | "agentPort"
  | "ownedAgentsNote"
  // send (CoreSend)
  | "agentWiring"
  | "agyWorkerPrompt"
  | "codexWorkerPrompt"
  | "orchestrationRules"
  | "prompts"
  | "specialSkills"
  // plugin side (CorePluginSide)
  | "botInfo"
  | "replied"
  | "workerNoted"
  // projects (CoreProjects)
  | "projectBriefing"
  | "projectRequests"
  // watch (CoreWatch)
  | "developerBriefing"
  | "developerProject"
  // commands (CoreCommands): app_settings reads and changes settings the Settings page's way
  | "settingsNow"
  | "changeSetting"
  // app_restart_bot sends the right-click menu's bot.restart
  | "handle"
>>;

/** The reader of the bot list that `build` also uses; `CoreBots` owns the list, so it comes from it, not from `Core`. */
export type BotOptionsLists = Pick<CoreBots, "subBotRows">;

export class CoreBotOptions {
  constructor(private readonly host: BotOptionsHost, private readonly lists: BotOptionsLists) {}

  /** The visual-reply rule, hot-loaded from `<data>/prompt-overrides/graphic-reply.txt` while developer mode is on (one reader, one cache, for every bot). */
  private graphicReplyRule?: () => string;

  /** Makes the `Bot` for a profile (`newBot` adds it to `bots`): what it is given from the core's options and the plugins, every callback reading the core when asked. */
  build(profile: BotProfile, threads: CodexThreads, editorBinding: ReturnType<typeof maintainerEditorBinding>): Bot {
    const options = this.host.options;
    const settingsNow = () => readSettings(Layout.settings(options.dataDir));
    const codexConfig = options.codexConfig;
    // app_settings: only a project's manager (not the main bot, not Maintainer, not a sub bot), and only while it is the
    // developer project with developer mode on (`developerProject` reads settings.json now, every time).
    const appSettings: AppSettingsPort | undefined = profile.role === "manager" && profile.id !== this.host.maintainerId ? {
      allowed: () => this.host.developerProject()?.id === profile.id,
      view: () => this.host.settingsNow(),
      change: (change) => this.host.changeSetting(change),
      bots: () => this.host.profiles.filter((each) => this.host.bots.has(each.id))
        .map((each) => ({ id: each.id, name: each.name, folder: each.folder, main: each.role === "main", child: !!each.parent })),
      restart: async (id) => {
        const done = await this.host.handle({ type: "bot.restart", botId: id }, new AbortController().signal) as ResultOf<"bot.restart">;
        if (done.restart === "asleep") return "not-running";
        const busy = this.host.bot(id).members.some((each) => each.restartPending && (each.turn !== null || each.restartWorkRunning));
        return busy ? "waiting-for-work" : "next-message";
      },
    } : undefined;
    const settingsToolOn = () => { try { return appSettings?.allowed() === true; } catch { return false; } };
    const tabToolStamp = () => appSettingsStamp(this.host.corePluginWorld.tabs.tools.stamp(profile.id), settingsToolOn());
    const sessionFolder = () => (profile.role === "main" || profile.id === this.host.maintainerId ? null : this.host.plugins.sessionFolder(profile.id)?.cwd ?? profile.folder);
    const bot: Bot = new Bot({
      profile,
      deferStartup: options.deferStartup && !this.host.activated,
      ...(this.host.buildTally ? { buildTally: this.host.buildTally } : {}),
      headConfig: options.headConfig,
      bundledSkillsRoot: options.skills?.bundledRoot,
      modelPictures: modelPictureFolder(options.dataDir),
      htmlPreviewTheme: () => settingsView(settingsNow()).appTheme,
      language: () => this.host.language(),
      engineModels: options.engineModels,
      agyConfig: options.agyConfig ? (p, config) => options.agyConfig!(p, { ...config, rules: () => this.host.orchestrationRules(), language: () => this.host.language() }) : options.agyConfig,
      orchestrationRules: () => this.host.orchestrationRules(),
      shotCommand: () => options.shotCommand ?? null,
      workerAdmit: (kind, args, run, plugin) => this.host.plugins.admitWorker(profile.id, kind, args, run, plugin),
      // R12-wire: the switch is read now, on every check (unreadable settings: off, fail closed).
      ...(options.satelliteWorkers ? {
        satelliteWorkers: options.satelliteWorkers,
        satellitesEnabled: () => { try { return satellitesSwitchOn(settingsNow()); } catch { return false; } },
      } : {}),
      workerGate: (taskId, words, plugin, receiving) => this.host.plugins.gateWorkerMessage(plugin, taskId, words, receiving),
      codexConfig: codexConfig ? (p, session) => ({
        ...codexConfig(p, session, threads),
        componentEditor: editorBinding(p, session),
        editorStarted: (pid) => { if (pid > 0) this.host.ledger.record(pid); },
      }) : null,
      claimWaitMs: options.claimWaitMs,
      prompts: (engine, heads) => this.host.prompts(profile, engine, heads, sessionFolder()),
      codexWorkerInstructions: () => this.host.codexWorkerPrompt(profile, sessionFolder()),
      agyWorkerInstructions: (rules) => this.host.agyWorkerPrompt(profile, sessionFolder(), rules),
      // A project's manager works in the user's own folder, shared with 1.x: one Botling at a time.
      tidyTimeoutMs: options.tidyTimeoutMs,
      quitTidyMs: options.quitTidyMs,
      ledger: this.host.ledger,
      emit: (event) => this.host.event(event),
      log: (line) => this.host.log(line),
      approvalTimeoutMs: options.approvalTimeoutMs ?? 10 * 60_000,
      idleMs: options.idleMs ?? 50 * 60_000,
      interruptGraceMs: options.interruptGraceMs ?? 2_000,
      // The main bot wakes with the project list (`mainBot.wakeNote`) and may write every inbox (`--add-dir`).
      wakeNote: profile.role === "main" ? () => this.host.projectBriefing()
        // The developer project's manager hears what developer mode lets it do (`developerBriefing`).
        : profile.id !== this.host.maintainerId
          ? () => [
            profile.role === "manager" ? this.host.developerBriefing(profile.id) : "",
            this.host.plugins.sessionFolder(profile.id)?.note ?? "",
            this.host.ownedAgentsNote(profile),
          ].filter(Boolean).join("\n\n")
          : undefined,
      // A plugin may decide where a project's or bot's session starts (an app-made worktree: botling.git); the main bot and Maintainer never move.
      worktree: profile.role === "main" || profile.id === this.host.maintainerId ? undefined : () => {
        const folder = this.host.plugins.sessionFolder(profile.id);
        return folder && folder.cwd !== profile.folder ? { cwd: folder.cwd, addDirs: folder.addDirs } : null;
      },
      addDirs: profile.role === "main" ? () => this.host.profiles.filter((other) => other.role !== "main" && !other.parent && !other.problem).map((other) => join(other.folder, ".bot"))
        // Maintainer: the folders you let it read (<need-folder>).
        // and the browser's site tools, which are its alone.
        : profile.id === this.host.maintainerId ? () => [siteToolsFolder(options.dataDir, options.app?.dataDir), ...this.host.maintainer.approvedFolders()] : undefined,
      // Every other bot's Claude head and workers are refused writes into the site tools folder (site-tools-guard.ts).
      siteToolsFolder: profile.id === this.host.maintainerId ? undefined : siteToolsFolder(options.dataDir, options.app?.dataDir),
      subBotRows: profile.role === "main" || profile.id === this.host.maintainerId ? undefined : () => this.lists.subBotRows(profile.id),
      components: this.host.components,
      // `engine`: the head whose reply it was (a component's answer goes back to that head).
      onRequests: (bot, requests, engine) => this.host.maintainer.handle(bot, this.host.projectRequests(bot, requests), engine),
      // What each turn used, by bot, and the subscriptions' limits (1.x's `record`, `note`).
      usage: (name, spent, tokens) => this.host.usage.record(spent, tokens, name),
      rateLimits: (engine, limits) => this.host.usage.note(engine, limits),
      // What a line shows besides itself for the component studio (botling.component-studio, through its seam): the library component a
      // reply already is. The studio draws its chips under replies itself (chat.decorate).
      lineExtras: (_bot, record) => this.host.plugins.studioLineExtras(record),
      replyFilter: (): ((text: string) => Promise<string>) | null => this.host.plugins.afterReplyFilter(() => this.host.botInfo(bot)),
      replied: (bot, record) => this.host.replied(bot, record),
      pluginTags: (bot, tags) => this.host.plugins.replyTags(this.host.botInfo(bot), tags),
      plugins: () => this.host.agentWiring(profile),
      pluginsPending: () => this.host.plugins.startPending(),
      // The special skills (special-skills.ts) are in the stamp: a change restarts this bot's head once it is free.
      // app_settings rides with the tab tools: listed at the head's start while allowed, and in their stamp, so turning developer
      // mode on or off (or moving the developer project) reloads this head before its next message (`changeSetting`).
      tabTools: () => withAppSettings(this.host.corePluginWorld.tabs.tools.forBot(profile.id), settingsToolOn()),
      tabToolStamp,
      ...(appSettings ? { appSettings } : {}),
      tabReference: () => this.host.corePluginWorld.tabs.reference(profile),
      tabTool: (name, args, caller, current, approve) => this.host.corePluginWorld.tabs.tools.call(profile.id, name, args, caller, current, approve),
      pluginStamp: () => [
        ...[tabToolStamp()].filter((stamp): stamp is string => !!stamp),
        ...agentStamp(this.host.plugins.registry),
        ...commonSkillsStamp(join(this.host.options.dataDir, "common-skills")),
        ...specialSkillsStamp(this.host.specialSkills(profile)),
        ...externalMcpStamp(readSettings(Layout.settings(this.host.options.dataDir)), profile, { pluginMcp: pluginMcpServers(agentContributions(this.host.plugins.registry).claude) }),
        ...machinePromptStamp(this.host.options.dataDir),
      ],
      machinePrompt: (satelliteId) => machinePromptFor(this.host.options.dataDir, satelliteId),
      launch: () => launchSettings(readSettings(Layout.settings(this.host.options.dataDir))),
      // (Asked while the bots are made, before the conversations exist: a guest's `Bot` may not be made yet, and `bot(id)`
      // throws for that, which took the whole core down at start. The profile list is complete by then; an unknown id is
      // a removed bot, named "Guest bot" by the archive.)
      archiveSpeakerName: (id) => botName(this.host.profiles.find((candidate) => candidate.id === id)?.name ?? "") || null,
      guest: () => this.host.conversations?.speakers.get(profile.id) ?? null,
      callIns: () => this.host.conversations?.callIns(profile.id) ?? [],
      answeringIn: () => this.host.conversations?.answeringIn(profile.id) ?? null,
      graphicReplyRule: this.graphicReplyRule ??= graphicReplyRule(options.dataDir,
        () => settingsView(readSettings(Layout.settings(options.dataDir))).developerMode, (line) => this.host.log(line)),
      callInNote: () => this.host.conversations?.callInStatus(profile.id) ?? null,
      callInFollowUp: (caller, asked, record, by, mention) => this.host.conversations?.callInFollowUp(caller, bot, asked, record, by, mention),
      callInFollowUpMissed: (caller, asked, why, by, mention) => this.host.conversations?.callInFollowUpMissed(caller, bot, asked, why, by, mention),
      workerNoted: (note) => this.host.workerNoted(profile.id, note),
      agents: this.host.agentPort(profile),
      ...(options.deferTurn ? { deferTurn: options.deferTurn } : {}),
      ...(options.botStore ? { botStore: options.botStore } : {}),
    });
    return bot;
  }
}

