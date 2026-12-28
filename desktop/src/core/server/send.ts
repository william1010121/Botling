// M7-S66: `CoreSend` cut out of `Core` (core/server.ts). `chat.send` through the plugins' beforeSend hooks, `applyNow`, and what the prompts, the
// settings file and the plugin wiring give a bot. Same convention as `CoreWatch` (core/server/watch.ts, in its header): what it borrows from `Core`
// is the narrow `SendHost` below, used as `this.host.x`; then the members as they were in `Core`, byte for byte.
import type { Core, ApplyNowCommand } from "../server";
import { dirname, join, relative } from "node:path";
import { appCommandFolder, commandGuidePath } from "../plugins/app-command";
import { rmSync } from "node:fs";
import { chartRequest, isChartRequest } from "../chart-skill";
import { linkIncoming, servedType, writeIncoming } from "../attachments";
import { claudeWorkersMode, orchestrationPlugin, orchestrationPluginSha256 } from "../settings";
import { botName } from "../projects";
import { ContractError, type ResultOf } from "../../contract";
import { Bot, type PresetTurnIds } from "../bot";
import type { Engine, Heads } from "../heads";
import type { OrchestrationRules } from "../orchestration/default-rules";
import { builtinSource, chosenSource, OrchestrationRulesBook } from "../orchestration/plugin-rules";
import { composeAgyWorker, composeCodexWorker, makeContext, normalize } from "../prompt-arch";
import { machinePromptFor } from "../machine-prompts";
import { botPrompts, desktopPrompts, isResultPublishing, preferredLanguage, savedLanguage, withPluginSlots, type BotPrompts } from "../prompts";
import { readJSON } from "../store/bot-store";
import { MAINTAINER_ID } from "../store/records";
import { Layout, type BotProfile } from "../store/workspace";
import { siteToolsFolder } from "../site-tools-guard";
import { ensureMaintainerSkill, MAINTAINER_SKILLS_PLUGIN } from "../maintainer-skill";
import { agentContributions, claudeWiring, skillRootsWiring } from "../plugins/agent-contributions";
import { claudeSkillFolders, COMMON_SKILLS_PLUGIN, commonSkillsRoot, placedSkillRoot, sourceSkillRoot } from "../plugins/engine-skills";
import { engineLayerFor, pluginMcpServers } from "../agent/engine-layer";
import { capabilitiesOf } from "../agent/capabilities";
import { resolveActiveExternalMcp } from "../agent/external-mcp";
import { specialSkillDirs, specialSkillsOf, type SpecialSkillsBot } from "../special-skills";

/** What `CoreSend` borrows from `Core`: exactly these members (`Core` passes itself; the type is the narrow interface). */
export type SendHost = Readonly<Pick<Core,
  | "activated"
  | "bot"
  | "botInfo"
  | "calledInAnswer"
  | "calledInGroupAnswer"
  | "calledInPick"
  | "changeSetting"
  | "conversations"
  | "ignoreQuestion"
  | "maintainerId"
  | "makeBot"
  | "options"
  | "pending"
  | "plugins"
  | "profiles"
  | "sendWith"
  | "settingsNow"
>>;

export class CoreSend {
  constructor(private readonly host: SendHost) {}
  private madeRules?: OrchestrationRulesBook;

  /**
   * Botling 3's server: the core-set commands it applies inside its own transaction. Synchronous, the same handlers
   * as `handle`: what they emit meanwhile is stored in that transaction, and a turn they start is kept aside by
   * `deferTurn` (the server routes it after the commit).
   */
  applyNow(cmd: ApplyNowCommand): unknown {
    if (!this.host.activated) throw new ContractError("conflict", "Waiting for the update boot receipt to commit. Please try again shortly.");
    switch (cmd.type) {
      case "chat.react": return this.host.bot(cmd.botId).react(cmd.messageId, cmd.emoji, cmd.present);
      case "chat.ignoreQuestion": return this.host.ignoreQuestion(cmd.botId, cmd.messageId);
      case "chat.choose": return this.host.calledInPick(cmd.botId, cmd.messageId, cmd.index) ?? this.host.bot(cmd.botId).choose(cmd.messageId, cmd.index, cmd.text);
      case "chat.answer": {
        const files = (cmd.images ?? []).flatMap((image) => writeIncoming(join(this.host.options.dataDir, "incoming"), image.name, image.base64) ?? []);
        try {
          if (cmd.picks) return this.host.calledInGroupAnswer(cmd.botId, cmd.messageId, cmd.picks, files.length) ?? this.host.bot(cmd.botId).answer(cmd.messageId, cmd.text, files, cmd.picks);
          return this.host.calledInAnswer(cmd.botId, cmd.messageId, cmd.text, files.length) ?? this.host.bot(cmd.botId).answer(cmd.messageId, cmd.text, files);
        } finally { for (const file of files) rmSync(file, { force: true }); }
      }
      case "component.approve": return this.host.bot(cmd.botId).cards.componentApprove(cmd.messageId, cmd.index, cmd);
      case "settings.set": return this.host.changeSetting(cmd.change);
      case "bots.create": {
        const made = this.host.makeBot(cmd.name, cmd.job, { setUp: true });
        if (made.kind === "empty") throw new ContractError("bad_request", "A bot needs a name and a job.");
        if (made.kind === "taken" || made.kind === "removedByUser") throw new ContractError("conflict", `No bot was made: the name "${botName(cmd.name)}" is already used by a project or the app.`);
        return { botId: made.botId, created: made.kind === "made" };
      }
    }
  }

  /** Your message through the plugins' beforeSend hooks first; one can change it or stop it (`Workspace.send`). */
  async send(botId: string, text: string, options: { replyTo?: string; to?: "both" | "claude" | "codex" | "agy"; ids?: PresetTurnIds; keepPending?: boolean; noCallIns?: boolean }, uploads: Array<{ path: string; name: string }> = []): Promise<ResultOf<"chat.send">> {
    const bot = this.host.bot(botId);
    // A message to a bot in Idle brings it back to the list (the user is talking to it again).
    const idle = this.host.settingsNow().idleBots ?? [];
    if (idle.includes(botId.toUpperCase())) this.host.changeSetting({ key: "idleBots", value: idle.filter((id) => id !== botId.toUpperCase()) });
    // The files waiting in its input box go with the message (1.x sends them all), unless the sender is not that box:
    // the phone (`keepPending`), or a message that brings its own uploads.
    const { keepPending, ...sendOptions } = options;
    const files = keepPending || uploads.length ? [] : this.host.pending.take(botId);
    // Botling 3 uploads (M2 step 12): the server's checked file under the name the page gave, as an incoming copy, so
    // it lands in the bot's attachments folder like a pasted file (`keep` copies it; the incoming name goes after).
    const incoming = uploads.length ? linkIncoming(join(this.host.options.dataDir, "incoming"), uploads) : [];
    try {
      // Picked or dropped files on disk go by their own path; the incoming copies are copied (`keep`).
      const result = await this.host.sendWith(bot, text, { ...sendOptions, files: [...files.map((file) => file.path), ...incoming], required: incoming, originals: files.filter((file) => !file.incoming).map((file) => file.path) });
      if (result.stoppedBy) this.host.pending.restore(botId, files);
      else this.host.pending.done(files);
      return result;
    } catch (error) {
      this.host.pending.restore(botId, files);
      throw error;
    } finally {
      for (const path of incoming) rmSync(dirname(path), { recursive: true, force: true });
    }
  }

  async sendWith(bot: Bot, text: string, options: { replyTo?: string; to?: "both" | "claude" | "codex" | "agy"; files: string[]; originals?: string[]; required?: string[]; ids?: PresetTurnIds; noCallIns?: boolean }): Promise<ResultOf<"chat.send">> {
    if (!text.trim() && !options.files.length) throw new ContractError("bad_request", "Nothing to send.");
    // You are waiting: a held start runs now, so your message passes the plugins' hooks.
    const held = this.host.plugins.startPending?.(true);
    if (held) await held;
    const outcome = await this.host.plugins.beforeSend(this.host.botInfo(bot), text);
    if ("stoppedBy" in outcome) {
      const plugin = this.host.plugins.registry.plugin(outcome.stoppedBy);
      const name = plugin ? (plugin.manifest.displayName ?? plugin.manifest.name) : outcome.stoppedBy;
      const messageId = bot.appNotice(`Plugin "${name}" stopped this message: ${text}`);
      return { messageId, turnId: null, stoppedBy: outcome.stoppedBy };
    }
    const words = outcome.send.slice(0, 100_000) || text;
    // Bots you named with @ are called in: they answer here too, after reading the chat (`Workspace.send`).
    const called = options.noCallIns ? [] : this.host.conversations.calledIn(words, bot.id);
    const chart = isChartRequest(text) ? chartRequest(this.host.options.skills?.bundledRoot, text, words) : undefined;
    const appNote = [this.host.conversations.notes(bot, called, words), chart?.note].filter(Boolean).join("\n\n");
    // The rules plugin is asked now, off the turn: the turn below reads the set that is there, whatever the plugin does (M7-O04).
    void this.rulesBook.refresh((notice) => bot.appNotice(notice));
    const sent = bot.send(words, { ...options, ...(appNote ? { appNote } : {}), ...(chart ? { chart: chart.chart } : {}) });
    if (called.length) {
      // The line this message made (Botling 3's server: by its id, since lines sent after it may be in the chat already).
      const userId = options.ids?.userId;
      const newest = (userId ? bot.lines().find((line) => line.id === userId) : undefined) ?? bot.lines().findLast((line) => line.role === "user");
      if (newest) this.host.conversations.startCallIn(bot, called, newest.id, null);
    }
    return sent;
  }

  /** A file the chat origin may serve for this bot, as it is now: one of its lines' attachments, or one waiting in its input box. */
  attachmentFile(botId: string, ref: string, line?: string): ResultOf<"attachment.file"> {
    const bot = this.host.bot(botId);
    let path: string | null = null;
    if (ref.startsWith("pending:")) path = this.host.pending.get(botId, ref.slice(8))?.path ?? null;
    else path = bot.attachmentPath(ref, line);
    if (!path) throw new ContractError("not_found", "No such attachment.");
    return { path, type: servedType(path) };
  }

  settingsFile(): Record<string, unknown> | undefined {
    try {
      const value = readJSON(Layout.settings(this.host.options.dataDir));
      return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  /** settings.json as 1.x writes it (`AppSettings`): only the keys the prompts need. */
  settings(): { language: string | undefined; results: string | undefined } {
    const value = this.settingsFile();
    return { language: value?.languageChoice as string | undefined, results: value?.resultPublishingChoice as string | undefined };
  }

  /** The app's language: settings.json's, else the system's (`AppLanguage.preferred`). */
  language() {
    const settings = this.settings();
    return savedLanguage(settings.language) ?? preferredLanguage(this.host.options.languages ?? [Intl.DateTimeFormat().resolvedOptions().locale]);
  }

  /** The ask of the rules plugin the settings name (M7-O04): the shipped, pinned one unless the user chose another by name. First use starts the first ask. */
  private get rulesBook(): OrchestrationRulesBook {
    if (!this.madeRules) {
      this.madeRules = new OrchestrationRulesBook(() => {
        const raw = this.settingsFile() ?? {}, chosen = orchestrationPlugin(raw);
        const builtIns = this.host.options.plugins?.builtIns ?? null;
        // A core without a plugin system (`plugins: null`: tools, tests) has no built-in plugin to fail: its own rules are the rules, and no notice. The packaged app always has the folder.
        if (chosen === "builtin" && !builtIns) return Promise.resolve(null);
        return (chosen === "builtin" ? builtinSource(builtIns) : chosenSource(this.host.plugins.registry.plugin(chosen), orchestrationPluginSha256(raw)))();
      });
      void this.madeRules.refresh();
    }
    return this.madeRules;
  }

  /** The orchestration rules every prompt is built from: the last good answer of the rules plugin, else core's own defaults. Synchronous: a turn never waits for the plugin. */
  orchestrationRules(): OrchestrationRules { return this.rulesBook.current(); }

  /** The bot's instructions (Prompts.swift's), from its profile and the app's settings. */
  /** `workingFolder`: the app worktree the session starts in, when there is one. */
  prompts(profile: BotProfile, engine: Engine = "claude", heads: Heads | null = null, workingFolder: string | null = null): BotPrompts {
    const settings = this.settings();
    const languages = this.host.options.languages ?? [Intl.DateTimeFormat().resolvedOptions().locale];
    const rules = this.orchestrationRules();
    const maintainer = profile.id === (this.host.maintainerId ?? MAINTAINER_ID)
      ? {
        checkCommand: this.host.options.checkCommand ?? null,
        shotCommand: this.host.options.shotCommand ?? null,
        siteToolsFolder: siteToolsFolder(this.host.options.dataDir, this.host.options.app?.dataDir),
      }
      : null;
    return desktopPrompts(botPrompts({
      rules,
      profile: { ...profile, instructions: profile.instructions ?? null },
      language: savedLanguage(settings.language) ?? preferredLanguage(languages),
      results: isResultPublishing(settings.results) ? settings.results : "artifactUnlessSensitive",
      // As the launch decides it (core-process.ts, head.ts): the engine layer disallows the tool.
      artifactTool: capabilitiesOf(engine).artifactTool && !engineLayerFor(this.settingsFile(), profile.folder),
      engine,
      heads: heads && heads.engines.length > 1 ? { engines: heads.engines, handoffs: heads.handoffs } : null,
      workingFolder: workingFolder !== profile.folder ? workingFolder : null,
      parentName: profile.parent ? this.host.profiles.find((candidate) => candidate.id === profile.parent)?.name ?? null : null,
      machine: machinePromptFor(this.host.options.dataDir),
    }), { ...profile, specialSkills: engine === "claude" ? this.specialSkillsReady(profile).linked : [] }, engine, claudeWorkersMode(this.settingsFile() ?? {}) === "app", withPluginSlots(this.promptSlots(), []), rules, maintainer);
  }

  /** The skills only this bot has (special-skills.ts; settings.json `botSkills`): the ones some source has. Reads only. */
  specialSkills(bot: SpecialSkillsBot) {
    return specialSkillsOf(this.settingsFile(), bot, this.host.options.dataDir);
  }

  /** The same, made ready for Claude (links and plugin folder kept, as the head's launch wants them): the `--plugin-dir` folders, and the names that linked, which the prompt tells. */
  specialSkillsReady(bot: SpecialSkillsBot) {
    return specialSkillDirs(this.host.options.dataDir, bot.id, this.specialSkills(bot));
  }

  /** The slot lines plugins give, each that names a command with that command's line and guide (none without one). */
  promptSlots() {
    const commands = this.host.plugins.agentCommands();
    return this.host.plugins.promptSlots().flatMap((entry) => {
      const slot = { id: entry.id, plugin: entry.plugin, slot: entry.slot, line: entry.line, roles: entry.roles, ...(entry.engines ? { engines: entry.engines } : {}), ...(entry.requires ? { requires: entry.requires } : {}) };
      if (entry.command === undefined) return [slot];
      const command = commands.find((candidate) => candidate.plugin === entry.plugin && candidate.id === entry.command);
      const line = command ? this.host.options.runCommand?.(command) : null;
      return command && line ? [{ ...slot, tool: { command: line, docs: command.docs ? this.commandGuide(command) : "" } }] : [];
    });
  }


  private workerContext(profile: BotProfile, engine: Engine, workingFolder: string | null = null, rules?: OrchestrationRules) {
    const settings = this.settings();
    const languages = this.host.options.languages ?? [Intl.DateTimeFormat().resolvedOptions().locale];
    const activeRules = rules ?? this.orchestrationRules();
    const input = normalize({
      rules: activeRules,
      profile: { ...profile, instructions: profile.instructions ?? null },
      language: savedLanguage(settings.language) ?? preferredLanguage(languages),
      results: isResultPublishing(settings.results) ? settings.results : "artifactUnlessSensitive",
      engine,
      heads: null,
      workingFolder: workingFolder !== profile.folder ? workingFolder : null,
      parentName: profile.parent ? this.host.profiles.find((candidate) => candidate.id === profile.parent)?.name ?? null : null,
      machine: machinePromptFor(this.host.options.dataDir),
    });
    return makeContext(input, {
      profile, engine,
      claudeWorkers: claudeWorkersMode(this.settingsFile() ?? {}) === "app",
      slots: withPluginSlots(this.promptSlots(), []),
      rules: activeRules,
    });
  }

  /** The developerInstructions for an app-managed Codex worker of this bot (M6: composed, never glued at launch). */
  codexWorkerPrompt(profile: BotProfile, workingFolder: string | null = null): string {
    return composeCodexWorker(this.workerContext(profile, "codex", workingFolder)).text;
  }

  /** The systemPrompt for an app-managed Antigravity worker of this bot (M6: composed, never glued at launch). */
  agyWorkerPrompt(profile: BotProfile, workingFolder: string | null = null, rules?: OrchestrationRules): string {
    return composeAgyWorker(this.workerContext(profile, "agy", workingFolder, rules), { rules }).text;
  }

  /**
   * The path bots are told for a command's guide: one that stays the same (`<data>/plugin-guides/<plugin>/…`, a link to the plugin
   * folder whose script the command runs: an override's, else the shipped one), so the prompt does not change when an override
   * comes or goes and a rebuilt guide is read by the next report a bot writes. Re-pointed each time prompts are built.
   */
  /**
   * What enabled plugins give a new head (agent-contributions.ts, engine-skills.ts): Claude's --plugin-dir folders (its parts,
   * and one made for each skill folder outside them, under `<data>/plugin-skills/claude`), the secrets' environment, the MCP
   * tools, and the skill folders Codex and Antigravity are pointed at. Skill folders go through `skillPlace`.
   * Maintainer's `botling-maintainer` skill is wired ONLY when `profile` is Maintainer, so regular bots never receive it (M5 / B14).
   */
  agentWiring(profile?: SpecialSkillsBot | null): { dirs: string[]; env: Record<string, string>; tools: string[]; skillRoots: string[]; mcpServers: Record<string, unknown>; externalMcp: Record<string, unknown> } {
    const contributions = agentContributions(this.host.plugins.registry);
    const place = (plugin: string, root: string) => this.skillPlace(plugin, root);
    // The common skill folder (`<data>/common-skills`, engine-skills.ts) is one more root for every engine, when it holds a skill.
    const common = commonSkillsRoot(join(this.host.options.dataDir, "common-skills"));
    // Maintainer's on-demand procedure skill (`botling-maintainer`, M5 / B14) is scoped solely to Maintainer.
    const maintainer = profile?.id !== undefined && profile.id === (this.host.maintainerId ?? MAINTAINER_ID) ? ensureMaintainerSkill(this.host.options.dataDir) : null;
    const knownBundled = this.host.options.skills?.bundledRoot;
    const bundled = knownBundled && commonSkillsRoot(knownBundled);
    const own = [
      ...contributions.skillRoots.filter((entry) => !entry.claude).map((entry) => ({ plugin: entry.plugin, root: place(entry.plugin, entry.root) })),
      ...(common ? [{ plugin: COMMON_SKILLS_PLUGIN, root: common }] : []),
      ...(maintainer ? [{ plugin: MAINTAINER_SKILLS_PLUGIN, root: maintainer }] : []),
    ];
    // `mcpServers`: the plugins' own MCP servers, for a head with the engine layer (`--strict-mcp-config` drops them; engine-layer.ts).
    const wiring = claudeWiring(contributions, claudeSkillFolders(own, join(this.host.options.dataDir, "plugin-skills", "claude")));
    // Claude reads the bundled skill in place using the resource folder’s native manifest.
    // The bot's special skills (special-skills.ts) are the last --plugin-dir, so the dirs before them are the same as for a bot without any. Claude only: the other engines' roots are shared by every bot.
    const special = profile ? this.specialSkillsReady(profile).dirs : [];
    const mcpServers = pluginMcpServers(contributions.claude);
    const externalMcp = profile && typeof this.settingsFile === "function"
      ? resolveActiveExternalMcp(this.settingsFile(), profile, { pluginMcp: mcpServers }).servers
      : {};
    return {
      ...wiring,
      dirs: [...(bundled ? [bundled] : []), ...wiring.dirs, ...special],
      skillRoots: [...new Set([...(bundled ? [bundled] : []), ...skillRootsWiring(contributions, place), ...(common ? [common] : []), ...(maintainer ? [maintainer] : [])])],
      mcpServers,
      externalMcp,
    };
  }

  /** The path engines are told for a plugin's skill folder (engine-skills.ts `placedSkillRoot`). */
  skillPlace(plugin: string, root: string, materialize = true): string {
    const command = this.host.plugins.agentCommands().find((candidate) => candidate.plugin === plugin && candidate.docs);
    if (!command) return root;
    const { folder, overrides } = this.commandSource(command);
    const target = appCommandFolder(folder, command.plugin, command.flag, overrides);
    return materialize
      ? placedSkillRoot(root, command, join(this.host.options.dataDir, "plugin-guides"), target)
      : sourceSkillRoot(root, command, target);
  }

  commandGuide(command: { plugin: string; folder: string; flag: string; docs: string | null }): string {
    const { folder, overrides } = this.commandSource(command);
    const docs = join(folder, relative(command.folder, command.docs!));
    return commandGuidePath({ ...command, folder, docs }, join(this.host.options.dataDir, "plugin-guides"), overrides);
  }

  private commandSource(command: { plugin: string; folder: string }) {
    const { builtIns, pushedCopies } = this.host.plugins.registry;
    const shipped = builtIns && join(builtIns, command.plugin);
    // The registry may still describe the previous push until it rescans. Always resolve its
    // command against the shipped declaration and the stamp on disk.
    if (shipped && (command.folder === shipped || dirname(command.folder) === join(this.host.options.dataDir, "builtin-overrides"))) {
      return { folder: shipped, overrides: pushedCopies };
    }
    return { folder: command.folder, overrides: null };
  }
}
