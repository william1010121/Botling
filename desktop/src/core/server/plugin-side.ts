import { withoutRenderMarkers } from "../bot/view-functions";
// M7-S66: `CorePluginSide` cut out of `Core` (core/server.ts). The plugins' side of the core: how plugins see a bot, the events plugins hear, who writes into the plugin folder, a reply's fan-out, and the calls Botling 3's server makes on the core. Same convention as `CoreWatch` (core/server/watch.ts, in its header): what it borrows from `Core`
// is the narrow `PluginSideHost` below, used as `this.host.x`; then the members as they were in `Core`, byte for byte (a member that `Core` or another collaborator calls lost its `private`).
import type { Core } from "../server";
import { join, sep } from "node:path";
import { studioWorld } from "../studio-world";
import type { StudioWorld } from "../plugins/studio-seam";
import { ContractError, type BotView, type Event, type ResultOf } from "../../contract";
import { Bot, type PresetTurnIds, type Status as TurnStatus } from "../bot";
import { toSwiftDate, type ChatRecord } from "../store/records";
import { status } from "../../contract/bot-status";
import type { BotInfo } from "../plugins";

/** What `CorePluginSide` borrows from `Core`: exactly these 21 members (`Core` passes itself; the type is the narrow interface). */
export type PluginSideHost = Readonly<Pick<Core,
  | "bot"
  | "bots"
  | "checkBot"
  | "components"
  | "componentsTick"
  | "conversations"
  | "deliverInboxes"
  | "isSubBot"
  | "mainBot"
  | "mainBotId"
  | "maintainer"
  | "maintainerId"
  | "options"
  | "order"
  | "outId"
  | "pending"
  | "plugins"
  | "profiles"
  | "removed"
  | "send"
  | "subBotReplied"
>>;

export class CorePluginSide {
  constructor(private readonly host: PluginSideHost) {}

  private settlingMaintainer = false;

  /** How plugins see a bot (`Workspace.info(for:)`): "main", or its id. */
  /** The bot a plugin names ("main": the main bot), unless it was taken out of the column. */
  private studioCache: StudioWorld | null = null;
  studioNow(): StudioWorld {
    return (this.studioCache ??= studioWorld({
      // Every chat a spec can be in (`chatsWithPins`).
      chats: () => [...this.host.order.flatMap((id) => (this.host.removed.has(id) ? [] : [this.host.bots.get(id)!]))],
      bot: (id) => (this.host.removed.has(id) ? null : this.host.bots.get(id) ?? null),
      library: this.host.components.library,
      commands: this.host.components.commands,
      maintainer: this.host.maintainer,
      maintainerBot: () => this.host.bots.get(this.host.maintainerId) ?? null,
      componentBots: () => this.host.order.filter((id) => id !== this.host.maintainerId && !this.host.removed.has(id) && !this.host.isSubBot(id)).map((id) => this.host.bots.get(id)!),
      componentsChanged: () => this.host.componentsTick(),
      mainId: this.host.mainBotId,
    }));
  }

  pluginBot(botId: string): Bot | null {
    const id = botId === "main" ? (this.host.mainBot()?.id ?? "") : botId;
    return !id || this.host.removed.has(id) ? null : this.host.bots.get(id) ?? null;
  }

  /** The workers seen at work, so each one's end is told once (`workerDone`). */
  private readonly workersAtWork = new Set<string>();

  /** The runs whose start was announced (`workerStarted`), so a repeated view of a run is not told again. */
  private readonly workersStarted = new Set<string>();

  /**
   * The task ids named by the app messages a turn carries: a worker's final report or an interim note (`<app_task_result task_id="…">`). Only a turn the app began
   * (`origin: "app"`) is read: the user's own words (a pasted old report) name no worker. The turn's words may start with a restart note or saved memory, so the
   * whole text is read (cut at 40,000 characters), not only its start.
   */
  private reportsOf(turnOf: () => { words?: unknown; origin?: unknown } | null | undefined): string[] {
    let words = "";
    try { const turn = turnOf(); words = turn?.origin === "app" && typeof turn.words === "string" ? turn.words.slice(0, 40_000) : ""; } catch { /* no turn to read: no reports */ }
    const ids: string[] = [];
    for (const m of words.matchAll(/<app_(?:task_result|worker_note) task_id="([A-Za-z0-9_.:-]{1,100})"/g)) if (!ids.includes(m[1]!) && ids.length < 8) ids.push(m[1]!);
    return ids;
  }

  /** The job name a worker's bot gave it with app_handoff's `group` (undefined: none, or the bot's records cannot be read now). */
  private jobNameOf(botId: string, workerId: string): string | undefined {
    try { return this.host.bots.get(botId)?.subagents.get(workerId)?.group; } catch { return undefined; }
  }

  /** The owner's side of a worker's note (app_notify_owner): plugins listening hear it, with its words. */
  workerNoted(botId: string, note: { id?: string; kind: "report" | "question"; message: string }) {
    if (!note.id) return;
    this.host.plugins.event("workerNote", { botId: this.host.outId(botId), workerId: note.id, kind: note.kind, message: note.message.slice(0, 20_000) });
  }

  /** What plugins listening with `events.on` hear of a core event. */
  pluginEvent(event: Event) {
    if (!("botId" in event)) return;
    const botId = this.host.outId(event.botId);
    if (event.type === "message.added" && event.message.role === "user") {
      this.host.plugins.event("messagePosted", { botId, role: "user", text: event.message.text, id: event.message.id });
    } else if (event.type === "turn.started") {
      // The workers whose report or note this turn carries (the app's own message names them): the pin area files the bot's reply with them.
      const owner = event.botId;
      const reports = this.reportsOf(() => this.host.bots.get(owner)?.turn);
      this.host.plugins.event("turnStarted", { botId, turnId: event.turnId, ...(reports.length ? { reports } : {}) });
    } else if (event.type === "turn.finished") {
      const text = withoutRenderMarkers(event.text);
      if (event.status === "done" && text.trim()) this.host.plugins.event("messagePosted", { botId, role: "bot", text, id: event.messageId });
      this.host.plugins.event("turnFinished", { botId, ok: event.status === "done", reply: text });
    } else if (event.type === "subagent.updated") {
      // Keyed by the worker and its run: the copy for an agent's owner, and views sent again, are not new ends.
      const key = `${event.subagent.id}/${event.subagent.execution?.run ?? 0}`;
      if (event.subagent.status === "running") {
        const fresh = !this.workersAtWork.has(key);
        if (this.workersAtWork.size < 2_000) this.workersAtWork.add(key);
        // A worker that began a run for a job its bot named (`group`): announced once (a restart, or a copy of the view, is the same run).
        if (fresh && !this.workersStarted.has(key)) {
          const group = this.jobNameOf(event.botId, event.subagent.id);
          if (typeof group === "string" && group.trim()) {
            if (this.workersStarted.size >= 2_000) this.workersStarted.delete(this.workersStarted.values().next().value!);
            this.workersStarted.add(key);
            this.host.plugins.event("workerStarted", { botId, workerId: event.subagent.id, group: group.trim().slice(0, 80), title: event.subagent.title.slice(0, 200) });
          }
        }
      } else {
        // `workerReport` has its own book (a cursor per run), so it does not depend on the 2,000 above.
        this.host.plugins.workerEnded(event.subagent.id, event.subagent.execution?.run ?? 0, event.subagent.status, event.subagent.result ?? "");
        if (this.workersAtWork.delete(key)) this.host.plugins.event("workerDone", { botId, workerId: event.subagent.id, status: event.subagent.status, report: event.subagent.result ?? "" });
      }
    }
  }

  activePluginWriter(): string | null {
    if (this.settlingMaintainer) return this.host.maintainerId;
    const maintainer = this.host.bots.get(this.host.maintainerId);
    if (maintainer && (maintainer.view().working || maintainer.views.subagentsAtWork)) return this.host.maintainerId;
    const pluginsRoot = join(this.host.options.dataDir, "plugins");
    for (const bot of this.host.bots.values()) {
      if (bot.profile.role === "main") continue;
      const folder = bot.profile.folder;
      if (folder !== pluginsRoot && !pluginsRoot.startsWith(folder + sep) && !folder.startsWith(pluginsRoot + sep)) continue;
      if (bot.view().working || bot.views.subagentsAtWork) return bot.id;
    }
    return null;
  }

  botInfo(bot: Bot): BotInfo {
    return { id: this.host.outId(bot.id), name: bot.profile.name, role: bot.profile.role, awake: bot.awake };
  }

  /** A reply showed: plugins listening hear it; Maintainer's settles the component changes bots asked for. */
  replied(bot: Bot, record: ChatRecord) {
    if (record.text) this.host.plugins.replied(this.botInfo(bot), record.text);
    if (bot.profile.parent) this.host.subBotReplied(bot);
    // A line of its reply that starts with @ and another bot's name calls that bot in (`receiveBotMention`).
    this.host.conversations.receiveBotMention(record, bot);
    // What the main bot wrote into an inbox goes to that bot now (1.x: after every main-bot reply).
    if (bot.profile.role === "main") this.host.deliverInboxes();
    if (bot.id === this.host.maintainerId) {
      this.settlingMaintainer = true;
      try { this.host.maintainer.settle(record); } finally { this.settlingMaintainer = false; }
      this.host.plugins.event("libraryChanged", {});
      // After the reply's own tags are acted on: a change from a spec panel that did not land is said there.
      setImmediate(() => setImmediate(() => { this.host.plugins.event("maintainerReplied", { role: record.role, text: record.text.slice(0, 2_000), running: bot.views.subagentsAtWork }); this.host.componentsTick(); }));
      this.host.componentsTick();
    }
  }

  /**
   * Botling 3's server: `chat.send` whose intent the server already committed, with the ids it recorded (the user's
   * line, the turn, the reply's line). Everything else is 2.x's `chat.send`.
   */
  serverSend(botId: string, text: string, options: { replyTo?: string; to?: "both" | "claude" | "codex" | "agy" }, ids: PresetTurnIds, uploads: Array<{ path: string; name: string }> = []): Promise<ResultOf<"chat.send">> {
    return this.host.send(botId, text, { ...options, ids }, uploads);
  }

  /**
   * Botling 3's server: the user's line of a `chat.send` it is committing (or committed before a crash), in the bot's
   * chat now (`Bot.presetUserLine`); its turn's `serverSend` later finds it by id. `time`: the line's ISO time in the log.
   */
  serverUserLine(botId: string, line: { id: string; text: string; time: string; replyTo?: string; to?: "both" | "claude" | "codex" | "agy" }): boolean {
    const ms = Date.parse(line.time);
    return this.host.bot(botId).group.presetUserLine({
      id: line.id, text: line.text, date: toSwiftDate(Number.isFinite(ms) ? ms : Date.now()),
      ...(line.replyTo ? { replyTo: line.replyTo } : {}), ...(line.to ? { to: line.to } : {}),
    });
  }

  /** Botling 3's server: a turn it recorded before a restart (a routine's run, an answer's message), started now. */
  serverTurn(botId: string, spec: Parameters<Bot["group"]["startPresetTurn"]>[0]): { turnId: string; done: Promise<TurnStatus> } {
    return this.host.bot(botId).group.startPresetTurn(spec);
  }

  /** Botling 3's server: whether `botId` is one of the core's bots. */
  hasBot(botId: string): boolean {
    return this.host.profiles.some((profile) => profile.id === botId);
  }

  /** Botling 3's server: a bot's current view (its summary row in the server's srv: table), or null. */
  botView(bot: Bot): BotView {
    const view = bot.view();
    return bot.id === this.host.maintainerId ? { ...view, maintainer: true } : view;
  }

  serverBotView(botId: string): BotView | null {
    const bot = this.host.bots.get(botId);
    return bot ? this.botView(bot) : null;
  }

  /** Botling 3's server: the bots the core has now. */
  botIds(): string[] {
    return this.host.profiles.map((profile) => profile.id);
  }

  /** Botling 3's server (M6-06): re-opens plugin secrets once a window attaches and syncs the host. */
  reloadPluginSecrets(): Promise<void> {
    return this.host.plugins.reloadSecrets();
  }

  /** Botling 3's server: files waiting in a bot's input box (they go with the next message, even an empty one). */
  pendingFiles(botId: string): number {
    return this.host.pending.list(botId).length;
  }

  /** Botling 3's server: throws what `bots.remove` would refuse with (`removeBot`), before its intent is stored. */
  checkRemoveBot(id: string): void {
    this.host.checkBot(id);
    const profile = this.host.profiles.find((candidate) => candidate.id === id);
    if (!profile) throw new ContractError("not_found", "No such bot.");
    if (profile.role === "main" || id === this.host.mainBotId || id === this.host.maintainerId) throw new ContractError("forbidden", "The main bot and Maintainer cannot be removed.");
  }
}
