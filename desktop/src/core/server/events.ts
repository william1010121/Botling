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

export class CoreEvents {
  constructor(private readonly host: EventsHost) {}

  seq = 0;
  /** The next event number: the one transition that moves `seq` (`event` here, and the other collaborators through `Core.nextSeq`; nobody sets it). */
  nextSeq() { return ++this.seq; }
  inflight = new Map<string, AbortController>();

  event(event: Event) {
    // A removed bot (still stopping) is heard no more.
    if (this.host.removed.size && (("botId" in event && this.host.removed.has(event.botId)) || (event.type === "bot.updated" && this.host.removed.has(event.bot.id)))) return;
    if (event.type === "bot.updated" && event.bot.id === this.host.maintainerId && event.bot.maintainer !== true) {
      event = { ...event, bot: { ...event.bot, maintainer: true } };
    }
    this.host.options.emit({ v: PROTOCOL_VERSION, epoch: this.host.epoch, seq: this.nextSeq(), event });
    this.host.pluginEvent(event);
    this.host.checkWorkspaceSoon();
    // An agent another bot owns: its owner's view of it follows too.
    if (event.type === "subagent.updated") {
      const record = this.host.agents.byHostBot(event.botId, event.subagent.id);
      if (record && isDetached(record) && !this.host.removed.has(record.owner.botId) && this.host.bots.has(record.owner.botId)) {
        this.event({ ...event, botId: record.owner.botId, subagent: { ...event.subagent, owner: this.host.agentBotName(record.owner.botId).slice(0, 200), host: this.host.agentBotName(record.host.botId).slice(0, 200) } });
      }
    }
    // A sub bot's row under its project bot follows it (working or not, unread).
    if (event.type === "bot.updated" && event.bot.parent) this.host.bots.get(event.bot.parent)?.refresh();
    if (this.changeListeners.size) {
      const botId = event.type === "bot.updated" ? event.bot.id : "botId" in event ? event.botId : undefined;
      for (const listener of [...this.changeListeners]) { try { listener(botId === undefined ? {} : { botId }); } catch { /* a listener never stops the core */ } }
    }
    // An owner's turn with an agent's report began: that report is delivered.
    if (event.type === "turn.started") {
      this.host.reportStarts?.add(event.turnId);
      const report = this.host.reportTurns.get(event.turnId);
      if (report) { this.host.reportTurns.delete(event.turnId); this.host.agents.reportDelivered(report.agentId, report.run); }
    }
    // A question copied into the main bot's chat was settled in its own: so is the copy.
    if (event.type === "message.updated" && (this.host.copies.size || event.message.ignoredAt)) this.host.closeCopiesOf(event.botId, event.message.id);
    // A called-in bot's question relayed into the chat that called it was answered in its own: so is the copy there.
    if (event.type === "message.updated") this.host.closeRelayedCopies(event.botId, event.message.id);
    // A question asked or answered, a bot added: what waits on you may have changed.
    if (event.type === "message.added" || event.type === "message.updated" || event.type === "message.removed" || event.type === "bot.updated") this.host.waitingSoon();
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
