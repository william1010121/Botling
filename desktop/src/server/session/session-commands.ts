// The command half of a local session: `cmd` (one FIFO queue per origin, originEpoch and target, D58), `cancel` (D59),
// `req`, `slot.result`, `content.find/open` and `admin`.
import { ContractError, type Command } from "../../contract";
import { queueKey, type CmdBody, type Message, type MessageOf, type Scope, type SessionKind, Slot } from "../../protocol";
import { routeOf } from "../intents";
import type { PeerGrant } from "../peer/dispatch";
import { cancelAnswer } from "../slots";
import type { SessionHost } from "./session-types";

const NO_PLUGIN_ROWS: ReadonlySet<string> = new Set([
  "plugins.web", "plugins.store", "plugins.storeDismiss", "plugins.file", "plugins.loaded", "plugins.failed", "plugins.notice",
]);

export interface RequestTiming {
  started: number;
  traceId?: string;
}
export interface SessionLink {
  readonly host: SessionHost;
  readonly self: object;
  kind(): SessionKind;
  state(): "hello" | "open" | "closed";
  deviceId(): string | null;
  closedSignal(): Promise<void>;
  /** Resolves when the front end has taken what is queued for it (or the session ended). */
  taken(): Promise<void>;
  send(message: Message, what?: string): boolean;
  sendRes(message: MessageOf<"res">, command: string, timing?: RequestTiming): boolean;
  bye(reason: MessageOf<"bye">["reason"], detail?: string, slot?: Slot): void;
  unsettled(detail: string, slot?: Slot): void;
  cmdScope(body: CmdBody): { scope: Scope } | { reason: MessageOf<"bye">["reason"]; detail: string };
  reqRefusal(cmd: Command): { code: "bad_request" | "forbidden"; message: string } | null;
  cancelRefusal(message: MessageOf<"cancel">): boolean;
  /** A peer session's standing (design P); null on every other session. */
  peerGrant(): PeerGrant | null;
}

export class SessionCommands {
  private get host(): SessionHost { return this.session.host; }
  private get self(): object { return this.session.self; }
  private get kind(): SessionKind { return this.session.kind(); }
  private get state(): "hello" | "open" | "closed" { return this.session.state(); }
  private get deviceId(): string | null { return this.session.deviceId(); }
  private get closedSignal(): Promise<void> { return this.session.closedSignal(); }
  private send(message: Message, what?: string): boolean { return this.session.send(message, what); }
  private sendRes(message: MessageOf<"res">, command: string, timing?: RequestTiming): boolean {
    return this.session.sendRes(message, command, timing);
  }
  private bye(reason: MessageOf<"bye">["reason"], detail?: string, slot?: Slot): void { this.session.bye(reason, detail, slot); }
  private unsettled(detail: string, slot?: Slot): void { this.session.unsettled(detail, slot); }
  private cmdScope(body: CmdBody) { return this.session.cmdScope(body); }
  private reqRefusal(cmd: Command) { return this.session.reqRefusal(cmd); }
  private cancelRefusal(message: MessageOf<"cancel">): boolean { return this.session.cancelRefusal(message); }

  private readonly cmdChains = new Map<string, Promise<void>>();
  /** The `plugins.web` asks of this session, one after another: see `req`. */
  private webTurn: Promise<void> = Promise.resolve();

  constructor(private readonly session: SessionLink) {}

  queueCmd(body: CmdBody): void {
    this.chain(body.slot, () => this.cmd(body), `cmd ${body.cmd.type} (slot ${body.slot.n})`);
  }

  private chain(slot: CmdBody["slot"], work: () => Promise<void>, what: string): void {
    const key = queueKey(slot);
    const run = (this.cmdChains.get(key) ?? Promise.resolve())
      .then(work)
      .catch((error) => {
        this.host.log(`session: ${what} not settled: ${errorText(error)}`);
        this.unsettled(`${what} was not settled: ${errorText(error)}`, slot);
      });
    this.cmdChains.set(key, run);
    void run.then(() => { if (this.cmdChains.get(key) === run) this.cmdChains.delete(key); });
  }

  queueCancel(message: MessageOf<"cancel">): void {
    if (this.cancelRefusal(message)) return;
    void this.cancel(message, true);
  }

  /**
   * A plugin command reads grants from the `plugin:` rows, stale after an update until the first sync: it waits for that
   * sync, and so does the user's `plugin.grant`. What reads neither a grant nor a program part (`NO_PLUGIN_ROWS`: asked
   * by the window while it draws its first view) does not, so it cannot release the held work ahead of that view.
   */
  private pluginRowsFor(type: string): Promise<void> | undefined {
    const needsRows = type === "plugin.grant" || (type.startsWith("plugins.") && !NO_PLUGIN_ROWS.has(type));
    return needsRows ? this.host.pluginRows?.() : undefined;
  }

  async cmd(body: CmdBody): Promise<void> {
    if (this.state === "closed") return;
    // F5 (R01 review): a `peer` command is never a `cmd`; refused by name here, never left to the default branch below
    // (which hands every other route to `legacy.receive`). The codec refuses it first; this holds if that ever changes.
    if (routeOf(body.cmd.type).kind === "peer") { this.bye("role", `"${body.cmd.type}" is asked only as a req on a satellite's peer link`); return; }
    const stated = this.cmdScope(body);
    if (!("scope" in stated)) { this.bye(stated.reason, stated.detail); return; }
    const { scope } = stated;
    const rows = this.pluginRowsFor(body.cmd.type);
    if (rows) await rows;
    const reply = (message: Message) => { this.send(message, body.cmd.type); };
    const route = routeOf(body.cmd.type).kind;
    try {
      const status = route === "intent" || route === "legacy"
        ? await this.host.runtime.receive(body, { scope, reply })
        : await this.host.runtime.legacy.receive(body, { scope, reply });
      if (status.status === "dropped") this.unsettled(`cmd ${body.cmd.type} (slot ${body.slot.n}) came before an earlier slot of its queue (D58)`, body.slot);
    } catch (error) {
      this.host.log(`session: cmd ${body.cmd.type} (slot ${body.slot.n}) not settled: ${errorText(error)}`);
      this.unsettled(`cmd ${body.cmd.type} (slot ${body.slot.n}) was not settled: ${errorText(error)}`, body.slot);
    }
  }

  private async cancel(message: MessageOf<"cancel">, checked = false): Promise<void> {
    if (!checked && this.cancelRefusal(message)) return;
    try {
      const status = await Promise.race([this.host.runtime.slots.cancel(message.slot), this.closedSignal.then(() => null)]);
      if (status && this.state !== "closed") this.send(cancelAnswer(message.slot, status));
    } catch (error) {
      this.host.log(`session: cancel of slot ${message.slot.n} not settled: ${errorText(error)}`);
      this.unsettled(`cancel of slot ${message.slot.n} was not settled: ${errorText(error)}`, message.slot);
    }
  }

  async admin(message: MessageOf<"admin">): Promise<void> {
    const admin = this.host.admin;
    if (!this.kind.local || !admin) {
      this.send({ t: "res", req: message.req, ok: false, error: { code: "forbidden", message: "admin requests are taken only on the local socket" } }, "admin");
      return;
    }
    try {
      const result = await admin.handle(message.op, this.self);
      this.send({ t: "res", req: message.req, ok: true, result: result ?? null }, `admin ${message.op.op}`);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      const text = `${typeof code === "string" ? `${code}: ` : ""}${errorText(error)}`;
      this.send({ t: "res", req: message.req, ok: false, error: { code: "conflict", message: text.slice(0, 2_000) } }, `admin ${message.op.op}`);
    }
  }

  async req(message: MessageOf<"req">): Promise<void> {
    const cmd = message.cmd as Command;
    // Before the refusal check: a `plugins.call` is served as a req only when its plugin's program part may run, which
    // after an update is known once the rows are synced. No await for any other request: it is answered in this turn.
    const rows = this.pluginRowsFor(cmd.type);
    if (rows) await rows;
    const refused = this.reqRefusal(cmd);
    if (refused) {
      this.send({ t: "res", req: message.req, ok: false, error: refused }, cmd.type);
      return;
    }
    if (cmd.type === "slot.result") { await this.slotResult(message.req, cmd.slot); return; }
    if (routeOf(cmd.type).kind === "peer") { await this.peerReq(message.req, cmd); return; }
    if (cmd.type === "chat.search") this.stopSearchesOnClose(cmd.key);
    if (cmd.type !== "plugins.web") return this.run(message.req, cmd);
    // A whole answer is megabytes: the next is not made (so is as new as can be) until the front end has taken this one,
    // never queued behind it on the socket.
    const turn = this.webTurn.then(async () => {
      if (this.state === "closed") return;
      await this.run(message.req, cmd);
      await this.session.taken();
    });
    this.webTurn = turn.catch(() => {});
    return turn;
  }

  /** The code of the `waits.view` failures now running, "" after a success: asked every few seconds, one line each run. */
  private waitsFailed = "";

  private async run(req: string, cmd: Command): Promise<void> {
    const timing = { started: performance.now(), traceId: "switchTrace" in cmd ? cmd.switchTrace : undefined };
    try {
      const result = await this.host.engine.run(cmd);
      if (cmd.type === "waits.view") this.waitsFailed = "";
      this.sendRes({ t: "res", req, ok: true, result: result ?? null }, cmd.type, timing);
    } catch (error) {
      const wire = error instanceof ContractError ? error.toWire() : { code: "internal" as const, message: errorText(error).slice(0, 2_000) };
      // The pane keeps quiet about a failed read, so it is written down here.
      if (cmd.type === "waits.view" && this.waitsFailed !== wire.code) {
        this.waitsFailed = wire.code;
        this.host.log(`waits.view failed (${wire.code}): ${wire.message.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 300)}`);
      }
      this.sendRes({ t: "res", req, ok: false, error: wire }, cmd.type, timing);
    }
  }

  private readonly searchKeys = new Set<string>();

  /** Once this connection closes, a search it asked for reads no further: one of no chats supersedes it. */
  private stopSearchesOnClose(key: string): void {
    if (!this.searchKeys.size) void this.closedSignal.then(() => {
      for (const each of this.searchKeys) void this.host.engine.run({ type: "chat.search", botIds: [], query: "-", limit: 1, key: each }).catch(() => {});
    });
    this.searchKeys.add(key);
  }

  /**
   * A `peer` command (design P): answered by the satellite's dispatcher, only on a peer session of a satellite. Checked
   * again here although the codec and `reqRefusal` refused it elsewhere (CS-12): a primary or a non-peer session never
   * reaches a handler.
   */
  private async peerReq(req: string, cmd: Command): Promise<void> {
    const grant = this.session.peerGrant();
    const satellite = this.host.satellite;
    if (!this.kind.peer || !grant || !satellite) {
      this.send({ t: "res", req, ok: false, error: { code: "forbidden", message: `"${cmd.type}" is answered only by a satellite, on its primary's peer link` } }, cmd.type);
      return;
    }
    const timing = { started: performance.now() };
    const answer = await satellite.dispatcher.dispatch(cmd, grant);
    if (this.state === "closed") return;
    this.sendRes(answer.ok ? { t: "res", req, ok: true, result: answer.result ?? null } : { t: "res", req, ok: false, error: answer.error }, cmd.type, timing);
  }

  private async slotResult(req: string, raw: unknown): Promise<void> {
    const refuse = (code: "bad_request" | "forbidden" | "not_found" | "internal", text: string) =>
      this.send({ t: "res", req, ok: false, error: { code, message: text.slice(0, 2_000) } }, "slot.result");
    const parsed = Slot.safeParse(raw);
    if (!parsed.success) { refuse("bad_request", "slot.result names no valid slot"); return; }
    const slot = parsed.data;
    if (!this.deviceId || slot.origin !== this.deviceId) { refuse("forbidden", "slot.result answers only this session's own slots"); return; }
    try {
      const kept = await this.host.runtime.keptResult(slot);
      if (!kept.found) { refuse("not_found", `the result of slot ${slot.n} is no longer kept (the server keeps only the newest few)`); return; }
      this.sendRes({ t: "res", req, ok: true, result: kept.result ?? null }, "slot.result");
    } catch (error) {
      refuse("internal", `the result of slot ${slot.n} could not be read: ${errorText(error)}`);
    }
  }

  async content(message: MessageOf<"content.find"> | MessageOf<"content.open">): Promise<void> {
    const content = this.host.content;
    let answer: Message;
    try {
      if (!content) throw new Error("no content service");
      answer = await content.handle(message);
    } catch (error) {
      this.host.log(`session: ${message.t}: ${errorText(error)}`);
      answer = message.t === "content.find"
        ? { t: "content.found", req: message.req, ref: null }
        : { t: "content.gone", req: message.req, id: message.id, reason: "offline" };
    }
    this.send({ ...answer, req: message.req } as Message, message.t);
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
