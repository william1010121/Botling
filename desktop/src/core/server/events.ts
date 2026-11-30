// M7-S66: `CoreEvents` cut out of `Core` (core/server.ts). The core's event fan-out (`event`), the inbound `receive`, the phone bridge and relay, and
// the machines view. Same convention as `CoreWatch` (core/server/watch.ts, in its header): what it borrows from `Core` is the narrow `EventsHost`
// below, used as `this.host.x`; then the members as they were in `Core`, byte for byte.
import type { Core } from "../server";
import { ContractError, PROTOCOL_VERSION, errorResponse, okResponse, parseInbound, type Event } from "../../contract";
import { isDetached } from "../agent-registry";

/** What `CoreEvents` borrows from `Core`: exactly these members (`Core` passes itself; the type is the narrow interface). */
export type EventsHost = Readonly<Pick<Core,
  | "agentBotName"
  | "agents"
  | "bots"
  | "checkWorkspaceSoon"
  | "closeCopiesOf"
  | "closeRelayedCopies"
  | "copies"
  | "epoch"
  | "handle"
  | "log"
  | "maintainerId"
  | "options"
  | "pluginEvent"
  | "removed"
  | "reportStarts"
  | "reportTurns"
  | "waitingSoon"
>>;

/** One thing `CoreEvents.event` does for an event: `on` says whether it applies, `run` does it. */
export interface EventReaction { readonly name: string; readonly on: (event: Event) => boolean; readonly run: (event: Event) => void }
type EventOf<T extends Event["type"]> = Extract<Event, { type: T }>;
/** A reaction for the given event types (and, when `when` is given, only if it also holds); `run` and `when` see the event narrowed to those types. */
function reaction<T extends Event["type"]>(name: string, types: readonly T[], run: (event: EventOf<T>) => void, when?: (event: EventOf<T>) => boolean): EventReaction {
  const of = (event: Event): event is EventOf<T> => (types as readonly string[]).includes(event.type);
  return { name, on: (event) => of(event) && (when?.(event) ?? true), run: (event) => { if (of(event)) run(event); } };
}

export class CoreEvents {
  constructor(private readonly host: EventsHost) {}

  seq = 0;
  /** The next event number: the one transition that moves `seq` (`event` here, and the other collaborators through `Core.nextSeq`; nobody sets it). */
  nextSeq() { return ++this.seq; }
  inflight = new Map<string, AbortController>();

  /**
   * What `event` does with an event after it is let through, in this order (the order is the contract: the emit takes the next `seq` first, a
   * plugin hears the event before the workspace check, and so on). `event` walks the table; each `on` is asked right before its `run`, so a
   * reaction sees what the ones before it changed. Nothing here catches: a reaction that throws ends the walk and the error reaches the caller
   * (the one exception is a change listener, which never stops the core).
   */
  readonly reactions: ReadonlyArray<EventReaction> = [
    { name: "emit", on: () => true, run: (event) => { this.host.options.emit({ v: PROTOCOL_VERSION, epoch: this.host.epoch, seq: this.nextSeq(), event }); } },
    { name: "plugins", on: () => true, run: (event) => { this.host.pluginEvent(event); } },
    { name: "workspace-check", on: () => true, run: () => { this.host.checkWorkspaceSoon(); } },
    // An agent another bot owns: its owner's view of it follows too.
    reaction("owner-view", ["subagent.updated"], (event) => {
      const record = this.host.agents.byHostBot(event.botId, event.subagent.id);
      if (record && isDetached(record) && !this.host.removed.has(record.owner.botId) && this.host.bots.has(record.owner.botId)) {
        this.event({ ...event, botId: record.owner.botId, subagent: { ...event.subagent, owner: this.host.agentBotName(record.owner.botId).slice(0, 200), host: this.host.agentBotName(record.host.botId).slice(0, 200) } });
      }
    }),
    // A sub bot's row under its project bot follows it (working or not, unread).
    reaction("parent-row", ["bot.updated"], (event) => { this.host.bots.get(event.bot.parent ?? "")?.refresh(); }, (event) => !!event.bot.parent),
    { name: "change-listeners", on: () => this.changeListeners.size > 0, run: (event) => {
      const botId = event.type === "bot.updated" ? event.bot.id : "botId" in event ? event.botId : undefined;
      for (const listener of [...this.changeListeners]) { try { listener(botId === undefined ? {} : { botId }); } catch { /* a listener never stops the core */ } }
    } },
    // An owner's turn with an agent's report began: that report is delivered.
    reaction("report-delivered", ["turn.started"], (event) => {
      this.host.reportStarts?.add(event.turnId);
      const report = this.host.reportTurns.get(event.turnId);
      if (report) { this.host.reportTurns.delete(event.turnId); this.host.agents.reportDelivered(report.agentId, report.run); }
    }),
    // A question copied into the main bot's chat was settled in its own: so is the copy.
    reaction("close-copies", ["message.updated"], (event) => { this.host.closeCopiesOf(event.botId, event.message.id); }, (event) => !!(this.host.copies.size || event.message.ignoredAt)),
    // A called-in bot's question relayed into the chat that called it was answered in its own: so is the copy there.
    reaction("close-relayed-copies", ["message.updated"], (event) => { this.host.closeRelayedCopies(event.botId, event.message.id); }),
    // A question asked or answered, a bot added: what waits on you may have changed.
    reaction("waiting", ["message.added", "message.updated", "message.removed", "bot.updated"], () => { this.host.waitingSoon(); }),
  ];

  event(event: Event) {
    // A removed bot (still stopping) is heard no more.
    if (this.host.removed.size && (("botId" in event && this.host.removed.has(event.botId)) || (event.type === "bot.updated" && this.host.removed.has(event.bot.id)))) return;
    if (event.type === "bot.updated" && event.bot.id === this.host.maintainerId && event.bot.maintainer !== true) {
      event = { ...event, bot: { ...event.bot, maintainer: true } };
    }
    for (const reaction of this.reactions) if (reaction.on(event)) reaction.run(event);
  }

  private changeListeners = new Set<(change: { botId?: string }) => void>();
  /** The phone bridge's event stream: told that something changed (and in which bot), never what. */
  onChange(listener: (change: { botId?: string }) => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  /** Handles one message from main. Exactly one response per request id, cancelled or not. */
  receive(raw: unknown) {
    const parsed = parseInbound(raw);
    if (!parsed.ok) {
      this.host.log(`refused: ${parsed.error.code} ${parsed.error.message}`);
      if (parsed.id) this.host.options.emit(errorResponse(parsed.id, parsed.error));
      return;
    }
    const message = parsed.value;
    if ("cancel" in message) {
      this.inflight.get(message.cancel)?.abort();
      return;
    }
    if (this.inflight.has(message.id)) {
      this.host.options.emit(errorResponse(message.id, { code: "conflict", message: "A request with this id is already running." }));
      return;
    }
    const controller = new AbortController();
    this.inflight.set(message.id, controller);
    const cancelled = new Promise<never>((_, reject) =>
      controller.signal.addEventListener("abort", () => reject(new ContractError("cancelled", "The request was cancelled."))),
    );
    cancelled.catch(() => {});
    Promise.resolve()
      .then(() => Promise.race([this.host.handle(message.cmd, controller.signal), cancelled]))
      .then((result) => this.host.options.emit(okResponse(message.id, result)))
      .catch((error) => {
        const wire = error instanceof ContractError ? error.toWire() : { code: "internal" as const, message: String((error as Error)?.message ?? error) };
        if (wire.code === "internal") this.host.log(`internal error: ${(error as Error)?.stack ?? error}`);
        this.host.options.emit(errorResponse(message.id, wire));
      })
      .finally(() => this.inflight.delete(message.id));
  }
}
