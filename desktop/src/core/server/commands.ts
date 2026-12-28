import { RESEARCH_TICKETS_VIEW } from "../../contract/research-tickets";
import { htmlDataPath, htmlDraftDataPath, htmlRenderAnswer, readHtmlRender } from "../app-tools/html-render-store";
// M7-S67: `CoreCommands` cut out of `Core` (core/server.ts). The command switch: `handle` (one case per contract command), `snapshot`, the
// settings view and `changeSetting`, and the two fields they own (`shownChat`, `snapshotHeld`). What it borrows from `Core` is the narrow
// `CommandsHost` below, used as `host.<member>` (the convention of `CoreWatch`, core/server/watch.ts); then the members as they were in `Core`.
import { slowPerf } from "../perf-slow";
import { ChatSearch } from "../chat-search";
import { readMachinePrompts, setMachinePrompt } from "../machine-prompts";
import type { ChatRecord } from "../store/records";
import { ticketsOf } from "../bot/tickets";
import { waitsOf } from "../bot/waiting-rows";
import type { Core } from "../server";
import { isAbsolute, join } from "node:path";
import { rmSync, statSync } from "node:fs";
import { agyPermissionSessions, changeAgyPermissions } from "../agent/agy-permissions";
import { discoveryFailure } from "../agent/model-discovery";
import { agyRuntimeStatus, validateAgyRuntimePath } from "../agy-runtime-settings";
import { writeIncoming } from "../attachments";
import { botChoicesFromDefaults, engineDefaultsFor } from "../engine-defaults";
import { appliedCodexWorkers, applySetting, codexWorkersJSON, readSettings, settingsView, writeSettings, type RawSettings } from "../settings";
import { claudeAutoCompactWindow, codexConfigFile } from "../engine-files";
import { attachmentFile as attachmentLinkFile } from "../../contract/attachment-url";
import { lineHasLink } from "../../browser-tab-menu";
import { botName } from "../projects";
import { ContractError, type Command, type ResultOf, type SettingsChange, type SettingsView } from "../../contract";
import { filePath, pageInCard } from "../page-preview";
import { PAGE_COMPONENT } from "../preview-url";
import { reportBadChart } from "./bad-chart";
import { withoutHeld } from "./held-lines";
import { profilePaths } from "../prompts";
import { storageItems } from "../storage";
import { usageView } from "../usage";
import { Layout } from "../store/workspace";
import { type ShownChat } from "../workspace";
import { ExternalMcpService } from "../external-mcp-service";
import { agentContributions } from "../plugins/agent-contributions";
import { pluginMcpServers } from "../agent/engine-layer";
import { OutsideMcpService } from "../outside-mcp/service";

/** A folder the user typed for the Gemini app connection: absolute and an existing folder, else refused before saving. */
function existingFolder(path: string): void {
  let ok = false;
  try { ok = isAbsolute(path) && statSync(path).isDirectory(); } catch { ok = false; }
  if (!ok) throw new ContractError("bad_request", "Choose an existing folder (an absolute path).");
}

/** What `CoreCommands` borrows from `Core`: exactly these members (`Core` passes itself; the type is the narrow interface). Grouped by the collaborator each belongs to. */
export type CommandsHost = Readonly<Pick<Core,
  // lifecycle and events
  | "activate"
  | "activated"
  | "epoch"
  | "event"
  | "log"
  | "options"
  | "seq"
  // bots
  | "bot"
  | "botView"
  | "bots"
  | "checkBot"
  | "closeSubBot"
  | "discussSubBot"
  | "mainBot"
  | "makeBot"
  | "order"
  | "profiles"
  | "removeBot"
  | "removed"
  // agents
  | "agentMessageCommand"
  | "agentStopCommand"
  | "agentTargets"
  | "agentView"
  | "agents"
  | "moveAgent"
  // plugins
  | "maintainer"
  | "pluginStore"
  | "plugins"
  // send
  | "attachmentFile"
  | "language"
  | "pending"
  | "send"
  | "sendWith"
  // waiting
  | "checkWorkspaceSoon"
  | "ignoreQuestion"
  | "ignoreWaiting"
  | "outId"
  | "waiting"
  // components and watch
  | "componentInfos"
  | "components"
  | "componentsTick"
  | "developerProject"
  | "pinOwner"
  | "reportComponent"
  | "reportFeedback"
  | "scanComponents"
  // called-in answers
  | "calledInAnswer"
  | "calledInGroupAnswer"
  | "calledInPick"
  // projects
  | "addProject"
  | "imported"
  | "projectFiles"
  // services
  | "agyInstaller"
  | "doctor"
  | "corePluginWorld"
  | "skills"
  | "storage"
  | "usage"
>>;

/** The current global Codex operation and the bot IDs it has yet to acknowledge. */
type PendingCodexDefaults = { fastOnly: boolean; remaining: string[] };

export class CoreCommands {
  constructor(private readonly host: CommandsHost) {}
  private madeOutsideMcp?: OutsideMcpService;
  /** The Gemini app connection (Settings > Engine setup; core/outside-mcp): made on first use, listening only while turned on. */
  get outsideMcp(): OutsideMcpService {
    return (this.madeOutsideMcp ??= new OutsideMcpService({
      settingsFile: Layout.settings(this.host.options.dataDir), log: (line) => this.host.log(line),
      ...(this.host.options.htmlMcpHome ? { home: this.host.options.htmlMcpHome } : {}),
    }));
  }
  /** Botling quits: stop listening and remove html-mcp.json (nothing when it was never made). */
  closeOutsideMcp(): Promise<void> { return this.madeOutsideMcp?.close() ?? Promise.resolve(); }
  private madeExternalMcp?: ExternalMcpService;
  private get externalMcp(): ExternalMcpService {
    return (this.madeExternalMcp ??= new ExternalMcpService({
      settingsFile: Layout.settings(this.host.options.dataDir),
      bots: () => [...this.host.bots.values()].map((bot) => ({ id: bot.profile.id, folder: bot.profile.folder })),
      pluginMcp: () => pluginMcpServers(agentContributions(this.host.plugins.registry).claude),
      changed: (botId) => { this.host.bots.get(botId)?.reloadPlugins(); },
    }));
  }

  private readonly chatSearch = new ChatSearch();

  /** The chat the main window shows now, as it last said (`chat.shown`); null: none, or not said yet. */
  shownChat: ShownChat | null = null;
  /** Whether the first chat.snapshot was held already (`firstSnapshotDelayMs`). */
  private snapshotHeld = false;

  async handle(cmd: Command, signal: AbortSignal): Promise<unknown> {
    if (!this.host.activated && !new Set<string>(["boot.commit", "chat.snapshot", "chat.open", "chat.meta", "settings.get", "plugins.list", "plugins.web", "plugins.file", "results.list", "waiting.list", "bot.settings", "usage.view", "doctor.view", "attachment.file", "card.image", "link.authorize", "chat.shown"]).has(cmd.type)) {
      throw new ContractError("conflict", "Waiting for the update boot receipt to commit. Please try again shortly.");
    }
    switch (cmd.type) {
      case "boot.commit": { const first = !this.host.activated; this.host.activate(); if (first) this.host.event({type:"plugins.updated",plugins:this.host.plugins.view()}); return {}; }
      case "chat.snapshot": {
        const delay = this.host.options.firstSnapshotDelayMs ?? 0;
        if (!cmd.botsOnly && delay > 0 && !this.snapshotHeld) {
          this.snapshotHeld = true;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
        return this.snapshot(cmd.botId, cmd.haveComponents, cmd.botsOnly);
      }
      case "chat.open": {
        const bot = this.host.bot(cmd.botId);
        const chat = { ...bot.snapshot(), ...this.chatExtras(bot.id) } satisfies ResultOf<"chat.open">;
        return cmd.have ? withoutHeld(chat, cmd.have) : chat;
      }
      case "chat.meta":
        return { ...this.host.bot(cmd.botId).snapshot(true), ...this.chatExtras(cmd.botId) } satisfies ResultOf<"chat.meta">;
      case "chat.send":
        // Uploads are botlingd's (its intent resolves them): refused here rather than sent without their pictures.
        if (cmd.uploads?.length) throw new ContractError("bad_request", "Uploads need botlingd; nothing was sent.");
        return this.host.send(cmd.botId, cmd.text, { replyTo: cmd.replyTo, to: cmd.to, ...(cmd.keepFiles ? { keepPending: true } : {}), ...(cmd.noCallIns ? { noCallIns: true } : {}) });
      case "plugins.list": return this.host.plugins.view();
      case "plugins.enable": return this.host.plugins.setEnabled(cmd.name, cmd.enabled);
      case "plugins.store": return cmd.refresh ? await this.host.pluginStore.refresh() : this.host.pluginStore.view();
      case "plugins.storeInstall": return await this.host.pluginStore.install(cmd.name, { direct: cmd.direct === true });
      case "plugins.storeDismiss": return this.host.pluginStore.dismiss(cmd.name);
      case "plugins.revert": { const problem = this.host.maintainer.revertPlugin(cmd.name); if (problem) throw new ContractError("conflict", problem); return this.host.plugins.view(); }
      case "plugins.remove": { const problem = this.host.maintainer.removePlugin(cmd.name); if (problem) throw new ContractError("conflict", problem); return this.host.plugins.view(); }
      case "plugins.setting": return this.host.plugins.setSetting(cmd.name, cmd.key, cmd.value);
      case "plugins.secret": return this.host.plugins.setSecret(cmd.name, cmd.key, cmd.value);
      case "plugins.command": return { result: await this.host.plugins.command(cmd.id, cmd.from, cmd.name, cmd.args) ?? null };
      case "plugins.linkCommand": {
        // A chat attachment's link (the chat origin's URL) stands for its file; the link must be in that bot or user line.
        const url = attachmentLinkFile(cmd.url, cmd.botId) ?? cmd.url;
        const line = this.host.bot(cmd.botId).lines().find((candidate) => candidate.id === cmd.messageId);
        if (!line || (line.role !== "bot" && line.role !== "user") || !lineHasLink(line, url)) throw new ContractError("not_found", "That link is not in that message.");
        return { result: await this.host.plugins.linkCommand(cmd.id, { botId: cmd.botId, messageId: cmd.messageId, url }) ?? null };
      }
      case "plugins.tabCommand": return { result: await this.host.plugins.tabCommand(cmd.id, { botId: cmd.botId, tabId: cmd.tabId, url: cmd.url }) ?? null };
      case "plugins.panel": return this.host.plugins.panel(cmd.name, cmd.panel);
      case "plugins.call": return { result: await this.host.plugins.call(cmd.name, cmd.method, cmd.params, cmd.from) ?? null };
      case "plugins.approvalAsk": return this.host.plugins.approvalAsk(cmd.name, cmd.botId, cmd.command, cmd.folder, cmd.card, cmd.component, cmd.detail, cmd.from);
      case "plugins.approve": return this.host.plugins.approve(cmd.name, cmd.botId, cmd.command, cmd.folder, cmd.component, cmd.detail);
      case "plugins.tileImages": return this.host.plugins.tileImages(cmd.name, cmd.botId, cmd.data);
      case "plugins.noteSnapshot": return this.host.plugins.noteSnapshot(cmd.name, cmd.botId, cmd.picture);
      case "plugins.linkTarget": return this.host.plugins.linkTarget(cmd.name, cmd.botId, cmd.href);
      case "plugins.web": return this.host.activated ? this.host.plugins.webSpecsAnswer(this.host.epoch, cmd.have, cmd.byRef ? new Set(cmd.need) : undefined) : { specs: [] };
      case "settings.get": return this.settingsNow();
      case "agy.runtime.install": {
        if (process.env.BOTLING_AGY_ACP_PATH) throw new Error('BOTLING_AGY_ACP_PATH overrides saved settings. Remove it and restart Botling before installing from Doctor.');
        const path = await this.host.agyInstaller.install(this.host.options.dataDir);
        this.changeSetting({ key: 'agyAcpPath', value: path });
        return this.host.doctor.run(false);
      }
      case "agy.runtime.check": return agyRuntimeStatus(readSettings(Layout.settings(this.host.options.dataDir)), this.host.options.dataDir);
      case "projects.add": return this.host.addProject(cmd.folder);
      case "tabs.list": return { tabs: this.host.corePluginWorld.tabs.list(cmd.owner) };
      case "tabs.bind": return { tab: await this.host.corePluginWorld.tabs.bind(cmd) };
      case "bots.create": {
        const made = this.host.makeBot(cmd.name, cmd.job, { setUp: true });
        if (made.kind === "empty") throw new ContractError("bad_request", "A bot needs a name and a job.");
        if (made.kind === "taken" || made.kind === "removedByUser") throw new ContractError("conflict", `No bot was made: the name "${botName(cmd.name)}" is already used by a project or the app.`);
        return { botId: made.botId, created: made.kind === "made" };
      }
      case "bots.remove": return this.host.removeBot(cmd.botId);
      case "subagent.settle": return this.host.bot(cmd.botId).settleSubagent(cmd.subagentId, cmd.settled);
      case "link.authorize": {
        const lines=this.host.bot(cmd.botId).lines();
        const context=cmd.messageId?lines.find(line=>line.id===cmd.messageId):null;
        const pin=cmd.pinId?await this.host.pinOwner(cmd.botId,cmd.pinId,null):null;
        if(cmd.pinId&&(!pin||typeof pin.linkAuthor!=="string"))return {result:false,linked:false};
        // A component inherits its own reply's author, never a guest's links merely because they
        // appear in the same host/group chat. Notices can echo user text and grant no authority.
        if(cmd.messageId&&(!context||context.role!=="bot"))return {result:false,linked:false};
        // Automatically generated preview frames come from Markdown, without stored displays.
        const author=(line:typeof lines[number])=>typeof line.sourceID==='string'?line.sourceID.toUpperCase():cmd.botId;
        const owner=pin?String(pin.linkAuthor).toUpperCase():context?author(context):cmd.botId;
        const same=(url:string)=>url===cmd.url||(filePath(url)!==null&&filePath(url)===filePath(cmd.url));
        let result=false,linked=false;
        for(const line of lines){
          if(line.role!=="bot"&&!(cmd.source==="user"&&line.role==="notice"))continue;
          const match=[...line.text.matchAll(/\[[^\]\n]+\]\(([^)\s]+)\)/g)].some(value=>same(value[1]!));
          const shown=line.displays?.some(display=>display.name===PAGE_COMPONENT&&same(pageInCard(display.data)??""));
          if(match||shown){if(line.role==="bot")result=true;if(cmd.source==="user"||line.role==="bot"&&author(line)===owner)linked=true;}
        }
        // A card's picture in the lightbox (its Open in Preview / Show in Finder): exactly the file its token
        // stands for, a picture some component's data named (what the chat origin's card-image route serves).
        if(cmd.cardImage&&this.host.components.images.covers(cmd.cardImage,cmd.url)){result=true;linked=true;}
        // A file attached in this chat (yours, a relayed report's, a reply's): the app copied it into
        // the bot's folder and the chat shows it, so your click on it opens it (a component's does not).
        if(cmd.source==="user"&&!cmd.messageId&&!cmd.pinId&&lines.some(line=>line.attachments?.some(file=>typeof file?.url==="string"&&same(file.url))))linked=true;
        // A ticket's report, opened from the ticket-mode pane: your own press only.
        if(cmd.source==="user"&&!cmd.messageId&&!cmd.pinId&&ticketsOf(this.host.bot(cmd.botId)).isReport(cmd.url)){result=true;linked=true;}
        return {result,linked};
      }
      case "results.list": return { results: this.host.bot(cmd.botId).results().slice(0, 200) };
      case "storage.list": {
        const bot = this.host.bot(cmd.botId);
        const artifacts = bot.profile.folder ? profilePaths(bot.profile).artifacts : null;
        return { items: storageItems(artifacts, this.host.storage.refs(cmd.botId), bot.subagentRowBook.linkedFiles()), artifacts };
      }
      // Main checked the paths are files (main.ts storageAdd).
      case "storage.add": this.host.bot(cmd.botId); return { added: this.host.storage.add(cmd.botId, cmd.paths) };
      case "storage.remove": this.host.bot(cmd.botId); return { removed: this.host.storage.remove(cmd.botId, cmd.id) };
      case "waiting.list": return this.host.waiting();
      case "waiting.ignore": return this.host.ignoreWaiting(cmd.botId, cmd.text);
      case "settings.set": return this.changeSetting(cmd.change);
      case "machinePrompts.get": return readMachinePrompts(this.host.options.dataDir);
      case "machinePrompts.set": {
        const view = setMachinePrompt(this.host.options.dataDir, cmd.satelliteId, cmd.text);
        // This machine's text is in every head's instructions: each takes it as it takes a changed skill (`pluginStamp`).
        if (cmd.satelliteId === undefined) for (const bot of this.host.bots.values()) bot.reloadPlugins();
        return view;
      }
      case "engineDefaults.applyAll": return this.applyEngineDefaultsToAll();
      case "bot.settings": return this.host.bot(cmd.botId).settingsView();
      case "bot.alwaysAllowed": return { entries: this.host.bot(cmd.botId).alwaysAllowedEntries };
      case "bot.alwaysAllowed.remove": return { entries: this.host.bot(cmd.botId).removeAlwaysAllowed(cmd.entry) };
      case "skills.view": return this.host.skills.readView();
      case "skills.setBot": this.host.checkBot(cmd.botId); return this.host.skills.readView(this.host.skills.setBot(cmd.botId, cmd.skill, cmd.on));
      case "skills.common": return this.host.skills.readView(this.host.skills.common(cmd.skill, cmd.op));
      case "skills.apply": return this.host.skills.readView(this.host.skills.apply(cmd.mode, cmd.seen));
      case "externalMcp.view": this.host.checkBot(cmd.botId); return this.externalMcp.view(cmd.botId);
      case "externalMcp.setBot": this.host.checkBot(cmd.botId); return this.externalMcp.setBot(cmd.botId, cmd.name, cmd.source, cmd.on, cmd.configHash);
      case "tickets.pane": {
        const bot = this.host.bot(cmd.botId), done = await ticketsOf(bot).pane(cmd);
        // The pane's arrow: the project's 研究工單 tab, which reads the ticket to show from what `pane` left.
        if (cmd.do === "open") this.host.event({ type: "plugins.openTab", plugin: "botling.tickets", view: RESEARCH_TICKETS_VIEW, botId: bot.profile.parent ?? cmd.botId });
        return done;
      }
      case "bot.configure": {
        const { type: _type, botId, ...change } = cmd;
        const bot = this.host.bot(botId);
        if (change.codexWorkerFast !== undefined || change.codexWorkers !== undefined) {
          const file = Layout.settings(this.host.options.dataDir);
          const raw = readSettings(file, true);
          const pending = this.pendingCodexDefaults(raw);
          // Finish and durably acknowledge the earlier global write before this later local write.
          // A crash on either side of the acknowledgement leaves the two operations in causal order.
          if (pending?.remaining.includes(bot.id)) this.syncCodexBot(file, raw, pending, bot.id);
        }
        return bot.configure(change);
      }
      case "bot.restart": return this.host.bot(cmd.botId).restartNow();
      case "files.add": {
        this.host.bot(cmd.botId);
        if (!cmd.clipboard) return { files: this.host.pending.addPaths(cmd.botId, cmd.paths) };
        if (cmd.paths.length !== 1 || !cmd.paths[0]) throw new ContractError("bad_request", "Choose one clipboard image.");
        return { files: await this.host.pending.addClipboardPath(cmd.botId, cmd.paths[0]) };
      }
      case "files.data": this.host.bot(cmd.botId); return { files: await this.host.pending.addData(cmd.botId, cmd.name, cmd.base64) };
      case "files.remove": this.host.checkBot(cmd.botId); return { files: this.host.pending.remove(cmd.botId, cmd.id) };
      case "project.files": {
        this.host.bot(cmd.botId);
        const profile = this.host.profiles.find(p => p.id === cmd.botId);
        if (!profile) throw new ContractError("not_found", "No project.");
        return this.host.projectFiles.search(profile.folder, cmd.query);
      }
      case "project.preview": {
        this.host.bot(cmd.botId);
        const profile = this.host.profiles.find(p => p.id === cmd.botId);
        if (!profile) throw new ContractError("not_found", "No project.");
        return this.host.projectFiles.preview(profile.folder, cmd.path);
      }
      case "attachment.file": return this.host.attachmentFile(cmd.botId, cmd.ref, cmd.line);
      case "plugins.loaded": this.host.plugins.webLoaded(cmd.name); return {};
      case "plugins.failed": this.host.plugins.webFailed(cmd.name, cmd.message); return {};
      case "plugins.notice": this.host.plugins.webNotice(cmd.name, cmd.text); return {};
      case "plugins.file": return this.host.plugins.webFile(cmd.name, cmd.path);
      case "heads.set": return this.host.bot(cmd.botId).setHeads(cmd.engines);
      case "usage.view": if (!cmd.localOnly) await this.host.usage.refresh(); return usageView(this.host.usage.view(), cmd.localOnly);
      case "doctor.view": return this.host.doctor.view();
      case "devInstall.view":
        return this.host.corePluginWorld.devInstall.view(this.host.mainBot(), this.host.bots.values(), this.host.doctor.updatesUnderWay);
      case "devInstall.install": return this.host.corePluginWorld.devInstall.install(this.host.mainBot(), cmd.cardId);
      case "doctor.run": return this.host.doctor.run(cmd.includeLatest);
      case "doctor.update": return this.host.doctor.update(cmd.tool, cmd.confirmed);
      case "heads.answerWith": return this.host.bot(cmd.botId).setAnswerWith(cmd.to);
      case "handoff.stop": return this.host.bot(cmd.botId).stopHandoff(cmd.handoffId);
      case "rounds.stop": return this.host.bot(cmd.botId).group.stopRounds();
      case "chat.ignoreQuestion": return this.host.ignoreQuestion(cmd.botId, cmd.messageId);
      case "chat.choose": return this.host.calledInPick(cmd.botId, cmd.messageId, cmd.index) ?? this.host.bot(cmd.botId).choose(cmd.messageId, cmd.index, cmd.text);
      case "chat.answer": {
        // A component's pictures: written to incoming/, kept by the bot with the answer, then removed.
        const files = (cmd.images ?? []).flatMap((image) => writeIncoming(join(this.host.options.dataDir, "incoming"), image.name, image.base64) ?? []);
        try {
          if (cmd.picks) return this.host.calledInGroupAnswer(cmd.botId, cmd.messageId, cmd.picks, files.length) ?? this.host.bot(cmd.botId).answer(cmd.messageId, cmd.text, files, cmd.picks);
          return this.host.calledInAnswer(cmd.botId, cmd.messageId, cmd.text, files.length) ?? this.host.bot(cmd.botId).answer(cmd.messageId, cmd.text, files);
        } finally { for (const file of files) rmSync(file, { force: true }); }
      }
      case "chat.react": return this.host.bot(cmd.botId).react(cmd.messageId, cmd.emoji, cmd.present);
      case "chat.history": return this.host.bot(cmd.botId).history(cmd.before, cmd.bytes, cmd.until);
      case "chat.search": return this.chatSearch.run(cmd.botIds.flatMap((botId) => {
        const bot = this.host.bots.get(botId);
        return bot ? [{ botId, records: bot.records, view: (record: ChatRecord) => bot.messageView(record) }] : [];
      }), cmd.query, cmd.limit, cmd.key);
      case "chat.htmlRender": {
        const bot = this.host.bot(cmd.botId);
        return htmlRenderAnswer(bot.views.htmlDraft(cmd.messageId, cmd.renderId) ?? readHtmlRender(bot.store.directory, cmd.messageId, cmd.renderId), cmd.part);
      }
      case "chat.htmlData": {
        const bot = this.host.bot(cmd.botId);
        const draft = bot.views.htmlDraftData(cmd.messageId, cmd.renderId);
        return { path: draft ? htmlDraftDataPath(draft, cmd.name) : htmlDataPath(bot.store.directory, cmd.messageId, cmd.renderId, cmd.name) };
      }
      case "task.output": return this.host.bot(cmd.botId).taskOutput(cmd.messageId, cmd.taskId);
      case "waits.view": return { waits: await waitsOf(this.host.bot(cmd.botId)).rows(cmd.peek === true) };
      case "subagent.view": return this.host.agentView(cmd.botId, cmd.subagentId);
      case "worker.cwd": {
        this.host.checkBot(cmd.botId);
        // Where the worker runs: its host bot's session folder (a worktree when one is set), else that bot's own folder.
        const record = this.host.agents.byHostBot(cmd.botId, cmd.subagentId) ?? this.host.agents.movedIn(cmd.botId).find((candidate) => candidate.nativeId === cmd.subagentId);
        const hostId = record?.host.botId ?? cmd.botId;
        const profile = this.host.profiles.find((candidate) => candidate.id === hostId);
        return { cwd: this.host.plugins.sessionFolder(hostId)?.cwd ?? record?.host.folder ?? profile?.folder ?? null };
      }
      case "agent.targets": return this.host.agentTargets(cmd.botId, cmd.subagentId);
      case "agent.move": return this.host.moveAgent(cmd.botId, cmd.subagentId, cmd.to, { notifyAgent: cmd.notifyAgent === true });
      case "agent.message": return this.host.agentMessageCommand(cmd.botId, cmd.subagentId, cmd.text, cmd.resumeRun);
      case "agent.stop": return this.host.agentStopCommand(cmd.botId, cmd.subagentId);
      case "card.redo": throw new ContractError("not_found", "There is no card for that worker.");
      case "subbot.close": return this.host.closeSubBot(cmd.botId, { deleteFiles: cmd.deleteFiles === true });
      case "subbot.discuss": return this.host.discussSubBot(cmd.botId);
      case "chat.shown": {
        if (cmd.botId) this.host.checkBot(cmd.botId);
        // The main window says what it shows; plugins watching the workspace hear it (kind "current").
        this.shownChat = cmd.botId ? { botId: cmd.botId, view: cmd.view, tab: cmd.tab } : null;
        this.host.checkWorkspaceSoon();
        if (this.host.activated && cmd.botId && cmd.view === "tab" && cmd.tab) {
          const tab = this.host.plugins.view().mainTabs?.find(view => `${view.plugin}/${view.id}` === cmd.tab);
          if (tab) this.host.corePluginWorld.tabs.ensure(cmd.botId, { kind: "view", plugin: tab.plugin, view: tab.id });
        }
        return { shown: true };
      }
      case "chat.read": {
        // You read it up to its newest line: plugins hear how much was unread before (`chatRead`).
        const bot = this.host.bot(cmd.botId);
        this.host.plugins.event("chatRead", { botId: this.host.outId(bot.id), ...bot.recordsBook.readMark() });
        return bot.read();
      }
      case "component.command": return this.host.bot(cmd.botId).cards.componentCommand(cmd.messageId, cmd.index, cmd);
      case "component.approve": return this.host.bot(cmd.botId).cards.componentApprove(cmd.messageId, cmd.index, cmd);
      case "component.detail": return this.host.bot(cmd.botId).cards.componentDetail(cmd.name, cmd.folder, cmd.values, cmd.card, cmd.command);
      case "component.save": return this.host.bot(cmd.botId).cards.componentSave(cmd.messageId, cmd.index, cmd.data);
      case "component.report": return { sent: await this.host.reportComponent(cmd) };
      case "chat.badChart": return await reportBadChart(this.host, cmd);
      case "chat.feedback": {
        const incoming = join(this.host.options.dataDir, "incoming");
        const pictures = cmd.images.flatMap((image) => writeIncoming(incoming, image.name, image.base64) ?? []);
        const shot = cmd.screenshot ? writeIncoming(incoming, "feedback.png", cmd.screenshot) : null;
        try { return { sent: this.host.reportFeedback(cmd.text, cmd.messageId, this.host.bot(cmd.botId), shot, pictures) }; }
        finally { for (const file of [...pictures, ...(shot ? [shot] : [])]) rmSync(file, { force: true }); }
      }
      case "engine.models": {
        const bot = this.host.bot(cmd.botId);
        return this.host.options.engineModels?.(cmd.engine, bot.profile, cmd.refresh) ?? discoveryFailure(cmd.engine, "unsupported", "Model discovery is unavailable in this runtime.");
      }
      case "codex.models": return { models: ((await this.host.options.codexModels?.()) ?? []).slice(0, 200).map((model) => ({ id: model.id.slice(0, 200), name: model.name.slice(0, 200), isDefault: model.isDefault, efforts: model.efforts?.slice(0, 10) ?? null })) };
      case "component.revert": {
        const problem = this.host.components.library.revert(cmd.name);
        if (problem) this.host.mainBot()?.appNotice(`Couldn't revert component "${cmd.name}": ${problem}`);
        this.host.componentsTick();
        return { reverted: !problem, problem };
      }
      case "card.image": {
        const file = this.host.components.images.file(cmd.token);
        if (!file) throw new ContractError("not_found", "No such picture.");
        return file satisfies ResultOf<"card.image">;
      }
      case "turn.stop": return this.host.bot(cmd.botId).stop(cmd.turnId);
      case "turn.await": return this.host.bot(cmd.botId).await(cmd.turnId, signal);
      case "routines.list": return this.host.bot(cmd.botId).routines.routinesView();
      case "routines.change": {
        const { type: _type, botId: _bot, requestId, ...rest } = cmd;
        return this.host.bot(cmd.botId).changeRoutine({ ...rest, ...(requestId ? { request_id: requestId } : {}) });
      }
      default: throw new ContractError("not_found", `The core does not handle ${cmd.type}.`);
    }
  }

  /**
   * Every bot and one chat. The component templates (24 of them, 750 KB) go only when the caller does not hold this version
   * of the list: `haveComponents` is the `componentsStamp` of an earlier answer, and it is trusted only for the same core run
   * (the stamp starts with the epoch) and the same library stamp, the one that makes `components.updated` fire.
   */
  snapshot(botId?: string, haveComponents?: string, botsOnly?: boolean): ResultOf<"chat.snapshot"> {
    const began = performance.now();
    const snapshot = this.assembleSnapshot(botId, haveComponents, botsOnly);
    slowPerf("snapshot", began, { bots: snapshot.bots.length });
    return snapshot;
  }

  private assembleSnapshot(botId?: string, haveComponents?: string, botsOnly?: boolean): ResultOf<"chat.snapshot"> {
    const componentsStamp = `${this.host.epoch}:${this.host.components.library.stamp}`;
    const unchanged = haveComponents === componentsStamp;
    const views = this.host.order.map((id) => this.host.botView(this.host.bots.get(id)!));
    if (botsOnly) {
      return {
        epoch: this.host.epoch,
        seq: this.host.seq,
        bots: views,
        imported: null,
        chat: null,
        botsOnly: true as const,
        components: unchanged ? {} : this.host.componentInfos(),
        componentsStamp,
        ...(unchanged ? { componentsUnchanged: true as const } : {}),
      };
    }
    const bot = botId === undefined ? this.host.mainBot() : this.host.bot(botId);
    return {
      epoch: this.host.epoch,
      seq: this.host.seq,
      bots: views,
      imported: this.host.imported,
      chat: bot ? { ...bot.snapshot(), ...this.chatExtras(bot.id) } : null,
      chatReads: true,
      components: unchanged ? {} : this.host.componentInfos(),
      componentsStamp,
      ...(unchanged ? { componentsUnchanged: true as const } : {}),
      plugins: this.host.plugins.view(),
      settings: this.settingsNow(),
      doctor: this.host.doctor.view(),
      waiting: this.host.waiting(),
    };
  }

  private chatExtras(botId: string) {
    return { decorations: this.host.plugins.decorations(botId), pluginData: this.host.plugins.chatData(botId),
      pendingFiles: this.host.pending.views(botId) };
  }

  settingsNow(): SettingsView {
    return { ...settingsView(readSettings(Layout.settings(this.host.options.dataDir)), this.host.language()), agyPermissionSessions: agyPermissionSessions(),
      claudeAutoCompactWindow: claudeAutoCompactWindow(), codexConfigFile: codexConfigFile(), htmlMcp: this.outsideMcp.view() };
  }

  /**
   * "Apply to all bots" (the Settings page asked first; the command carries `confirmed`): every bot's engines, models,
   * effort and primary become the app's defaults. One that cannot (read-only, an engine that is not available) is listed, the rest go on.
   */
  private async applyEngineDefaultsToAll(): Promise<ResultOf<"engineDefaults.applyAll">> {
    const choices = botChoicesFromDefaults(engineDefaultsFor(readSettings(Layout.settings(this.host.options.dataDir))));
    const failed: { botId: string; name: string; reason: string }[] = [];
    let applied = 0;
    for (const [botId, bot] of [...this.host.bots]) {
      try { await bot.settings.applyEngineChoices(choices); applied += 1; }
      catch (error) { failed.push({ botId, name: bot.profile.name, reason: String((error as Error)?.message ?? error).slice(0, 300) }); }
    }
    this.host.log(`engine defaults applied to ${applied} bots, ${failed.length} failed`);
    return { applied, failed };
  }

  private pendingCodexDefaults(raw: RawSettings): PendingCodexDefaults | null {
    const value = raw.pendingCodexWorkerDefaults;
    // The old boolean carried no per-bot progress.
    if (value === true) return { fastOnly: false, remaining: [...this.host.bots.keys()] };
    if (!value || typeof value !== "object" || !("fastOnly" in value) || typeof value.fastOnly !== "boolean" ||
        !("remaining" in value) || !Array.isArray(value.remaining) || !value.remaining.every(id => typeof id === "string")) return null;
    return { fastOnly: value.fastOnly, remaining: value.remaining };
  }

  private syncCodexBot(file: string, raw: RawSettings, pending: PendingCodexDefaults, botId: string) {
    const workers = appliedCodexWorkers(raw);
    this.host.bots.get(botId)?.applyEngineDefaults(pending.fastOnly ? { codexWorkerFast: workers.fast } : { codexWorkers: codexWorkersJSON(workers) });
    // If this checkpoint fails, only an unacknowledged write can replay. A local Codex edit
    // also passes through this checkpoint, so no later accepted edit can be overwritten.
    pending.remaining = pending.remaining.filter(id => id !== botId);
    if (pending.remaining.length) raw.pendingCodexWorkerDefaults = pending;
    else delete raw.pendingCodexWorkerDefaults;
    writeSettings(file, raw);
  }

  /** One change on the Settings page: saved in settings.json (other keys kept), then told to every window. */
  changeSetting(change: SettingsChange): SettingsView {
    const file = Layout.settings(this.host.options.dataDir);
    const codexChange = change.key === "codexWorkers" || change.key === "codexWorkersFollow";
    const before = readSettings(file, codexChange || change.key === "workerRoute");
    const developerBefore = this.host.developerProject();
    if (change.key === "agyAcpPath" && change.value?.trim()) validateAgyRuntimePath(change.value.trim(), this.host.options.dataDir);
    if (change.key === "htmlMcpOutputDir" && change.value?.trim()) existingFolder(change.value.trim());
    const next = applySetting(before, change);
    let pending = codexChange ? this.pendingCodexDefaults(before) : null;
    if (codexChange) {
      const workers = appliedCodexWorkers(next);
      const previous = appliedCodexWorkers(before);
      const fastOnly = workers.model === previous.model && workers.effort === previous.effort;
      const changed = fastOnly ? workers.fast !== previous.fast : JSON.stringify(workers) !== JSON.stringify(previous);
      if (changed) pending = { fastOnly: fastOnly && pending?.fastOnly !== false, remaining: [...this.host.bots.keys()] };
      if (pending?.remaining.length) next.pendingCodexWorkerDefaults = pending;
      else delete next.pendingCodexWorkerDefaults;
    }
    writeSettings(file, next);
    if (change.key === "developerMode") this.host.scanComponents();
    if (change.key === "agyBypassPermissions" && before.agyBypassPermissions !== change.value) changeAgyPermissions(change.value);
    // botling.dev gives builds a fresh start after failures when developer mode is turned on again, and tells the developer
    // project's manager at once if awake, else at its next wake (`setDeveloperMode`).
    const developerNow = this.host.developerProject();
    // app_settings follows the developer project (bot-options.ts): the head that gained or lost it reloads before its next message.
    if (developerNow?.id !== developerBefore?.id) for (const bot of [developerBefore, developerNow]) bot?.reloadPlugins();
    if ((change.key === "developerMode" && change.value === true) || developerNow?.id !== developerBefore?.id) {
      this.host.plugins.event("developerChanged", { before: developerBefore?.id ?? null, now: developerNow?.id ?? null, turnedOn: change.key === "developerMode" && change.value === true });
    }
    // The engine defaults go to every bot at once (`setSubagentModelDefault`, `setCodexWorkerDefaults`).
    const current = settingsView(next);
    const model = current.subagentModel;
    if (change.key === "subagentModel" && model !== settingsView(before).subagentModel) {
      for (const bot of this.host.bots.values()) bot.applyEngineDefaults({ subagentModel: model });
    }
    const subagentEffort = settingsView(next).subagentEffort;
    if (change.key === "subagentEffort" && subagentEffort !== settingsView(before).subagentEffort) {
      for (const bot of this.host.bots.values()) bot.applyEngineDefaults({ subagentEffort });
    }
    if (pending) {
      for (const botId of pending.remaining) this.syncCodexBot(file, next, pending, botId);
    }
    // The Antigravity workers' defaults go to every bot as the Claude subagents' do (each worker reads its bot's at its start).
    for (const key of ["agyWorkerModel", "agyWorkerEffort"] as const) {
      const now = settingsView(next)[key];
      if (change.key === key && now !== settingsView(before)[key]) for (const bot of this.host.bots.values()) bot.applyEngineDefaults({ [key]: now });
    }
    if (change.key === "defaultPrimaryEngine" || change.key === "defaultEngines") for (const bot of this.host.bots.values()) bot.views.appPrimaryChanged();
    if (change.key === "claudeWorkerLimit") for (const bot of this.host.bots.values()) bot.views.claudeWorkerLimitChanged();
    if (change.key === "language" || change.key === "botLook" || change.key === "claudeWorkerLimit") this.host.plugins.appSettingsChanged();
    const view = this.settingsNow();
    this.host.event({ type: "settings.updated", settings: view });
    return view;
  }
}
