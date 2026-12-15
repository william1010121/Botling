import { z } from "zod";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Command } from "../../contract";
import { ContractError } from "../../contract";
import type { TabRow, TabViewSource } from "../../contract/tabs";
import { workspaceRead } from "../app-tools/read";
import { TabTools } from "../app-tools/tab-tools";
import type { Bot } from "../bot";
import type { Engine } from "../heads";
import { botName } from "../projects";
import type { Core } from "../server";
import type { BotProfile } from "../store/workspace";
import { boundBot, TabStore } from "./tab-store";

export type TabHost = Readonly<Pick<Core, "bots" | "removed" | "maintainerId" | "options" | "plugins" | "makeSubBot" | "writeInstructions" | "log">>;
type Bind = Extract<Command, { type: "tabs.bind" }>;
const InstructionsPage = z.object({ text: z.string(), next_offset: z.null() });

export class CoreTabs {
  readonly store: TabStore;
  readonly tools: TabTools;
  private readonly instructionsLoaded = new Map<string, string>();
  private readonly binding = new Set<string>();
  private readonly requests = new Map<string, { intent: string; row: Promise<TabRow> }>();

  constructor(private readonly host: TabHost) {
    this.store = new TabStore(host.options.dataDir);
    this.tools = new TabTools(host.options.dataDir, {
      offered: botId => this.offered(botId),
      log: line => host.log(line),
      installed: name => host.plugins.shipped(name) || (host.options.pluginCapability
        ? host.options.pluginCapability(name, "installed") === true
        : !!host.plugins.registry.plugin(name)?.installedFrom),
      invoke: (tool, args, ctx) => host.plugins.tabToolCall(tool.plugin, tool.declaration.name, tool.revision, args, ctx),
    });
  }

  private bot(id: string): Bot | undefined {
    return this.host.removed.has(id) ? undefined : this.host.bots.get(id);
  }

  private eligible(owner: Bot): boolean {
    return owner.profile.role !== "main" && owner.id !== this.host.maintainerId && !owner.profile.parent;
  }

  private view(owner: Bot, source: TabViewSource) {
    const plugins = this.host.plugins;
    if (!plugins.registry.webPart(source.plugin)) return undefined;
    return plugins.contributions().find(view => {
      if (view.kind !== "view" || view.where !== "mainTab" || view.plugin !== source.plugin || view.id !== source.view) return false;
      switch (view.forRole) {
        case "marked": return plugins.markedTabs.bots(view.plugin, view.id).includes(owner.id);
        case "project": return owner.profile.role === "manager" || !!owner.profile.parent;
        case "main": return owner.profile.role === "main";
        case "bots": return owner.profile.role !== "main";
        default: return true;
      }
    });
  }

  list(owner: string): TabRow[] {
    if (!this.bot(owner)) throw new ContractError("not_found", "No such tab owner.");
    return this.store.list(owner);
  }

  private target(owner: string, rows: TabRow[], row: TabRow): Bot | undefined {
    const id = boundBot(owner, rows, row);
    if (!id) return;
    const bot = this.bot(id);
    if (id === owner) return bot;
    const tab = bot?.profile.tab;
    if (!tab || tab.owner !== owner || bot?.profile.parent !== owner) return;
    const home = rows.find(candidate => candidate.id === tab.tabId);
    if (home?.bot.mode === "own" && home.bot.botId === id) return bot;
  }

  /** The sidebar link and tab metadata disappear if the authoritative row stops referring to this child. */
  reference(profile: BotProfile) {
    const ref = profile.tab;
    const owner = ref && this.bot(ref.owner);
    const row = owner && ref && this.store.list(owner.id).find(candidate => candidate.id === ref.tabId);
    if (!ref || !owner || !row || row.bot.mode !== "own" || row.bot.botId !== profile.id || row.source.kind !== "view") return;
    const view = this.view(owner, row.source);
    if (view?.kind === "view") return { ...ref, source: row.source, ...(view.icon ? { icon: view.icon.slice(0, 40) } : {}) };
  }

  pluginBot(plugin: string, tabId: string): string | null {
    const match = this.store.findId(tabId);
    const owner = match && this.bot(match.owner);
    if (!match || !owner || match.row.source.kind !== "view" || match.row.source.plugin !== plugin || !this.view(owner, match.row.source)) return null;
    return this.target(owner.id, this.store.list(owner.id), match.row)?.id ?? null;
  }

  private offered(botId: string) {
    const bot = this.bot(botId);
    if (!bot || bot.profile.workflow) return [];
    const owner = this.bot(this.reference(bot.profile)?.owner ?? botId);
    if (!owner) return [];
    const rows = this.store.list(owner.id);
    if (!rows.length) return [];
    const plugins = this.host.plugins;
    return rows.flatMap(row => {
      const { source } = row;
      if (source.kind !== "view" || this.target(owner.id, rows, row)?.id !== botId || !this.view(owner, source)) return [];
      const part = plugins.tabToolPart(source.plugin);
      if (!part) return [];
      return part.tools.filter(tool => tool.views.includes(source.view))
        .map(declaration => ({ owner: owner.id, row, plugin: source.plugin, revision: part.revision, declaration }));
    });
  }

  private instructions(owner: Bot, source: TabViewSource, file: string | undefined): string {
    let text = "";
    if (file) {
      const plugin = this.host.plugins.registry.plugin(source.plugin);
      const page = plugin && workspaceRead(plugin.folder)({ path: file, limit: 4096 });
      const payload = InstructionsPage.safeParse(page?.payload);
      if (!page?.success || !payload.success) {
        throw new ContractError("conflict", "The tab’s instructions file is missing, unsafe, or longer than 4096 characters.");
      }
      text = payload.data.text;
    }
    const memory = join(owner.profile.folder, owner.profile.memoryPath);
    return `The owner’s memory at ${JSON.stringify(memory)} is read-only. Write durable notes to your own memory.\n\n${text}`;
  }

  /** Opening a declared tab initializes its binding once. Legacy tabs have no row until a user binds them. */
  ensure(ownerId: string, source: TabViewSource): TabRow | undefined {
    const owner = this.bot(ownerId);
    const view = owner && this.view(owner, source);
    const existing = this.store.find(ownerId, source);
    if (!owner || view?.kind !== "view") return existing;
    if (existing) {
      if (existing.bot.mode !== "own" || this.target(ownerId, this.store.list(ownerId), existing)) return existing;
      if (!this.eligible(owner)) return existing;
      return this.save(owner, source, "own", undefined, existing, view);
    }
    const tools = this.host.plugins.contributions().some(entry =>
      entry.kind === "tool" && entry.plugin === source.plugin && entry.views.includes(source.view));
    if (!view.bot && !tools) return;
    return this.save(owner, source, view.bot?.default === "own" && this.eligible(owner) ? "own" : "owner", undefined, undefined, view);
  }

  bind(command: Bind): Promise<TabRow> {
    const { owner, source, mode, engine, requestId } = command;
    const intent = JSON.stringify([owner, source, mode, engine ?? null]);
    const prior = this.requests.get(requestId);
    if (prior) {
      if (prior.intent !== intent) throw new ContractError("conflict", "That tab request id was already used.");
      return prior.row;
    }
    const key = JSON.stringify([owner, source.plugin, source.view]);
    if (this.binding.has(key)) throw new ContractError("conflict", "That tab binding is being updated.");
    this.binding.add(key);
    const row = this.bindOnce(command).finally(() => { this.binding.delete(key); });
    this.requests.set(requestId, { intent, row });
    void row.catch(() => { if (this.requests.get(requestId)?.row === row) this.requests.delete(requestId); });
    if (this.requests.size > 500) {
      const oldest = this.requests.keys().next().value;
      if (oldest) this.requests.delete(oldest);
    }
    return row;
  }

  private async bindOnce({ owner: id, source, mode, engine }: Bind): Promise<TabRow> {
    const owner = this.bot(id);
    const view = owner && this.view(owner, source);
    if (!owner || view?.kind !== "view") throw new ContractError("not_found", "That tab is unavailable for this bot.");
    if (mode === "own" && engine) this.checkEngine(engine);
    const previous = this.store.find(id, source);
    const row = this.save(owner, source, mode, engine, previous, view);
    const child = this.target(id, this.store.list(id), row);
    if (mode === "own" && engine && child && child.engine !== engine) await child.setHeads([engine]);
    return row;
  }

  private save(owner: Bot, source: TabViewSource, mode: Bind["mode"], engine: Engine | undefined, previous: TabRow | undefined,
    view: Extract<NonNullable<ReturnType<CoreTabs["view"]>>, { kind: "view" }>): TabRow {
    if (mode === "own" && !this.eligible(owner)) {
      throw new ContractError("forbidden", "Only a project or standalone bot can own a dedicated tab bot.");
    }
    if (mode === "own" && owner.profile.problem) throw new ContractError("conflict", "The tab owner’s folder is unavailable.");
    const previousBot = previous?.bot.mode === "own" ? previous.bot.botId : undefined;
    const row: TabRow = previous ? { ...previous } : { id: `T-${randomUUID()}`, source, bot: { mode: "owner" }, createdAt: Date.now(), hidden: false, pinned: false };
    let reused: Bot | undefined;
    if (mode === "own") {
      const oldChild = row.bot.mode === "own" && this.target(owner.id, this.store.list(owner.id), row);
      if (oldChild) return row;
      const former = row.formerBotId ? this.bot(row.formerBotId) : undefined;
      if (former?.profile.parent === owner.id && former.profile.tab?.owner === owner.id && former.profile.tab.tabId === row.id) reused = former;
      const chosen = engine ?? reused?.engine ?? owner.mainHead;
      this.checkEngine(chosen);
      const instructions = this.instructions(owner, source, view.bot?.instructions);
      const job = `Answer questions about ${JSON.stringify(botName(view.title))}.`;
      const botId = reused?.id ?? this.host.makeSubBot(owner.profile, view.bot?.name ?? view.title, job, undefined, chosen, {
        tab: { owner: owner.id, tabId: row.id }, instructions,
      });
      if (reused) this.host.writeInstructions(owner.profile.folder, botId, true, instructions);
      this.instructionsLoaded.set(botId, instructions);
      row.bot = { mode, botId };
      delete row.formerBotId;
    } else {
      row.bot = { mode: "owner" };
      if (previousBot) row.formerBotId = previousBot;
    }
    this.store.put(owner.id, row);
    reused?.reloadPlugins();
    owner.reloadPlugins();
    const former = previousBot && this.bot(previousBot);
    if (former && row.bot.mode === "owner") {
      this.instructionsLoaded.delete(former.id);
      former.reloadPlugins();
      former.refresh();
    }
    if (row.bot.mode === "own") this.bot(row.bot.botId)?.refresh();
    return row;
  }

  refreshInstructions() {
    for (const bot of this.host.bots.values()) {
      const ref = this.reference(bot.profile);
      const owner = ref && this.bot(ref.owner);
      const view = ref && owner && this.view(owner, ref.source);
      if (!ref || !owner || view?.kind !== "view") continue;
      try {
        const text = this.instructions(owner, ref.source, view.bot?.instructions);
        if (this.instructionsLoaded.get(bot.id) === text) continue;
        this.host.writeInstructions(bot.profile.folder, bot.id, true, text);
        this.instructionsLoaded.set(bot.id, text);
      } catch {
        // Keep the last valid instructions if the replacement is unsafe or incomplete.
        continue;
      }
    }
  }

  private checkEngine(engine: Engine) {
    const { headConfig, codexConfig, agyConfig } = this.host.options;
    if (!({ claude: headConfig, codex: codexConfig, agy: agyConfig })[engine]) {
      throw new ContractError("conflict", "That engine is unavailable here.");
    }
  }
}
