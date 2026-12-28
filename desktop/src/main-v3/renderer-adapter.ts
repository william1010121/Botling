// Botling 3's window main: what the 2.x renderer is fed (protocol v1 §13, M1 brief §7 risk 6). The renderer stays as
// it is: it asks `chat.snapshot` / `chat.history`, sends contract commands, and applies contract events that carry an
// `epoch` and a gapless `seq` (a new epoch or a gap makes it take a fresh snapshot). This adapter sits between it and
// the front-end link (src/fe-link) and turns the server's streams into exactly that:
//
// - Entries of a bot's log stream → the contract events they are (an entry's kind is the event's type). New 3.x kinds
//   map to events the renderer knows: `turn.interrupted` → `turn.finished{stopped}` with the checkpoint text.
// - `live` frames (the running segment, §9.2) → `turn.delta` when the shown text grows by an append, otherwise one
//   `message.updated` with the whole text so far. Earlier segments of the turn are kept here (or, after a reconnect
//   mid-turn, taken from the reply line's committed text).
// - Snapshots: the server's `chat.snapshot` (a read on the session) gives the bots, settings, plugins…; the chat's lines
//   come from the bot stream's `snap` plus the entries after it, so what the renderer gets matches the events that
//   follow. The adapter keeps a mirror of each followed chat by running the renderer's own reducer
//   (contract/workspace-view.ts `apply`) over every event it emits, so a snapshot is exactly what the renderer would hold at that seq.
// - History: `chat.history` → `history` pages of the bot stream (with `until`, pages are read back to that line).
// - Commands: reads go as `req` (no slot, §11.1); every other command is a slot in the durable outbox. `chat.send`
//   answers once the item is durable (the "waiting" state, §11.2) and shows a pending line in the chat at once; the
//   line is swapped for the real one when the entry carrying its slot arrives (§13.4: no duplicate, no flicker). Other
//   commands answer with their outcome. A pending line shows the "queued" badge only after ~150 ms without an outcome.
// - Connection states (§13.3): shown as one notice line at the end of the shown chat (the renderer has no other place
//   that can say "connecting…" without a renderer change). "connecting", "offline", "catching up" show after a short
//   delay (so a normal attach never flashes); "history restored" and "update required" show at once; "live" removes it.
// - A new epoch (then one harmless `core.swap{phase: null}` event, so the renderer notices it) whenever its view may be
//   wrong: a followed chat was replaced by a new `snap` (reset, hash mismatch, or a fallback on an older server), or the link
//   re-attached after a loss (bots, settings and plugins may have changed meanwhile, as when the 2.x core restarted).
//
// - Two servers and more (M3 step 11, v1 §10.1, §11.6, §13.1, §13.3): the bots of the other servers come from the
//   link's copies of their `srv:` tables (summary rows → `BotView`s in the list, `bot.updated` / `bot.removed` as rows
//   change); a chat of a peer's bot is a bot stream like any other (the attached server passes it through). The notice
//   line then also says "<machine> offline · as of <time>" over a peer's bot while that machine is stale (its chat is
//   the attached server's cache), with how many messages are held at the attached server, "waiting for <machine>".
//   A message whose outcome a restore of its owner took away shows "delivered, then lost when <machine> was restored".
//
// Pure TypeScript over two ports (the link, and the renderer's event sink): no Electron, no Node built-ins.
import {
  ChatMeta, type Command, type Event, type MessageView, type ResultOf, type WireError,
} from "../contract";
import { z } from "zod";
import {
  PluginName, slotKey, WELCOME_PLUGIN_WEB_BY_REF,
  type Entry, type MessageOf, type StreamId, type Target, type Via,
} from "../protocol";
import { PluginRow } from "../protocol/table-rows";
import type { ConnModel, FeLinkEvent, OutboxItem } from "../fe-link";
import type { RequestVia } from "../contract/request-via";
import {
  botIdOf, botOfStream, CARD_COMMANDS, emptyChat, pendingLineId, READ_COMMANDS, streamOf,
  type AdapterAnswer, type BotModel, type ChatSnapshot, type RendererAdapterOptions, type Snapshot, oldServerRefusal,
} from "./adapter-types";
import { AdapterEntries } from "./adapter-entries";
import { BundleRefusedError } from "../contract/bundle-ref";
import { fillSources, panelByRef, rowWeb, specsByRef } from "./web-by-ref";

// The names that used to be defined here, still exported from this path.
export { NOTICE_ID, noticeText, pendingLine, pendingLineId, READ_COMMANDS } from "./adapter-types";
export type { AdapterAnswer, LinkPort, RendererAdapterOptions } from "./adapter-types";

export const RequestViaSchema = z.strictObject({ plugin: PluginName });

const WINDOW_CLOSING = "The window is closing.";
/** How long a refused `req` keeps a plugin method on `cmd` before the `req` is tried again. */
const PLUGIN_CMD_MODE_MS = 10_000;
const closingAnswer = (): AdapterAnswer => ({ ok: false, error: { code: "core_unavailable", message: WINDOW_CLOSING } });
/** `plugins.*` commands that can change `plugins.web`; runtime plugin calls (`plugins.call`, etc.) do not. */
const PLUGINS_WEB_MUTATING: ReadonlySet<Command["type"]> = new Set([
  "plugins.enable", "plugins.storeInstall", "plugins.revert", "plugins.remove", "plugins.setting",
]);
const PluginsWebUnchanged = z.object({ unchanged: z.literal(true), stamp: z.string().min(1).max(100).optional() }).passthrough();
const PluginsWebStamped = z.object({ specs: z.array(z.unknown()), stamp: z.string().min(1).max(100) }).passthrough();

export class RendererAdapter {
  private readonly entries: AdapterEntries;
  private readonly models = new Map<string, BotModel>();
  /** The server's last chat part per bot (decorations, plugin data, heads… that the log does not carry in M1). */
  private readonly chatBase = new Map<string, ChatSnapshot>();
  private shown: string | null = null;
  private snapshotGeneration = 0;
  /** A reconnect/restore must establish a new workspace before reusing its mirror. */
  private baseEpoch: string | null = null;
  private wasAttached = false;
  private everAttached = false;
  /** A snapshot was answered, so the renderer holds an epoch to keep in step with. */
  private served = false;
  /** A snapshot read from disk is on screen and the server has not been attached yet: nothing can be sent. */
  private offlineShown = false;
  /** The chat that snapshot showed: the first live one asks for the same. */
  private offlineBot: string | null = null;
  private readonly attachWaiters = new Set<(attached: boolean) => void>();
  private stopped = false;
  private unsubscribe: (() => void) | null = null;
  /**
   * The `plugins.web` answer as of the last change (every web part's source, ~8.6 MB with the built-in plugins). The 2.x
   * window asks for it again each time its chat frame re-binds (at every app render, every 30 s at least), and the specs only
   * change with the library: kept until a `plugins.updated` event, a plugins command, or a new epoch (M1 demo bug 1).
   */
  private pluginsWeb: Promise<unknown> | null = null;
  /** The one ask under way, and the one that follows it (not sent yet, so it sees every change until it is). */
  private pluginsWebFlight: Promise<unknown> | null = null;
  private pluginsWebNext: Promise<unknown> | null = null;
  /** Last stamped whole server `plugins.web` answer (before `specsByRef`), reused on `unchanged: true`. */
  private pluginsWebBase: { server: string | null; stamp: string; raw: unknown } | null = null;
  /** The web parts of that answer by content key: only a key not in here is read from disk or asked for. */
  private readonly bundleTexts = new Map<string, string>();
  /** M7-09b: the row key (code hash and bundle reference) each plugin's web part was last answered from, to tell a row that moved. */
  private readonly webKeys = new Map<string, string>();
  /** `plugins.call` methods whose `req` the server refused lately: sent as `cmd` until this time (clock ms). */
  private readonly pluginCmdUntil = new Map<string, number>();

  constructor(private readonly options: RendererAdapterOptions) {
    this.entries = new AdapterEntries(options, {
      models: this.models, chatBase: this.chatBase, shown: () => this.shown,
      clearPluginsWeb: () => { this.invalidatePluginsWeb(); },
      forgetBot: (botId) => {
        this.chatBase.delete(botId);
        const model = this.models.get(botId);
        if (model) {
          this.models.delete(botId);
          this.options.link.unsubscribe(model.stream);
        }
        if (this.shown === botId) this.shown = null;
      },
    });
  }

  // The state the entries half owns, read here.
  private get epoch() { return this.entries.epoch; }
  private get seq() { return this.entries.seq; }
  private get base() { return this.entries.base; }
  private set base(value: AdapterEntries["base"]) { this.entries.base = value; }
  /** The component list version `base` holds, and how many library events changed it (see AdapterEntries). */
  private get componentsStamp() { return this.entries.componentsStamp; }
  private set componentsStamp(value: string | null) { this.entries.componentsStamp = value; }
  private get componentEvents() { return this.entries.componentEvents; }
  private get waiting() { return this.entries.waiting; }
  private get early() { return this.entries.early; }
  private get notice() { return this.entries.notice; }
  private get noticeTimer() { return this.entries.noticeTimer; }

  /** Starts listening to the link (call before the link dials). */
  start(): void {
    if (this.unsubscribe) return;
    this.stopped = false;
    this.unsubscribe = this.options.link.on((event) => this.onLink(event));
    this.onState(this.options.link.status);
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.noticeTimer !== undefined) this.options.clock.clearTimeout(this.noticeTimer);
    for (const done of this.attachWaiters) done(false);
    for (const resolve of this.waiting.values()) resolve(closingAnswer());
    this.waiting.clear();
  }

  /** For tests and diagnostics. */
  get currentEpoch(): string { return this.epoch; }
  get currentSeq(): number { return this.seq; }
  get shownBot(): string | null { return this.shown; }
  followed(): string[] { return [...this.models.keys()]; }

  // -------------------------------------------------------------------------------------------
  // Renderer requests

  async request(cmd: Command, via?: RequestVia): Promise<AdapterAnswer> {
    if (this.stopped) return closingAnswer();
    try {
      let validVia: RequestVia | undefined;
      if (via !== undefined) {
        const parsed = RequestViaSchema.safeParse(via);
        if (!parsed.success) return { ok: false, error: { code: "bad_request", message: "Malformed request attribution (via)." } };
        validVia = parsed.data;
        if (cmd.type === "chat.snapshot" || cmd.type === "chat.history" || READ_COMMANDS.has(cmd.type)) {
          return { ok: false, error: { code: "forbidden", message: "not sent: this command cannot carry plugin attribution" } };
        }
        if (cmd.type === "plugins.call" && validVia.plugin === cmd.name && this.canUsePluginReadReq() && this.resolveVia(validVia) !== null) {
          return await this.pluginCall(cmd, validVia);
        }
        return await this.command(cmd, validVia);
      }
      // Cached lines are only for reading: nothing is queued from them, and the page keeps what was typed.
      if (this.offlineShown && cmd.type !== "chat.snapshot" && !READ_COMMANDS.has(cmd.type)) {
        return { ok: false, error: { code: "core_unavailable", message: "Not sent: not connected to the Botling server yet." } };
      }
      if (cmd.type === "chat.snapshot") return { ok: true, result: await this.snapshot(cmd.botId, cmd.haveComponents, cmd.switchTrace) };
      if (cmd.type === "chat.history") return { ok: true, result: await this.history(cmd) };
      if (cmd.type === "chat.shown" && cmd.botId) this.show(cmd.botId);
      // F1 (M6-06): plugin secrets never enter the durable outbox (fe-link.sqlite); send as a non-persisted req.
      if (cmd.type === "plugins.secret") return await this.read(cmd);
      if (cmd.type === "plugins.call" && this.canUsePluginReadReq()) return await this.pluginCall(cmd);
      if (READ_COMMANDS.has(cmd.type)) return await this.read(cmd);
      return await this.command(cmd);
    } catch (error) {
      const wire = (error as { wire?: WireError }).wire;
      if (wire) return { ok: false, error: wire };
      return { ok: false, error: { code: "core_unavailable", message: String((error as Error)?.message ?? error).slice(0, 2_000) } };
    }
  }

  private attached(): boolean { return this.options.link.status.attached; }

  /** Resolves once attached (at once when attached); with `ms`, false when that passes first. */
  private whenAttached(ms?: number): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    if (this.attached()) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer: unknown;
      const done = (value: boolean) => { this.attachWaiters.delete(done); if (timer !== undefined) this.options.clock.clearTimeout(timer); resolve(value); };
      this.attachWaiters.add(done);
      if (ms !== undefined) timer = this.options.clock.setTimeout(() => done(false), ms);
    });
  }

  private async read(cmd: Command): Promise<AdapterAnswer> {
    if (!this.attached()) {
      const wait = this.everAttached ? 0 : (this.options.firstAttachWaitMs ?? 15_000);
      if (!wait || !(await this.whenAttached(wait))) return { ok: false, error: { code: "core_unavailable", message: "The Botling server is not connected." } };
    }
    if (this.stopped) return closingAnswer();
    const refused = this.refusal(cmd);
    if (refused) return { ok: false, error: { code: "conflict", message: refused } };
    if (cmd.type === "plugins.web") return { ok: true, result: await this.pluginsWebAnswer() };
    const result = await this.options.link.request(cmd);
    if (cmd.type === "plugins.panel") {
      try {
        return { ok: true, result: await panelByRef(result, this.bySource(), cmd.name, this.webKeys) };
      } catch (error) {
        // Bytes that are not the row's web part: refused, never the server's source in their place (M7-09b-F).
        if (error instanceof BundleRefusedError) return { ok: false, error: { code: "forbidden", message: "not served: the web part of this plugin is not the one its row names" } };
        throw error;
      }
    }
    return { ok: true, result };
  }

  private refusal(cmd: Command): string | null {
    return (this.options.refusal ?? oldServerRefusal)(cmd, this.options.link.views);
  }

  private canUsePluginReadReq(): boolean {
    return this.options.link.views?.pluginReadReq === 1;
  }

  /** Remembers that a `req` for `key` was refused, for PLUGIN_CMD_MODE_MS only: a host still loading refuses every method. */
  private rememberPluginCmd(key: string): void {
    if (this.pluginCmdUntil.size >= 500 && !this.pluginCmdUntil.has(key)) {
      const oldest = this.pluginCmdUntil.keys().next().value;
      if (oldest !== undefined) this.pluginCmdUntil.delete(oldest);
    }
    this.pluginCmdUntil.set(key, this.options.clock.now() + PLUGIN_CMD_MODE_MS);
  }

  /** Sends declared read-only `plugins.call` methods as non-persisted `req`s, falling back to a slot `cmd` for writes. */
  private async pluginCall(cmd: Extract<Command, { type: "plugins.call" }>, via?: RequestVia): Promise<AdapterAnswer> {
    const key = `${cmd.name}\u0000${cmd.method}`;
    if (!this.attached() || (this.pluginCmdUntil.get(key) ?? 0) > this.options.clock.now()) return await this.command(cmd, via);
    try {
      return await this.read(cmd);
    } catch (error) {
      const wire = (error as { wire?: WireError }).wire;
      if (wire?.code === "bad_request" && wire.message.includes("send it as a cmd")) {
        this.rememberPluginCmd(key);
        return await this.command(cmd, via);
      }
      throw error;
    }
  }

  private invalidatePluginsWeb(): void {
    this.pluginsWeb = null;
    this.pluginCmdUntil.clear();
  }

  /** One ask at a time: a change while one is under way (however many) is answered by one more ask after it. */
  private pluginsWebAnswer(): Promise<unknown> {
    if (this.pluginsWebNext) return this.pluginsWebNext;
    if (this.pluginsWeb) return this.pluginsWeb;
    const flight = this.pluginsWebFlight;
    if (!flight) return this.startPluginsWeb();
    const start = () => this.startPluginsWeb();
    this.pluginsWebNext = flight.then(start, start);
    return this.pluginsWebNext;
  }

  private startPluginsWeb(): Promise<unknown> {
    this.pluginsWebNext = null;
    const asked = this.fetchPluginsWeb();
    this.pluginsWeb = asked;
    this.pluginsWebFlight = asked;
    const settled = () => { if (this.pluginsWebFlight === asked) this.pluginsWebFlight = null; };
    // A failed answer is not kept: the next ask goes to the server again.
    asked.then(settled, () => { settled(); if (this.pluginsWeb === asked) this.pluginsWeb = null; });
    return asked;
  }

  private async fetchPluginsWeb(): Promise<unknown> {
    const server = this.options.link.server;
    const held = this.pluginsWebBase && this.pluginsWebBase.server === server ? this.pluginsWebBase : null;
    // With a bundle reader, sources come by content key: the server sends none that this machine already has.
    const byRef = this.options.bundles && this.options.link.views?.[WELCOME_PLUGIN_WEB_BY_REF] === 1 ? { byRef: true as const } : {};
    const first = { ...(held ? { have: held.stamp } : {}), ...byRef };
    let answer: unknown;
    try {
      answer = await this.options.link.request({ type: "plugins.web", ...first });
    } catch (error) {
      // A server that rejects `have` with bad_request (CS-25): drop them and ask whole once.
      if (!Object.keys(first).length || (error as { wire?: WireError } | null)?.wire?.code !== "bad_request") throw error;
      this.pluginsWebBase = null;
      answer = await this.options.link.request({ type: "plugins.web" });
    }
    const unchanged = PluginsWebUnchanged.safeParse(answer);
    if (unchanged.success) {
      if (held && unchanged.data.stamp === held.stamp) return specsByRef(held.raw, this.bySource(), this.webKeys);
      // Mismatched or unexpected `unchanged` (CS-19 / CS-12): never return empty specs; ask whole once.
      this.pluginsWebBase = null;
      answer = await this.options.link.request({ type: "plugins.web" });
      if (PluginsWebUnchanged.safeParse(answer).success) throw new Error("The server returned an unchanged plugins.web answer without a held copy.");
    }
    const raw = await this.wholePluginsWeb(answer);
    this.rememberPluginsWebBase(raw, server);
    return specsByRef(raw, this.bySource(), this.webKeys);
  }

  /** Fills a `byRef` answer: from the held texts, the bundle files, then the server for the rest, then the server whole. */
  private async wholePluginsWeb(answer: unknown): Promise<unknown> {
    const filled = await fillSources(answer, this.options.bundles, this.bundleTexts);
    if (!filled.missing.length) return filled.answer;
    // The files were read since that check: the session attached now may be a server that drops it for `need` (CS-02).
    if (this.options.link.views?.[WELCOME_PLUGIN_WEB_BY_REF] !== 1) return this.options.link.request({ type: "plugins.web" });
    const rest = await this.options.link.request({ type: "plugins.web", byRef: true, need: filled.missing.slice(0, 100) });
    // What the first answer did give is held too, so it is not read twice.
    const second = await fillSources(rest, this.options.bundles, this.bundleTexts);
    if (!second.missing.length) return second.answer;
    // The web parts moved between the two asks: whole, once.
    return this.options.link.request({ type: "plugins.web" });
  }

  /** A stamp and the answer it came with stay true together: kept even if a change landed meanwhile (the server compares). */
  private rememberPluginsWebBase(answer: unknown, server: string | null): void {
    if (this.stopped || this.options.link.server !== server) return;
    const stamped = PluginsWebStamped.safeParse(answer);
    this.pluginsWebBase = stamped.success ? { server, stamp: stamped.data.stamp, raw: answer } : null;
  }

  /** M7-09b: where a plugin's web part is read from by its row (the attached server's own rows, the adapter's bundle fetcher). */
  private bySource() {
    const server = this.options.link.server;
    const rows = () => (server && this.options.link.server === server ? this.options.link.table?.(server)?.rows : undefined);
    return { fetch: this.options.bundles, rows, log: (line: string) => this.audit(line) };
  }

  /**
   * M7-09b: the attached server's own `plugin:` rows changed. The kept `plugins.web` answer is dropped, and when a plugin whose web part
   * the window was given from its row now has another bundle (or none), the window is told with a `plugins.updated` so its frames ask again.
   */
  private onOwnPlugins(table: { changed: string[]; removed: string[] }): void {
    const keys = [...table.changed, ...table.removed].filter((key) => key.startsWith("plugin:"));
    // M7-09c (Q-M7-C1): the first rows of a newly attached server replace the copy without naming what the OLD server had and this one
    // lacks (`removed` is empty then), so every plugin the window was given from a row is compared with the rows as they are now.
    if (!keys.length && !this.webKeys.size) return;
    const server = this.options.link.server;
    const rows = server ? this.options.link.table?.(server)?.rows : undefined;
    const names = new Set([...keys.map((key) => key.slice("plugin:".length)), ...this.webKeys.keys()]);
    if (keys.length) this.invalidatePluginsWeb();
    let moved = false;
    for (const name of names) {
      const served = this.webKeys.get(name);
      if (served === undefined) continue;
      const now = rowWeb(rows, name)?.key ?? null;
      if (now === served) continue;
      moved = true;
      if (now === null) this.webKeys.delete(name); else this.webKeys.set(name, now);
    }
    if (moved) this.invalidatePluginsWeb();
    const full = this.base?.plugins;
    if (moved && this.served && full) this.emitEvent({ type: "plugins.updated", plugins: full });
  }

  /** Stamps `via` with the plugin's current code hash from this server's `plugin:` row. */
  private resolveVia(via: RequestVia): Via | null {
    const serverId = this.options.link.server;
    const table = serverId ? this.options.link.table?.(serverId) ?? null : null;
    const rawRow = table?.rows.get(`plugin:${via.plugin}`);
    const parsedRow = rawRow ? PluginRow.safeParse(rawRow) : null;
    if (!parsedRow?.success) return null;
    return { plugin: via.plugin, codeHash: parsedRow.data.codeHash };
  }

  /**
   * `viaServer`: whose `plugin:` row stamps `via`. The attached server's by default: a frame runs that machine's code, so its
   * hash goes even to a peer's bot, whose owner refuses another version (C7). Only `linkCommand` passes a peer (M5-09).
   */
  private async command(cmd: Command, via?: RequestVia): Promise<AdapterAnswer> {
    const botId = botIdOf(cmd);
    const missing = (): AdapterAnswer => ({ ok: false, error: { code: "forbidden", message: "not sent: the plugin is not installed on this machine" } });
    if (via && !this.resolveVia(via)) return missing();
    if (PLUGINS_WEB_MUTATING.has(cmd.type)) this.invalidatePluginsWeb();
    let target: Target;
    if (botId) target = streamOf(botId);
    else {
      if (!this.options.link.server && !(await this.whenAttached())) return closingAnswer();
      target = `srv:${this.options.link.server}` as Target;
    }
    const link = this.options.link;
    if (cmd.type === "chat.send" && botId) {
      // The user moved on: a "history restored" notice and the "not sent" lines of this chat have been seen.
      if (link.status.state === "history restored") link.dismissRestored();
      for (const item of link.pending(target)) {
        if (this.stopped) return closingAnswer();
        if (item.state === "not sent" || item.lost) await link.dismiss(item.slot);
      }
    }
    // Whether the server takes a staged file is known only from its welcome.
    if (cmd.type === "files.add" && cmd.clipboard) await this.whenAttached();
    if (this.stopped) return closingAnswer();
    // Authority at use (L-008): re-read the plugin row after any await so hot swaps or uninstalls never stamp a stale hash.
    let resolvedVia: Via | undefined;
    if (via) {
      const fresh = this.resolveVia(via);
      if (!fresh) return missing();
      resolvedVia = fresh;
    }
    const basis = botId && CARD_COMMANDS.has(cmd.type) ? link.cursor(target) : null;
    const basisArg = basis ? { logId: basis.logId, seq: basis.seq } : undefined;
    // Refused before the outbox keeps it: an older server would be sent it again after every reconnect.
    const refused = this.refusal(cmd);
    if (refused) return { ok: false, error: { code: "conflict", message: refused } };
    const item = resolvedVia
      ? await link.submit(target, cmd, basisArg, resolvedVia)
      : await link.submit(target, cmd, basisArg);
    if (cmd.type === "chat.send" && botId) {
      if (!this.stopped) this.reconcile();
      return { ok: true, result: { messageId: pendingLineId(item.slot), turnId: null } };
    }
    if (this.stopped) return closingAnswer();
    const key = slotKey(item.slot);
    return new Promise((resolve) => {
      this.waiting.set(key, resolve);
      // The outcome may already be in (a fast server answered before the submit's promise did).
      const early = this.early.get(key);
      if (early) { this.early.delete(key); this.onOutcome(early); }
    });
  }

  // -------------------------------------------------------------------------------------------
  // Snapshots and history

  /**
   * `haveComponents`: the component list version the renderer holds. The server is asked with the version this adapter
   * holds, and the renderer's copy is left out of the answer when both are the same version (the list is 750 KB of templates).
   */
  async snapshot(botId?: string, haveComponents?: string, traceId?: string): Promise<Snapshot> {
    if (!this.everAttached && !this.base && this.options.offline) {
      const cached = this.options.offline.snapshot(botId);
      if (cached) {
        this.offlineShown = true;
        this.offlineBot = cached.chat?.botId ?? null;
        this.options.milestone?.("snapshot.offline");
        return cached;
      }
    }
    // The first live answer keeps the chat the cached one showed.
    const fromOffline = !botId && !this.base && !!this.offlineBot;
    if (fromOffline) botId = this.offlineBot!;
    const started = performance.now();
    const generation = ++this.snapshotGeneration;
    const epoch = this.epoch;
    const model = botId ? this.models.get(botId) : undefined;
    const warm = !!(traceId && model?.ready && this.base?.chatReads && this.canSwitch(model.botId));
    let narrow = false;
    let fresh = false;
    let linkReqMs = 0;
    if (!warm && traceId && botId && this.canSwitch(botId) && this.attached() && this.base?.chatReads) {
      const sent = performance.now();
      try {
        const chat = await this.options.link.request({ type: "chat.open", botId, switchTrace: traceId }) as ChatSnapshot;
        if (generation !== this.snapshotGeneration) return this.snapshotAnswer(null, haveComponents);
        if (epoch === this.epoch && this.canSwitch(botId)) {
          if (chat?.botId !== botId) throw new Error("The server returned a different chat.");
          this.chatBase.set(botId, chat);
          narrow = fresh = true;
        }
      } catch (error) {
        this.auditReadFailure("chat.open", error);
        if (generation !== this.snapshotGeneration) return this.snapshotAnswer(null, haveComponents);
      } finally {
        linkReqMs = performance.now() - sent;
      }
    }
    if (!warm && !narrow && (this.attached() || !this.base)) {
      if (!this.attached() && !(await this.whenAttached())) throw new Error(WINDOW_CLOSING);
      if (this.stopped) throw new Error(WINDOW_CLOSING);
      try {
        const held = this.base && this.componentsStamp ? this.componentsStamp : null;
        const eventsBefore = this.componentEvents;
        const sent = performance.now();
        this.options.milestone?.("snapshot.sent");
        const answer = await this.options.link.request({ type: "chat.snapshot", ...(botId ? { botId } : {}), ...(held ? { haveComponents: held } : {}) }) as Snapshot;
        this.options.milestone?.("snapshot.received");
        linkReqMs += performance.now() - sent;
        const { epoch: _epoch, seq: _seq, chat, componentsStamp, componentsUnchanged, ...rest } = answer;
        // Left out because this adapter holds that version: the list it holds stays (it is what the events kept up to date).
        const components = componentsUnchanged && this.base ? this.base.components : rest.components;
        // The renderer drops obsolete replies. Keep their chat selection and workspace out of the adapter too.
        if (generation !== this.snapshotGeneration) return { ...rest, components, epoch: this.epoch, seq: this.seq, chat };
        this.base = { ...rest, components };
        this.baseEpoch = epoch === this.epoch && eventsBefore === this.componentEvents ? epoch : null;
        if (eventsBefore === this.componentEvents) this.entries.componentsPartial = false;
        this.componentsStamp = componentsStamp && this.componentEvents === eventsBefore ? componentsStamp : null;
        if (chat && epoch === this.epoch) {
          this.chatBase.set(chat.botId, chat);
          botId = chat.botId;
          fresh = true;
        }
      } catch (error) {
        // The cached chat's bot is gone: the server picks.
        if (fromOffline && (error as { wire?: WireError })?.wire?.code === "not_found") {
          this.offlineBot = null;
          return await this.snapshot(undefined, haveComponents, traceId);
        }
        if (botId && generation === this.snapshotGeneration && (error as { wire?: WireError })?.wire?.code === "not_found") {
          this.emitEvent({ type: "bot.removed", botId });
          throw error;
        }
        if (!this.base || (traceId && botId && !this.base.bots.some(bot => bot.id === botId))) throw error;
      }
    }
    const chatId = botId ?? this.shown ?? this.chatBase.keys().next().value ?? null;
    const current = generation === this.snapshotGeneration;
    if (chatId && current) {
      this.show(chatId);
      const selected = this.models.get(chatId)!;
      const server = this.chatBase.get(chatId);
      if (fresh && server) {
        const { botId: _id, messages: _lines, history: _page, ...meta } = server;
        selected.chat = { ...selected.chat, ...meta };
        selected.turns = new Map(server.runs.map(run => [run.turnId, run.messageId]));
      }
      selected.switchTrace = traceId;
      if (warm) this.requestChatMeta(selected);
    }
    const chat = chatId ? (current ? this.chatOf(chatId) : this.chatBase.get(chatId) ?? null) : null;
    if (traceId) this.audit(`perf adapter.snap ${JSON.stringify({
      traceId, botId: chatId ?? "", atMs: performance.timeOrigin + started, followed: !!model, ready: !!model?.ready, fallback: !!chat && !this.models.get(chat.botId)?.ready,
      mode: warm ? "mirror" : narrow ? "chat.open" : fresh ? "chat.snapshot" : "cached",
      linkReqMs: Math.round(linkReqMs), totalMs: Math.round(performance.now() - started),
    })}`);
    this.served = true;
    if (fresh) this.options.milestone?.("snapshot.live");
    this.rememberShown();
    return this.snapshotAnswer(chat, haveComponents);
  }

  /** For the next launch's cached view: ids only. */
  private rememberShown(): void {
    if (!this.options.offline || !this.shown || !this.base) return;
    const mainId = this.base.bots.find((bot) => bot.role === "main")?.id;
    const maintainerId = this.base.bots.find((bot) => bot.maintainer)?.id;
    this.options.offline.remember({ botId: this.shown, ...(mainId ? { mainId } : {}), ...(maintainerId ? { maintainerId } : {}) });
  }

  private canSwitch(botId: string): boolean {
    return this.baseEpoch === this.epoch && !this.entries.componentsPartial && !this.models.get(botId)?.resetting
      && !!this.base?.bots.some(bot => bot.id === botId);
  }

  private snapshotAnswer(chat: ChatSnapshot | null, haveComponents?: string): Snapshot {
    const answer: Snapshot = { ...this.base!, epoch: this.epoch, seq: this.seq, chat };
    if (this.componentsStamp) {
      answer.componentsStamp = this.componentsStamp;
      if (haveComponents === this.componentsStamp) { answer.components = {}; answer.componentsUnchanged = true; }
    }
    return answer;
  }

  private requestChatMeta(model: BotModel): void {
    if (this.attached() && this.base?.chatReads) void this.refreshChatMeta(model, this.epoch);
  }

  private async refreshChatMeta(model: BotModel, epoch: string): Promise<void> {
    const before = model.chat;
    try {
      const raw = await this.options.link.request({ type: "chat.meta", botId: model.botId, switchTrace: model.switchTrace });
      if (epoch !== this.epoch || this.models.get(model.botId) !== model || !model.ready || model.resetting) return;
      const parsed = ChatMeta.safeParse(raw);
      if (!parsed.success) {
        this.audit("chat.meta: server returned malformed metadata");
        return;
      }
      const current = model.chat;
      const next = parsed.data;
      // The request can race stream events. Keep fields touched since it was sent, including the running turn as a unit.
      const runtime = current.runs !== before.runs || current.live !== before.live || current.running !== before.running;
      const meta: ChatMeta = {
        running: runtime ? current.running : next.running, live: runtime ? current.live : next.live,
        runs: runtime ? current.runs ?? [] : next.runs,
        heads: current.heads !== before.heads ? current.heads ?? null : next.heads,
        routines: current.routines !== before.routines ? current.routines ?? [] : next.routines ?? [],
        pendingFiles: current.pendingFiles !== before.pendingFiles ? current.pendingFiles ?? [] : next.pendingFiles ?? [],
        decorations: current.decorations !== before.decorations ? current.decorations ?? [] : next.decorations ?? [],
        pluginData: current.pluginData !== before.pluginData ? current.pluginData ?? {} : next.pluginData ?? {},
      };
      const held: ChatMeta = { running: current.running, live: current.live, runs: current.runs ?? [], heads: current.heads ?? null,
        routines: current.routines ?? [], pendingFiles: current.pendingFiles ?? [], decorations: current.decorations ?? [], pluginData: current.pluginData ?? {} };
      if (JSON.stringify(meta) === JSON.stringify(held)) return;
      model.turns = new Map(meta.runs.map(run => [run.turnId, run.messageId]));
      this.emitEvent({ type: "chat.meta", botId: model.botId, meta }, model);
    } catch (error) {
      this.auditReadFailure("chat.meta", error);
    }
  }

  private auditReadFailure(command: "chat.open" | "chat.meta", error: unknown): void {
    const code = (error as { wire?: WireError } | null)?.wire?.code;
    const kind = code ?? (error instanceof Error ? error.name : "unknown");
    this.audit(`${command}: read failed (${kind.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64)})`);
  }

  /** The chat part of a snapshot: use the stream's mirror after the first stream page. */
  private chatOf(botId: string): ChatSnapshot | null {
    const model = this.models.get(botId);
    const server = this.chatBase.get(botId) ?? null;
    if (!model?.ready || model.resetting) {
      if (!server || !model) return server;
      model.servedFallback = true;
      this.reconcile();
      this.entries.refreshConfirmed();
      return { ...server, messages: this.entries.fallbackMessages(model, server) };
    }
    const mirror = model.chat;
    return { ...mirror, runs: mirror.runs ?? [], heads: mirror.heads ?? null };
  }

  private async history(cmd: Extract<Command, { type: "chat.history" }>): Promise<ResultOf<"chat.history">> {
    if (!this.attached()) throw Object.assign(new Error("not attached"), { wire: { code: "core_unavailable", message: "The Botling server is not connected." } satisfies WireError });
    const tracked = this.models.get(cmd.botId);
    if (!tracked?.ready || tracked.resetting) {
      return await this.options.link.request(cmd) as ResultOf<"chat.history">;
    }
    const stream = streamOf(cmd.botId);
    let before = cmd.before;
    let messages: MessageView[] = [];
    let hasMore = false;
    let older = 0;
    let found = false;
    for (let pages = 0; pages < 100; pages += 1) {
      const page = await this.options.link.history(stream, before, cmd.bytes);
      messages = [...page.messages, ...messages];
      hasMore = page.hasMore;
      older = page.older;
      if (cmd.until && page.messages.some((message) => message.id === cmd.until)) found = true;
      if (!cmd.until || found || !page.hasMore || !page.messages.length) break;
      before = page.messages[0].id;
    }
    const model = this.models.get(cmd.botId);
    if (model) for (const message of messages) { model.known.add(message.id); model.committed.set(message.id, message.text); }
    return { messages, hasMore, older, found };
  }

  // -------------------------------------------------------------------------------------------
  // Following bot streams

  /** The chat the renderer shows: followed, and the notice line moves there. */
  private show(botId: string): void {
    if (this.shown !== botId && this.notice) this.removeNotice();
    this.shown = botId;
    this.follow(botId);
    this.renderNotice();
  }

  private follow(botId: string): BotModel {
    let model = this.models.get(botId);
    if (model) {
      model.shownAt = this.options.clock.now();
      if (model.followFailed) this.subscribe(model);
      return model;
    }
    model = {
      botId, stream: streamOf(botId), ready: false, chat: emptyChat(botId), known: new Set(), committed: new Map(), turns: new Map(),
      live: null, liveWaiting: null, servedFallback: false, followFailed: false, shownAt: this.options.clock.now(),
    };
    this.models.set(botId, model);
    this.subscribe(model);
    this.evict();
    return model;
  }

  private subscribe(model: BotModel): void {
    model.followFailed = false;
    // This adapter needs a full view; the stored cursor alone cannot seed the mirror.
    void this.options.link.dropCache(model.stream).then(() => {
      if (this.models.get(model.botId) === model) this.options.link.subscribe(model.stream);
    }, () => {
      model.followFailed = true;
      this.audit(`follow ${model.stream}: could not clear the stored cursor`);
    });
  }

  private evict(): void {
    const limit = this.options.followLimit ?? 8;
    if (this.models.size <= limit) return;
    const busy = new Set(this.options.link.pending().map((p) => botOfStream(p.slot.target)));
    const candidates = [...this.models.values()].filter((m) => m.botId !== this.shown && !busy.has(m.botId)).sort((a, b) => a.shownAt - b.shownAt);
    for (const model of candidates) {
      if (this.models.size <= limit) break;
      this.models.delete(model.botId);
      this.options.link.unsubscribe(model.stream);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Link events

  private onLink(event: FeLinkEvent): void {
    switch (event.type) {
      case "state": this.onState(event.status); return;
      case "snap": this.onSnap(event.snap); return;
      case "message": {
        if (event.message.t !== "sub.error") return;
        const { stream, code } = event.message;
        this.entries.onSubError(stream);
        this.audit(`follow ${stream}: ${code}`);
        return;
      }
      case "entries": this.onEntries(event.stream, event.entries); return;
      case "live": if (!event.stale) this.onLive(event.stream, event.view); return;
      case "pending": this.reconcile(); this.entries.refreshConfirmed(); this.renderNotice(); return;
      case "outcome": this.onOutcome(event.item); return;
      case "reset": case "dropped": {
        // A snap follows. Keep the old page as a fallback, and require a full workspace read after server stream reset.
        const stream = event.type === "reset" ? event.reset.stream : event.stream;
        if (stream.startsWith("srv:")) this.baseEpoch = null;
        const model = this.models.get(botOfStream(stream) ?? "");
        if (model) {
          model.live = null;
          model.resetting = model.ready || model.servedFallback;
        }
        return;
      }
      case "error": this.audit(`link: ${String((event.error as Error)?.message ?? event.error)}`); return;
      case "servers": this.onServers(event.table); return;
      default: return;
    }
  }

  private onState(status: ConnModel): void {
    const attached = status.attached;
    if (attached) {
      for (const done of this.attachWaiters) done(true);
      // The renderer's view may be behind on what changed while detached: a new epoch makes it take a fresh snapshot.
      // The first attach after a cached snapshot does the same, and lets commands through.
      const cached = this.offlineShown;
      this.offlineShown = false;
      if (cached || (!this.wasAttached && this.everAttached && this.served)) this.bumpEpoch();
      this.everAttached = true;
    } else this.invalidatePluginsWeb();
    this.wasAttached = attached;
    if (attached) this.entries.refreshConfirmed();
    this.renderNotice();
  }

  /** Own table plugin rows updated. */
  private onServers(table?: { stream: string; changed: string[]; removed: string[] }): void {
    const server = this.options.link.server;
    if (table && server && table.stream === `srv:${server}`) this.onOwnPlugins(table);
    this.renderNotice();
  }

  // -------------------------------------------------------------------------------------------
  // The entries half (M7-S95): one-line delegates to AdapterEntries

  private onSnap(snap: MessageOf<"snap">): void {
    const hydrated = this.entries.onSnap(snap);
    if (hydrated) this.requestChatMeta(hydrated);
  }
  private onEntries(stream: StreamId, entries: Entry[]): void { this.entries.onEntries(stream, entries); }
  private onLive(stream: StreamId, view: { turnId: string; seg: number; text: string } | null): void { this.entries.onLive(stream, view); }
  private reconcile(): void { this.entries.reconcile(); }
  private onOutcome(item: OutboxItem): void { this.entries.onOutcome(item); }
  private renderNotice(): void { this.entries.renderNotice(); }
  private removeNotice(): void { this.entries.removeNotice(); }
  private bumpEpoch(): void { this.entries.bumpEpoch(); }
  private emitEvent(event: Event, model?: BotModel): void { this.entries.emitEvent(event, model); }
  private audit(text: string): void { this.entries.audit(text); }
}
