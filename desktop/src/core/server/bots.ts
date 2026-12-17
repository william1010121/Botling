// M7-S63: `CoreBots` cut out of `Core` (core/server.ts). The bot list and what changes it: `profiles`, `bots`, `order` and `removed`, making a bot
// (a bot of its own, a plugin's bot), attaching and removing one, the machine a tag names, the main bot's <new-bot>, and a bot's <remove-bot>. What it borrows from `Core` is the narrow
// `BotsHost` below, used as `this.host.x` (the convention of `CoreWatch`, core/server/watch.ts); then the members as they were in `Core`.
import { botCreated, noBotRemoved, removeAlready, removeAsked, removeConfirmed, removeKept } from "../prompt-arch/notes";
import { type BotMaking, type Core } from "../server";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { writeFileAtomic } from "../durable/atomic";
import { readSettings, seedEngineDefaults } from "../settings";
import { HANDED_OUT, botName, firstLine, folderPath, folderURLText, nextAvatar, prepareNotesFolder, removeProjectRow, saveProjectRow, updateProjectRow } from "../projects";
import { ContractError, PROTOCOL_VERSION, rowPromptPreview, type SubagentRowView } from "../../contract";
import { Bot } from "../bot";
import { headsJSON, singleHead, type Engine } from "../heads";
import { BotStore } from "../store/bot-store";
import { isOpenQuestion } from "../store/records";
import { Layout, projectProfile, type BotProfile } from "../store/workspace";
import { type BotInfo } from "../plugins";

/**
 * What `CoreBots` borrows from `Core`: exactly these members (`Core` passes itself; the type is the narrow interface). Grouped by the collaborator
 * a member really belongs to. Making the `Bot` for a profile is `CoreBotOptions` (bot-options.ts), which has its own host.
 */
export type BotsHost = Readonly<Pick<Core,
  // Core's own state
  | "copies"
  | "epoch"
  | "maintainerId"
  | "mainBotId"
  | "options"
  | "plugins"
  // Core's own functions
  | "checkBot"
  | "event"
  | "log"
  | "mainBot"
  | "nextSeq"
  | "refreshWaiting"
  // agents (CoreAgents)
  | "agentsOfRemovedBot"
  // plugin side (CorePluginSide)
  | "botInfo"
  | "botView"
  | "pluginBot"
  // projects (CoreProjects)
  | "briefAwakeMainBot"
  // child chats (CoreSubBots)
  | "makeSubBot"
>>;

export class CoreBots {
  constructor(private readonly host: BotsHost) {}

  bots = new Map<string, Bot>();

  order: string[] = [];

  /** Every bot's profile, in the left column's order (Maintainer last). */
  profiles: BotProfile[] = [];

  newBot!: (profile: BotProfile) => Bot;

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
   * A plugin's `bots.create`: a bot of its own in the left column, or with `parent` a hidden child chat under that project bot (or bot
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
      if (parent.role === "main" || parent.id === this.host.maintainerId) throw new Error("A child chat's parent is a project bot or a bot of its own, not the main bot or Maintainer.");
      if (parent.parent) throw new Error("A child chat cannot have a child chat of its own; name its project bot as the parent.");
      const name = botName(input.name);
      if (!name || !input.job.trim()) throw new Error("A bot needs a name and a job.");
      const existing = this.profiles.find((profile) => profile.parent === parent.id && !this.removed.has(profile.id) && profile.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        if (existing.tab || existing.plugin !== plugin) throw new Error(`The name "${name}" is taken by another chat of "${parent.name}".`);
        this.setPluginBotExtras(existing, input.instructions, input.delegation);
        return info(existing.id, false);
      }
      const id = this.host.makeSubBot(parent, name, input.job.trim().slice(0, 1_000), delegation ? "claude" : undefined, { plugin, delegation, instructions: input.instructions });
      this.bots.get(parent.id)?.appNotice(`New chat "${name}" (made by plugin "${title}").`, undefined, undefined, { sourceID: id });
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

  /** Where a plugin's instructions for a bot are kept: its own notes folder (a child chat's under the shared .bot/sub-bots/<id>/). */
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

  /** A child chat (a hidden bot under a project bot) as opposed to a bot in the left column. */
  isSubBot(id: string): boolean {
    return Boolean(this.profiles.find((profile) => profile.id === id)?.parent);
  }

  /** The rows a project bot's subagent list shows for its child chats: each opens as a chat with an input box. */
  subBotRows(parentId: string): SubagentRowView[] {
    return this.profiles.filter((profile) => profile.parent === parentId && !this.removed.has(profile.id)).map((profile) => ({
      id: profile.id, title: profile.name.slice(0, 400), status: "running", head: "claude", outputTokens: null,
      startedAt: profile.createdAt ?? 0, endedAt: null,
      unsettledAt: null, settled: false, prompt: rowPromptPreview(profile.job ?? ""), subBot: profile.id,
    }));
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
   * A bot's <remove-bot name="…" path="…"/>: a project or bot (never a child chat, the asker itself or what it hangs under, the main bot or
   * Maintainer) is found by name, and by folder when names repeat. The user is asked on a card in the asker's chat; only "Remove" runs
   * `removeBot`, exactly what the left column's Remove does (nothing on disk is deleted).
   */
  removeBotRequested(bot: Bot, request: { name: string; path?: string }): void {
    const refuse = (why: string) => { bot.appNotice(`No bot was removed: ${why}`); bot.queueNote(noBotRemoved(why)); };
    const wanted = request.name.trim().toLowerCase();
    const named = this.profiles.filter((profile) => !this.removed.has(profile.id) && profile.name.trim().toLowerCase() === wanted);
    const protectedBot = named.find((profile) => profile.role === "main" || profile.id === this.host.maintainerId);
    if (protectedBot && named.length === 1) return refuse(`"${protectedBot.name}" is ${protectedBot.role === "main" ? "the main bot" : "Maintainer"}, which cannot be removed.`);
    let found = named.filter((profile) => profile.role !== "main" && profile.id !== this.host.maintainerId && !profile.parent);
    if (!found.length) {
      return refuse(named.some((profile) => profile.parent)
        ? `"${request.name}" is a chat inside a project bot (a /discuss room or a plugin's chat), not a project or bot, so <remove-bot> does not remove it.`
        : `there is no project or bot named "${request.name}".`);
    }
    if (request.path) {
      const want = folderPath(request.path);
      const at = (folder: string) => folderPath(folder) ?? folder;
      const exact = found.filter((profile) => want !== null && at(profile.folder) === want);
      found = exact.length ? exact : found.filter((profile) => want !== null && at(profile.folder).toLowerCase() === want.toLowerCase());
      if (!found.length) return refuse(`no project or bot named "${request.name}" is at ${request.path}.`);
    }
    if (found.length > 1) {
      return refuse(`more than one project or bot is named "${request.name}" (${found.map((profile) => profile.folder).join(", ")}); add path="its folder" to say which.`);
    }
    const target = found[0]!;
    if (target.id === bot.id || target.id === bot.profile.parent) return refuse(target.id === bot.id ? "a bot cannot remove itself." : `"${target.name}" is the project bot you belong to.`);
    const project = target.role !== "bot";
    const withChats = this.profiles.some((profile) => profile.parent === target.id && !this.removed.has(profile.id)) ? ", with its chats" : "";
    bot.appNotice(
      `Remove **${target.name}** from Botling?\n\n\`${target.folder}\`\n\nIt stops at once${withChats}. Nothing on disk is deleted: its folder, notes in .bot/ and chat files stay.`,
      [{ label: project ? "Remove project" : "Remove bot" }, { label: "Keep" }],
      (index) => {
        if (index !== 0) { bot.queueNote(removeKept(target.name)); return; }
        if (!this.profiles.some((profile) => profile.id === target.id) || this.removed.has(target.id)) { bot.queueNote(removeAlready(target.name)); return; }
        this.removeBot(target.id).then(
          () => { bot.queueNote(removeConfirmed(target.name, target.folder)); this.host.log(`${target.name} removed by ${bot.profile.name}, confirmed by the user`); },
          (error: Error) => refuse(error.message));
      },
      { sourceID: target.id });
    bot.queueNote(removeAsked(target.name, target.folder));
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
    // Its child chats go with it (they hang under it, in its folder).
    for (const sub of this.profiles.filter((candidate) => candidate.parent === id)) await this.removeBot(sub.id);
    const bot = this.bots.get(id);
    // Its agents (reconcile rules 4 and 5, at once): ones it ran for another owner are lost; ones it owned go back to their host.
    this.host.agentsOfRemovedBot(id);
    this.removed.add(id);
    this.profiles = this.profiles.filter((candidate) => candidate.id !== id);
    this.order = this.order.filter((candidate) => candidate !== id);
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
    return { removed: true };
  }
}

