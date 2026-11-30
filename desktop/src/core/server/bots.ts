// M7-S63: `CoreBots` cut out of `Core` (core/server.ts). The bot list and what changes it: `profiles`, `bots`, `order` and `removed`, making a bot
// (a bot of its own, a plugin's bot), attaching and removing one, the machine a tag names, and the main bot's <new-bot>. What it borrows from `Core` is the narrow
// `BotsHost` below, used as `this.host.x` (the convention of `CoreWatch`, core/server/watch.ts); then the members as they were in `Core`.
import type { PipelineOwner } from "../pipeline-runner/service";
import { botCreated } from "../prompt-arch/notes";
import { type BotMaking, type Core } from "../server";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { writeFileAtomic } from "../durable/atomic";
import { launchSettings, readSettings, seedEngineDefaults } from "../settings";
import { HANDED_OUT, botName, firstLine, folderURLText, nextAvatar, prepareNotesFolder, removeProjectRow, saveProjectRow, updateProjectRow } from "../projects";
import { ContractError, PROTOCOL_VERSION, rowPromptPreview, type SubagentRowView } from "../../contract";
import { Bot } from "../bot";
import { headsJSON, singleHead, type Engine } from "../heads";
import { BotStore } from "../store/bot-store";
import { isOpenQuestion } from "../store/records";
import { Layout, projectProfile, type BotProfile } from "../store/workspace";
import { progressFile, progressStatus, subBotBriefing } from "../sub-bots";
import { type BotInfo } from "../plugins";
import { agentContributions, agentStamp } from "../plugins/agent-contributions";
import { pluginMcpServers } from "../agent/engine-layer";
import { externalMcpStamp } from "../agent/external-mcp";
import { specialSkillsStamp } from "../special-skills";
import { commonSkillsStamp } from "../plugins/engine-skills";
import { siteToolsFolder } from "../site-tools-guard";
import type { CodexThreads } from "../agent/codex";
import type { maintainerEditorBinding } from "../agent/component-editor";

/**
 * What `CoreBots` borrows from `Core`: exactly these members (`Core` passes itself; the type is the narrow interface). Grouped by the collaborator
 * a member really belongs to; that grouping is where a later split of this class (the Bot options of `build`, the list changes) would start.
 */
export type BotsHost = Readonly<Pick<Core,
  // Core's own state
  | "activated"
  | "buildTally"
  | "conversations"
  | "copies"
  | "epoch"
  | "ledger"
  | "maintainer"
  | "maintainerId"
  | "mainBotId"
  | "options"
  | "plugins"
  | "usage"
  | "pipelines"
  // Core's own functions
  | "checkBot"
  | "event"
  | "log"
  | "mainBot"
  | "nextSeq"
  | "refreshWaiting"
  // agents (CoreAgents)
  | "agentPort"
  | "agentsOfRemovedBot"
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
  | "botView"
  | "pluginBot"
  | "replied"
  | "workerNoted"
  // projects (CoreProjects)
  | "briefAwakeMainBot"
  | "projectBriefing"
  | "projectRequests"
  // watch (CoreWatch)
  | "components"
  | "developerBriefing"
  // sub bots (CoreSubBots)
  | "makeSubBot"
>>;

export class CoreBots {
  constructor(private readonly host: BotsHost) {}

  bots = new Map<string, Bot>();

  order: string[] = [];

  /** Every bot's profile, in the left column's order (Maintainer last). */
  profiles: BotProfile[] = [];

  newBot!: (profile: BotProfile) => Bot;

  pipelineOwner(id: string): PipelineOwner | undefined {
    const bot = this.bots.get(id);
    const query = this.host.options.engineModels;
    if (!bot || !query || bot.shuttingDown || bot.problem || bot.profile.problem || bot.profile.plugin || bot.profile.ephemeral) return;
    return {
      folder: () => bot.options.worktree?.()?.cwd ?? bot.commandFolder,
      models: engine => query(engine, bot.profile),
      worker: (step, workerId, cwd, projected, observed) => bot.workers.pipelineWorker(step, workerId, cwd,
        join(this.host.options.dataDir, "pipeline-workers", workerId), projected, observed),
      report: (pipelineId, text) => {
        const key = `pipeline:${pipelineId}`;
        if (!bot.lines().some(line => line.moveNotice === key)) bot.appNotice(text, undefined, undefined, { moveNotice: key });
      },
      canResume: record => bot.workers.pipelineCanResume(record),
      approve: (text, choose) => {
        const message = bot.appNotice(text, [{ label: "Run pipeline", recommended: true }, { label: "Decline" }],
          index => choose(index === 0));
        return { close: outcome => bot.settleAppQuestion(message, { answer: outcome }) };
      },
    };
  }

  /** Makes the `Bot` for a profile (`newBot` adds it to `bots`): what it is given from the core's options and the plugins, every callback reading the core when asked. */
  build(profile: BotProfile, threads: CodexThreads, editorBinding: ReturnType<typeof maintainerEditorBinding>): Bot {
    const options = this.host.options;
    const codexConfig = options.codexConfig;
    const sessionFolder = () => (profile.role === "main" || profile.id === this.host.maintainerId ? null : this.host.plugins.sessionFolder(profile.id)?.cwd ?? profile.folder);
    const bot: Bot = new Bot({
      profile,
      deferStartup: options.deferStartup && !this.host.activated,
      ...(this.host.buildTally ? { buildTally: this.host.buildTally } : {}),
      headConfig: options.headConfig,
      engineModels: options.engineModels,
      pipelineTool: (name, args, current, turnId) => this.host.pipelines.tool(profile.id, name, args, current, turnId),
      agyConfig: options.agyConfig ? (p, config) => options.agyConfig!(p, { ...config, rules: () => this.host.orchestrationRules() }) : options.agyConfig,
      orchestrationRules: () => this.host.orchestrationRules(),
      shotCommand: () => options.shotCommand ?? null,
      workerAdmit: (kind, args, run, plugin) => this.host.plugins.admitWorker(profile.id, kind, args, run, plugin),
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
          ? () => [profile.role === "manager" ? this.host.developerBriefing(profile.id) : "", this.host.plugins.sessionFolder(profile.id)?.note ?? "", this.subBotNote(profile), this.host.ownedAgentsNote(profile)].filter(Boolean).join("\n\n")
          : undefined,
      // A plugin may decide where a project's or bot's session starts (an app-made worktree: botling.git); the main bot and Maintainer never move.
      worktree: profile.role === "main" || profile.id === this.host.maintainerId ? undefined : () => {
        const folder = this.host.plugins.sessionFolder(profile.id);
        return folder && folder.cwd !== profile.folder ? { cwd: folder.cwd, addDirs: folder.addDirs } : null;
      },
      addDirs: profile.role === "main" ? () => this.profiles.filter((other) => other.role !== "main" && !other.parent && !other.problem).map((other) => join(other.folder, ".bot"))
        // Maintainer: the folders you let it read (<need-folder>).
        // and the browser's site tools, which are its alone.
        : profile.id === this.host.maintainerId ? () => [siteToolsFolder(options.dataDir, options.app?.dataDir), ...this.host.maintainer.approvedFolders()] : undefined,
      // Every other bot's Claude head and workers are refused writes into the site tools folder (site-tools-guard.ts).
      siteToolsFolder: profile.id === this.host.maintainerId ? undefined : siteToolsFolder(options.dataDir, options.app?.dataDir),
      subBotRows: profile.role === "main" || profile.id === this.host.maintainerId ? undefined : () => this.subBotRows(profile.id),
      components: this.host.components,
      onRequests: (bot, requests) => this.host.maintainer.handle(bot, this.host.projectRequests(bot, requests)),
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
      // The special skills (special-skills.ts) are in the stamp: a change restarts this bot's head once it is free.
      pluginStamp: () => [
        ...agentStamp(this.host.plugins.registry),
        ...commonSkillsStamp(join(this.host.options.dataDir, "common-skills")),
        ...specialSkillsStamp(this.host.specialSkills(profile)),
        ...externalMcpStamp(readSettings(Layout.settings(this.host.options.dataDir)), profile, { pluginMcp: pluginMcpServers(agentContributions(this.host.plugins.registry).claude) }),
      ],
      launch: () => launchSettings(readSettings(Layout.settings(this.host.options.dataDir))),
      // (Asked while the bots are made, before the conversations exist.)
      guest: () => this.host.conversations?.speakers.get(profile.id) ?? null,
      callIns: () => this.host.conversations?.callIns(profile.id) ?? [],
      answeringIn: () => this.host.conversations?.answeringIn(profile.id) ?? null,
      callInNote: () => this.host.conversations?.callInStatus(profile.id) ?? null,
      callInFollowUp: (caller, asked, record, by) => this.host.conversations?.callInFollowUp(caller, bot, asked, record, by),
      callInFollowUpMissed: (caller, asked, why, by) => this.host.conversations?.callInFollowUpMissed(caller, bot, asked, why, by),
      workerNoted: (note) => this.host.workerNoted(profile.id, note),
      agents: this.host.agentPort(profile),
      ...(options.deferTurn ? { deferTurn: options.deferTurn } : {}),
      ...(options.botStore ? { botStore: options.botStore } : {}),
    });
    return bot;
  }

  /** Bots taken out of the left column: what they still say goes nowhere. */
  removed = new Set<string>();

  /** Bots plugins made that you removed (`plugin/name`, lower case; removed-bots.json), so they stay removed. */
  removedPluginBots = new Set<string>();

  /**
   * Makes a bot of its own (`Workspace.makeBot`): a folder under <data>/bots/, a row in the left column,
   * its own memory, inbox and routines like a manager. One by the same name (ignoring case) is given
   * back as it is; a plugin gets back only one it made itself, and never one you removed. `setUp` sends
   * it its job at once, so it introduces itself and writes its routines.
   */
  makeBot(rawName: string, rawJob: string, options: { avatar?: string; setUp?: boolean; by?: string | null; plugin?: string | null; delegation?: "onRequest"; instructions?: string } = {}): BotMaking {
    const name = botName(rawName);
    const job = rawJob.trim();
    if (!name || !job) return { kind: "empty" };
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const existing = this.profiles.find((profile) => profile.role === "bot" && !profile.parent && same(profile.name, name));
    if (existing) return !options.plugin || existing.plugin === options.plugin ? { kind: "existing", botId: existing.id } : { kind: "taken" };
    // A name that would pass for someone else in a group chat or in an @.
    const others = ["Main bot", "Maintainer", "User", "App", "Notice", ...this.profiles.filter((profile) => profile.role === "manager").map((profile) => profile.name)];
    if (others.some((other) => same(other, name))) return { kind: "taken" };
    if (options.plugin && this.removedPluginBots.has(`${options.plugin}/${name}`.toLowerCase())) return { kind: "removedByUser" };
    const id = randomUUID().toUpperCase();
    const folder = Layout.standalone(this.host.options.dataDir, id);
    mkdirSync(folder, { recursive: true });
    const avatar = options.avatar && HANDED_OUT.includes(options.avatar) ? options.avatar : nextAvatar(this.profiles.filter((profile) => profile.role !== "main" && profile.id !== this.host.maintainerId).map((profile) => profile.avatar));
    prepareNotesFolder(folder);
    this.seedEngineDefaults(id);
    // A plugin's bot that does its work itself runs on Claude, the engine whose coordinator has tools of its own.
    if (options.delegation) this.singleEngine(id, "claude");
    const instructionsFile = this.writeInstructions(folder, id, false, options.instructions);
    const extras = { ...(options.plugin ? { plugin: options.plugin } : {}), ...(options.delegation ? { delegation: options.delegation } : {}), ...(instructionsFile ? { instructionsFile } : {}) };
    saveProjectRow(this.host.options.dataDir, { id, name, folder, avatar, job, ...extras });
    const profile = projectProfile(this.host.options.dataDir, { id, name, folder: folderURLText(folder), avatar, job, ...extras });
    this.attach(profile);
    this.host.mainBot()?.appNotice(`${options.by ? `New bot "${name}" (made by ${options.by})` : `New bot "${name}"`}: ${firstLine(job)}`, undefined, undefined, { sourceID: id });
    this.host.briefAwakeMainBot();
    if (options.setUp) {
      try {
        this.bots.get(id)?.relay(botCreated(job));
      } catch (error) { this.host.log(`new bot ${name}: ${(error as Error).message}`); }
    }
    this.host.log(`made the bot ${name} (${folder})`);
    return { kind: "made", botId: id };
  }

  /**
   * A plugin's `bots.create`: a bot of its own in the left column, or with `parent` a hidden sub bot under that project bot (or bot
   * of its own), in its folder. `instructions` (any length) go to a file the bot is told to read; `delegation: "onRequest"` makes it
   * do its work itself, starting subagents or workers only when the user asks (on Claude, the engine that can). Asked again by the
   * same plugin with the same name, the same bot comes back, its instructions and delegation set anew when given. Throws why not.
   */
  createPluginBot(plugin: string, title: string, input: { name: string; job: string; avatar?: string; parent?: string; instructions?: string; delegation?: "default" | "onRequest" }): BotInfo & { created: boolean } {
    const delegation = input.delegation === "onRequest" ? "onRequest" as const : undefined;
    const info = (id: string, created: boolean) => {
      const bot = this.bots.get(id);
      if (!bot) throw new Error("The bot could not be started.");
      return { ...this.host.botInfo(bot), created };
    };
    if (input.parent !== undefined) {
      const parent = this.host.pluginBot(input.parent)?.profile;
      if (!parent) throw new Error("No such bot.");
      if (parent.role === "main" || parent.id === this.host.maintainerId) throw new Error("A sub bot's parent is a project bot or a bot of its own, not the main bot or Maintainer.");
      if (parent.parent) throw new Error("A sub bot cannot have a sub bot of its own; name its project bot as the parent.");
      const name = botName(input.name);
      if (!name || !input.job.trim()) throw new Error("A bot needs a name and a job.");
      const existing = this.profiles.find((profile) => profile.parent === parent.id && !this.removed.has(profile.id) && profile.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        if (existing.plugin !== plugin) throw new Error(`The name "${name}" is taken by another sub bot of "${parent.name}".`);
        this.setPluginBotExtras(existing, input.instructions, input.delegation);
        return info(existing.id, false);
      }
      const id = this.host.makeSubBot(parent, name, input.job.trim().slice(0, 1_000), undefined, delegation ? "claude" : undefined, { plugin, delegation, instructions: input.instructions });
      const progress = progressFile(parent.folder, id);
      mkdirSync(join(progress, ".."), { recursive: true });
      writeFileAtomic(progress, "Status: working\n");
      this.bots.get(parent.id)?.appNotice(`New sub bot "${name}" (made by plugin "${title}").`, undefined, undefined, { sourceID: id });
      return info(id, true);
    }
    const made = this.makeBot(input.name, input.job, { avatar: input.avatar, by: `plugin "${title}"`, plugin, delegation, instructions: input.instructions });
    if (made.kind === "empty") throw new Error("A bot needs a name and a job.");
    if (made.kind === "taken") throw new Error(`The name "${input.name}" is taken (by another bot, a project, or the app).`);
    if (made.kind === "removedByUser") throw new Error(`The user removed the bot "${input.name}"; it is not made again.`);
    if (made.kind === "existing") {
      const profile = this.profiles.find((candidate) => candidate.id === made.botId);
      if (profile) this.setPluginBotExtras(profile, input.instructions, input.delegation);
    }
    return info(made.botId, made.kind === "made");
  }

  /** Where a plugin's instructions for a bot are kept: its own notes folder (a sub bot's under the shared .bot/sub-bots/<id>/). */
  private instructionsPath(folder: string, id: string, parent: boolean): string {
    return parent ? join(folder, ".bot", "sub-bots", id, "instructions.md") : join(folder, ".bot", "instructions.md");
  }

  /** Writes a plugin's instructions for a new bot; the path for its projects.json row (undefined: none given). */
  writeInstructions(folder: string, id: string, parent: boolean, instructions: string | undefined): string | undefined {
    if (instructions === undefined || !instructions.trim()) return undefined;
    const file = this.instructionsPath(folder, id, parent);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileAtomic(file, instructions);
    return file;
  }

  /** The same plugin asked again for a bot it made: new instructions and delegation, when given, in its file, row and profile. */
  private setPluginBotExtras(profile: BotProfile, instructions: string | undefined, delegation: "default" | "onRequest" | undefined) {
    const patch: Record<string, unknown> = {};
    const file = this.writeInstructions(profile.folder, profile.id, Boolean(profile.parent), instructions);
    if (file && profile.instructionsFile !== file) { profile.instructionsFile = file; patch.instructionsFile = file; }
    if (delegation === "onRequest" && profile.delegation !== "onRequest") { profile.delegation = "onRequest"; patch.delegation = "onRequest"; }
    if (delegation === "default" && profile.delegation) { delete profile.delegation; patch.delegation = undefined; }
    if (Object.keys(patch).length) updateProjectRow(this.host.options.dataDir, profile.id, patch);
  }

  /** A sub bot (a hidden bot under a project bot) as opposed to a bot in the left column. */
  isSubBot(id: string): boolean {
    return Boolean(this.profiles.find((profile) => profile.id === id)?.parent);
  }

  /** The rows a project bot's subagent list shows for its sub bots: each opens as a chat with an input box. */
  subBotRows(parentId: string): SubagentRowView[] {
    return this.profiles.filter((profile) => profile.parent === parentId && !this.removed.has(profile.id)).map((profile) => ({
      id: profile.id, title: profile.name.slice(0, 400), status: "running" as const, head: "claude" as const, outputTokens: null,
      startedAt: profile.createdAt ?? 0, endedAt: null, unsettledAt: null, settled: false, prompt: rowPromptPreview(profile.job ?? ""), subBot: profile.id,
    }));
  }

  /** The note a project bot wakes with when it has sub bots: who, and the progress file to read instead of waking them. */
  subBotNote(profile: BotProfile): string {
    return subBotBriefing(this.profiles.filter((sub) => sub.parent === profile.id && !sub.ephemeral && !this.removed.has(sub.id)).map((sub) => {
      const file = progressFile(profile.folder, sub.handoff ?? sub.id);
      let status: string | null = null;
      try { status = progressStatus(readFileSync(file, "utf8")); } catch { /* not written yet */ }
      return { name: sub.name, progress: file, working: Boolean(this.bots.get(sub.id)?.view().working), status };
    }), profile.role === "main" ? "Main bot" : profile.name);
  }

  /** The store of the bot kept in `directory`: 2.x's files, or Botling 3's server store (`CoreOptions.botStore`). */
  storeOf(directory: string): BotStore {
    return this.host.options.botStore ? this.host.options.botStore(directory) : new BotStore(directory);
  }

  /** A new bot runs on one engine, as a single head (saved before it is made). */
  singleEngine(id: string, engine: Engine) {
    const store = this.storeOf(Layout.bot(this.host.options.dataDir, id));
    store.saveSetting("heads", headsJSON(singleHead(engine)));
    store.saveSetting("engine", engine);
  }

  /** The app's engine defaults saved into a new bot's bot.json before it is made (`seedEngineDefaults`). */
  seedEngineDefaults(id: string) {
    const store = this.storeOf(Layout.bot(this.host.options.dataDir, id));
    seedEngineDefaults(readSettings(Layout.settings(this.host.options.dataDir)), (key, value) => store.saveSetting(key, value));
  }

  /** A new project's or bot's row in the left column, before Maintainer (who stays last). */
  attach(profile: BotProfile): Bot {
    const at = this.profiles.findIndex((candidate) => candidate.id === this.host.maintainerId);
    this.profiles.splice(at < 0 ? this.profiles.length : at, 0, profile);
    const bot = this.newBot(profile);
    const orderAt = this.order.indexOf(this.host.maintainerId);
    this.order.splice(orderAt < 0 ? this.order.length : orderAt, 0, profile.id);
    this.host.event({ type: "bot.updated", bot: this.host.botView(bot) });
    return bot;
  }

  /** The main bot's (or Maintainer's) <new-bot name="…">job</new-bot>: made and set up, or why not. */
  botRequested(name: string, job: string, by: string | null) {
    const main = this.host.mainBot();
    const made = this.makeBot(name, job, { setUp: true, by });
    if (made.kind === "existing") {
      const old = this.bots.get(made.botId)!;
      main?.appNotice(`There is already a bot called "${old.profile.name}"; nothing new was made. To change its job, tell it, or remove it from its menu first.`, undefined, undefined, { sourceID: made.botId });
    } else if (made.kind === "taken") {
      main?.appNotice(`No bot was made: the name "${botName(name)}" is already used by a project or the app.`);
    }
  }

  /**
   * Takes a bot of its own (`Workspace.removeBot`) — or, in 2.0, a project — out of the left column and
   * stops it. Nothing on disk is deleted: its folder (memory, results; a project's own files and .bot/)
   * and its chat files stay. Its questions copied into the main bot's chat can no longer be answered.
   */
  async removeBot(id: string, { quiet = false }: { quiet?: boolean } = {}): Promise<{ removed: boolean }> {
    this.host.checkBot(id);
    const profile = this.profiles.find((candidate) => candidate.id === id);
    if (!profile) throw new ContractError("not_found", "No such bot.");
    if (profile.role === "main" || id === this.host.mainBotId || id === this.host.maintainerId) throw new ContractError("forbidden", "The main bot and Maintainer cannot be removed.");
    // Its sub bots go with it (they hang under it, in its folder).
    for (const sub of this.profiles.filter((candidate) => candidate.parent === id)) await this.removeBot(sub.id);
    const bot = this.bots.get(id);
    // Its agents (reconcile rules 4 and 5, at once): ones it ran for another owner are lost; ones it owned go back to their host.
    this.host.agentsOfRemovedBot(id);
    this.removed.add(id);
    this.profiles = this.profiles.filter((candidate) => candidate.id !== id);
    this.order = this.order.filter((candidate) => candidate !== id);
    // Start cancellation before removing access to this bot. The rest of removal can proceed while workers stop.
    const pipelineCancellation = this.host.pipelines.cancelOwner(id);
    this.bots.delete(id);
    removeProjectRow(this.host.options.dataDir, id);
    if (profile.plugin) {
      this.removedPluginBots.add(`${profile.plugin}/${profile.name}`.toLowerCase());
      writeFileAtomic(join(this.host.options.dataDir, "removed-bots.json"), JSON.stringify([...this.removedPluginBots].sort()));
    }
    const main = this.host.mainBot();
    for (const [copy, source] of [...this.host.copies]) {
      if (source.botId !== id) continue;
      this.host.copies.delete(copy);
      main?.settleAppQuestion(copy, { answer: "No longer needed" });
    }
    for (const copy of main?.openCopies(id) ?? []) main?.settleAppQuestion(copy.id, { answer: "No longer needed" });
    // Its cards relayed into the chat that called it in (`callInFollowUp`: a copy naming its original) go the same way:
    // their original is gone with it.
    for (const chat of this.bots.values()) {
      for (const copy of chat.lines()) {
        if (copy.role === "bot" && copy.sourceID === id && typeof copy.sourceMessageID === "string" && isOpenQuestion(copy)) {
          chat.settleAppQuestion(copy.id, { answer: "No longer needed" });
        }
      }
    }
    this.host.options.emit({ v: PROTOCOL_VERSION, epoch: this.host.epoch, seq: this.host.nextSeq(), event: { type: "bot.removed", botId: id } });
    this.host.plugins.event("botRemoved", { botId: id });
    // A /discuss room is no project or bot of the list the main bot is told about.
    if (!profile.ephemeral) this.host.briefAwakeMainBot();
    this.host.refreshWaiting();
    if (!quiet && !profile.ephemeral) main?.appNotice(profile.role === "bot"
      ? `Removed the bot "${profile.name}". Its folder stays at ${profile.folder}.`
      : `Removed the project "${profile.name}" from Botling. Its folder stays at ${profile.folder}, with its notes in .bot/.`);
    this.host.log(`removed ${profile.role === "bot" ? "the bot" : "the project"} ${profile.name} (${profile.folder} kept)`);
    // It stops at once (no tidy); its chat files stay where they are.
    await bot?.shutdown({ tidy: false }).catch((error) => this.host.log(`stopping ${profile.name}: ${(error as Error).message}`));
    await pipelineCancellation;
    return { removed: true };
  }
}

