// The session core (single-machine): what one front end's local session does (hello/welcome, streams, live gate,
// commands, cancels, req/res, content.find/open, admin, shell.done, keepalive).
import type { Command, CommandType, PeerWelcome } from "../../contract";
import {
  encodeFrame, encodeResFrames, encodeWireFrame, PROTOCOL_VERSION, Slot, WELCOME_BOTS_ONLY, WELCOME_CHAT_SEARCH,
  WELCOME_CLIPBOARD_FILES, WELCOME_ENGINE_UPDATES, WELCOME_HELD_LINES, WELCOME_MODEL_PICTURES, WELCOME_PLUGIN_WEB_BY_REF, WELCOME_UPLOADS,
  type CmdBody, type Message, type MessageOf, type Scope, type SessionKind, type StreamId, type WelcomeServer, type WireMessage,
} from "../../protocol";
import { routeOf } from "../intents";
import type { LiveSubscription } from "../live";
import { readStream, SnapTooLargeError, type LogReader } from "../log";
import type { PeerGrant } from "../peer/dispatch";
import { LiveGate } from "./live-gate";
import { errorText, SessionCommands, type RequestTiming } from "./session-commands";
import { ownTableFrame, type SessionHost, type SessionOptions } from "./session-types";

export const REQ_ALSO: ReadonlySet<CommandType> = new Set<CommandType>([
  "chat.read", "chat.shown", "link.authorize", "plugins.linkTarget", "plugins.loaded", "plugins.failed", "plugins.notice",
  "plugins.secret",
]);
/**
 * Reqs only this machine's own window may ask, on the local socket (R18: a satellite folder's preview bytes). Every
 * other session is refused them in `reqRefusal`, whatever its scope.
 */
export const LOCAL_REQS: ReadonlySet<CommandType> = new Set<CommandType>(["satellites.content.read", "satellites.content.cancel"]);
export function servedAsReq(type: CommandType): boolean {
  const kind = routeOf(type).kind;
  return kind === "read" || REQ_ALSO.has(type);
}

export type { ContentHandler, AdminHost, SessionHost, SessionTables, SessionOptions } from "./session-types";
export { ownTableFrame } from "./session-types";
export { errorText } from "./session-commands";

/** §5.2: `ping` after 15 s of silence, dead after 45 s heard nothing. */
export const PING_AFTER_MS = 15_000;
export const DEAD_AFTER_MS = 45_000;
export const HELLO_TIMEOUT_MS = 10_000;
export const MAX_BUFFERED = 32 * 1024 * 1024;
/** `welcome.servers` holds at most 64 entries (protocol/messages.ts `Welcome`): this server and up to 63 satellites. */
export const WELCOME_SERVERS_MAX = 64;

/** A refusal the shell gives for a frame: a `bye` reason and its detail. */
export interface ShellRefusal { reason: MessageOf<"bye">["reason"]; detail: string }

export abstract class SessionCore {
  protected readonly lives = new Map<string, LiveSubscription>();
  protected readonly gate: LiveGate;
  protected reader: LogReader | null = null;
  protected state: "hello" | "open" | "closed" = "hello";
  protected deviceId: string | null = null;
  protected lastHeard = Date.now();
  protected lastSent = Date.now();
  private readonly timers: Array<ReturnType<typeof setTimeout>> = [];
  private readonly closedHandlers: Array<() => void> = [];
  /** Serializes `sub`s, so a slow one never lets a later frame on the same stream pass it. */
  private subChain: Promise<void> = Promise.resolve();
  /** The `plugin:` rows of this server's own table, by stream (`srv:<self>`), served beside the log `sub`. */
  private readonly ownFeeds = new Map<string, { close(): void }>();
  private readonly closedSignal: Promise<void>;
  private readonly commands: SessionCommands;

  protected abstract readonly kind: SessionKind;

  protected constructor(protected readonly host: SessionHost, protected readonly options: SessionOptions = {}) {
    this.gate = new LiveGate((frame) => this.send(frame, streamOf(frame)), { intervalMs: options.liveIntervalMs ?? 100, ...(options.liveClock ? { clock: options.liveClock } : {}) });
    this.closedSignal = new Promise<void>((resolve) => this.closedHandlers.push(resolve));
    this.commands = new SessionCommands({
      host, self: this,
      kind: () => this.kind, state: () => this.state, deviceId: () => this.deviceId, closedSignal: () => this.closedSignal, taken: () => this.taken(),
      send: (message, what) => this.send(message, what), sendRes: (message, command, timing) => this.sendRes(message, command, timing),
      bye: (reason, detail, slot) => this.bye(reason, detail, slot), unsettled: (detail, slot) => this.unsettled(detail, slot),
      cmdScope: (body) => this.cmdScope(body), reqRefusal: (cmd) => this.reqRefusal(cmd),
      cancelRefusal: (message) => this.cancelRefusal(message), peerGrant: () => this.peerGrant(),
    });
  }

  get device(): string | null { return this.deviceId; }
  get isOpen(): boolean { return this.state === "open"; }

  onClosed(handler: () => void): void { this.closedHandlers.push(handler); }

  protected abstract get writable(): boolean;
  protected abstract writeTexts(texts: string[], t: string, what?: string): boolean;
  protected abstract endTransport(): void;
  protected abstract destroyTransport(): void;
  protected abstract checkHello(hello: MessageOf<"hello">): ShellRefusal | null;
  protected abstract cmdScope(body: CmdBody): { scope: Scope } | ShellRefusal;
  protected abstract reqRefusal(cmd: Command): { code: "bad_request" | "forbidden"; message: string } | null;
  protected taken(): Promise<void> { return Promise.resolve(); }
  protected frameRefusal(): ShellRefusal | null { return null; }
  protected subRefusal(_stream: StreamId): string | null { return null; }
  protected opened(_hello: MessageOf<"hello">): void {}
  /** A peer session's `welcome.peer` (design P); undefined for every other session. */
  protected welcomePeer(): PeerWelcome | undefined { return undefined; }
  /** A peer session's standing, checked again on every peer request (design P); null for every other session. */
  protected peerGrant(): PeerGrant | null { return null; }
  protected closing(): void {}
  /** A peer session's `sub` / `ack` / `unsub` of its `peer:` stream (design P, R11; session.ts). */
  protected peerStreamFrame(message: MessageOf<"sub"> | MessageOf<"ack"> | MessageOf<"unsub">): void {
    this.bye("closing", `subscription failed: ${message.stream}`);
  }

  protected startTimers(): void {
    const helloTimer = setTimeout(() => { if (this.state === "hello") this.bye("malformed", "hello first, within 10 s"); }, this.options.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
    helloTimer.unref?.();
    this.timers.push(helloTimer);
    const keepalive = setInterval(() => this.keepalive(), Math.min(5_000, Math.max(50, Math.floor((this.options.pingAfterMs ?? PING_AFTER_MS) / 3))));
    keepalive.unref?.();
    this.timers.push(keepalive);
  }

  send(message: Message, what?: string): boolean {
    if (this.state === "closed" || !this.writable) return false;
    const encoded = encodeFrame(message, "server", this.kind);
    if (!encoded.ok) {
      this.host.log(`session: cannot send ${message.t}${what ? ` (${what})` : ""}: ${encoded.detail}`);
      return false;
    }
    return this.writeTexts([encoded.text], message.t, what);
  }

  /** Sends a frame of the wire set (a `rows` batch of the own table); false when it was not sent. */
  protected sendWire(message: WireMessage): boolean {
    if (this.state === "closed" || !this.writable) return false;
    const encoded = encodeWireFrame(message, "server", this.kind);
    if (!encoded.ok) { this.host.log(`session: cannot send ${message.t}: ${encoded.detail}`); return false; }
    return this.writeTexts([encoded.text], message.t);
  }

  protected sendRes(message: MessageOf<"res">, command: string, timing?: RequestTiming): boolean {
    if (this.state === "closed" || !this.writable) return false;
    const encoding = performance.now();
    const encoded = encodeResFrames(message, "server", this.kind);
    const encodedAt = performance.now();
    if (encoded.ok) {
      const sent = this.writeTexts(encoded.texts, encoded.texts.length > 1 ? "res.part" : "res", command);
      if (timing) {
        const ended = performance.now();
        if (ended - timing.started >= 30) {
          const bytes = encoded.texts.reduce((total, text) => total + 4 + Buffer.byteLength(text), 0);
          this.host.log(`perf req.timing ${JSON.stringify({
            command, req: message.req, traceId: timing.traceId, runMs: Math.round(encoding - timing.started),
            encodeMs: Math.round(encodedAt - encoding), writeMs: Math.round(ended - encodedAt),
            bytes, frames: encoded.texts.length, ok: message.ok, sent,
            atMs: performance.timeOrigin + timing.started,
          })}`);
        }
      }
      return sent;
    }
    this.host.log(`session: cannot send res (${command}): ${encoded.detail}`);
    if (!message.ok) return false;
    return this.send({ t: "res", req: message.req, ok: false, error: { code: "internal", message: `The answer to ${command} is too large to send: ${encoded.detail}`.slice(0, 2_000) } }, command);
  }

  bye(reason: MessageOf<"bye">["reason"], detail?: string, slot?: Slot): void {
    if (this.state === "closed") return;
    this.send({ t: "bye", reason, ...(detail ? { detail: detail.slice(0, 500) } : {}), ...(slot ? { slot } : {}) });
    this.endTransport();
    this.close();
  }

  close(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    for (const feed of this.ownFeeds.values()) feed.close();
    this.ownFeeds.clear();
    for (const timer of this.timers) { clearTimeout(timer); clearInterval(timer); }
    for (const sub of this.lives.values()) sub.close();
    this.lives.clear();
    this.gate.close();
    this.reader?.close();
    this.reader = null;
    if (this.kind.local) this.host.admin?.sessionClosed?.(this);
    this.closing();
    this.destroyTransport();
    for (const handler of this.closedHandlers.splice(0)) handler();
  }

  private keepalive(): void {
    if (this.state !== "open") return;
    const now = Date.now();
    if (now - this.lastHeard > (this.options.deadAfterMs ?? DEAD_AFTER_MS)) { this.bye("dead", "nothing heard for 45 s"); return; }
    if (now - this.lastSent >= (this.options.pingAfterMs ?? PING_AFTER_MS)) this.send({ t: "ping", at: now });
  }

  protected onMessage(message: Message): void {
    if (this.state === "hello") {
      if (message.t !== "hello") { this.bye("role", "hello first"); return; }
      this.onHello(message);
      return;
    }
    const refused = this.frameRefusal();
    if (refused) { this.bye(refused.reason, refused.detail); return; }
    if ((message.t === "sub" || message.t === "ack" || message.t === "unsub") && this.kind.peer) { this.peerStreamFrame(message); return; }
    switch (message.t) {
      case "hello": this.bye("role", "one hello per session"); return;
      case "sub": this.queueSub(message.stream, message.cursor); return;
      case "unsub": this.unsub(message.stream); return;
      case "ack": this.reader?.ack(message.stream, message.cursor); return;
      case "history": this.history(message); return;
      case "live.resync": this.gate.resync(message.stream); return;
      case "cmd": { const { t: _t, ...body } = message; this.queueCmd(body as CmdBody); return; }
      case "cancel": this.queueCancel(message); return;
      case "req": void this.req(message); return;
      case "content.find": case "content.open": void this.content(message); return;
      case "admin": void this.admin(message); return;
      case "shell.done": this.host.shell.answer(this.shellWindow(), message); return;
      case "ping": return;
      case "bye": this.close(); return;
      default: this.host.log(`session: ${message.t} is not served here`);
    }
  }

  protected frameFailed(message: Message, error: unknown): void {
    this.host.log(`session: ${message.t} failed: ${errorText(error)}`);
    if (message.t === "cmd" || message.t === "cancel") this.unsettled(`${message.t} for slot ${message.slot.n} failed: ${errorText(error)}`, message.slot);
  }

  private unsettled(detail: string, slot?: Slot): void {
    if (this.state === "open") this.bye("unsettled", detail, slot);
  }

  protected shellWindow(): { send(message: Message): boolean } { return this; }

  private onHello(hello: MessageOf<"hello">): void {
    const refused = this.checkHello(hello);
    if (refused) { this.bye(refused.reason, refused.detail); return; }
    this.state = "open";
    this.deviceId = hello.deviceId;
    this.reader = this.host.hub.attach((message) => {
      if (!this.send(message, streamOf(message))) throw new Error("cannot send log frame");
      this.onLogFrame(message);
    }, (stream, error) => this.subFailed(stream, error));
    // A peer session sends no `cmd`, so it has no slots to continue (and names no stream but its own `peer:`).
    let next: Record<string, number> = {};
    if (!this.kind.peer) {
      try { next = this.host.nextFor(hello.deviceId, hello.originEpoch); } catch (error) { this.host.log(`session: next for ${hello.deviceId}: ${errorText(error)}`); }
    }
    const peer = this.welcomePeer();
    this.send({
      t: "welcome", serverId: this.host.serverId, protocol: { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION }, minFeVersion: this.host.minFeVersion,
      rosterDigest: null, servers: this.welcomeServers(), next, views: this.kind.peer ? {} : { [WELCOME_UPLOADS]: 1, [WELCOME_BOTS_ONLY]: 1, [WELCOME_CHAT_SEARCH]: 1, [WELCOME_HELD_LINES]: 1, [WELCOME_PLUGIN_WEB_BY_REF]: 1, [WELCOME_CLIPBOARD_FILES]: 1, [WELCOME_MODEL_PICTURES]: 1, [WELCOME_ENGINE_UPDATES]: 1 }, ...(peer ? { peer } : {}),
    } as MessageOf<"welcome">);
    this.opened(hello);
    for (const body of hello.outbox) this.queueCmd(body);
  }

  private selfServerEntry(): WelcomeServer {
    return { id: this.host.serverId, name: this.host.serverName, state: "live", since: this.host.startedAt };
  }

  /**
   * `welcome.servers` (R15): this server first, then the primary's satellites (display data, never authority). A peer
   * session gets this server only. At most WELCOME_SERVERS_MAX entries; an entry that repeats this server's id or an
   * earlier one is left out; a failing list is this server alone (logged). Later changes are `server:` rows.
   */
  private welcomeServers(): WelcomeServer[] {
    const servers = [this.selfServerEntry()];
    if (this.kind.peer || !this.host.satelliteServers) return servers;
    let satellites: readonly WelcomeServer[] = [];
    try { satellites = this.host.satelliteServers(); } catch (error) { this.host.log(`session: satellite servers: ${errorText(error)}`); }
    const seen = new Set<string>([this.host.serverId]);
    for (const entry of satellites) {
      if (servers.length >= WELCOME_SERVERS_MAX) break;
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      servers.push(entry);
    }
    return servers;
  }

  private queueSub(stream: StreamId, cursor: MessageOf<"sub">["cursor"]): void {
    this.subChain = this.subChain.then(() => this.sub(stream, cursor)).catch((error) => this.subFailed(stream, error));
  }

  private subFailed(stream: StreamId, error: unknown): void {
    const overLimit = error instanceof SnapTooLargeError;
    this.host.log(`session: sub ${stream}: ${overLimit ? error.message : "could not supply the stream"}`);
    this.refuseSub(stream, overLimit ? "too_large" : "internal");
  }

  private refuseSub(stream: StreamId, code: MessageOf<"sub.error">["code"]): void {
    if (this.state !== "open") return;
    this.unsub(stream);
    if (this.kind.local && stream.startsWith("bot:")) {
      this.send({ t: "sub.error", stream, code }, stream);
    } else {
      this.bye(code === "too_large" ? "too-large" : "closing", `subscription failed: ${stream}`);
    }
  }

  private async sub(stream: StreamId, cursor: MessageOf<"sub">["cursor"]): Promise<void> {
    const reader = this.reader;
    if (!reader || this.state !== "open") return;
    const refused = this.subRefusal(stream);
    if (refused) { this.refuseSub(stream, "forbidden"); return; }
    let result = await reader.sub(stream, cursor);
    if (!result.ok && result.reason === "unknown stream" && stream.startsWith("bot:")) {
      if (await this.host.ensureBotStream(stream.slice(4))) result = await reader.sub(stream, cursor);
    }
    if (!this.isOpen) return;
    if (!result.ok) { this.refuseSub(stream, result.reason === "unknown stream" ? "not_found" : "forbidden"); return; }
    const tables = this.host.tables;
    if (tables?.isOwnTable?.(stream)) {
      this.ownFeeds.get(stream)?.close();
      this.ownFeeds.set(stream, tables.subscribe(stream, null, (frame) => {
        const own = ownTableFrame(frame);
        return own ? this.sendWire(own) : this.state !== "closed";
      }));
    }
    if (stream.startsWith("bot:") && !this.lives.has(stream) && this.state === "open") {
      let subscription: LiveSubscription | null = null;
      const send = this.gate.add(stream, () => subscription?.resync());
      subscription = this.host.live.subscribe(stream, send);
      this.lives.set(stream, subscription);
    }
  }

  private unsub(stream: StreamId): void {
    this.ownFeeds.get(stream)?.close();
    this.ownFeeds.delete(stream);
    this.reader?.unsub(stream);
    this.lives.get(stream)?.close();
    this.lives.delete(stream);
    this.gate.remove(stream);
  }

  private onLogFrame(message: Message): void {
    if (message.t === "reset" && this.lives.has(message.stream)) this.gate.resync(message.stream);
  }

  private history(request: MessageOf<"history">): void {
    if (this.subRefusal(request.stream)) return;
    const page = this.reader?.history(request);
    if (page) {
      const where = `history of ${request.stream}`;
      const encoded = encodeFrame(page, "server", this.kind);
      if (encoded.ok) {
        if (this.writable) this.writeTexts([encoded.text], page.t, where);
      } else if (encoded.reason === "too-large") {
        this.sendRes({ t: "res", req: request.req, ok: true, result: page }, where);
      } else {
        this.sendRes({ t: "res", req: request.req, ok: false, error: { code: "internal", message: "The history page was malformed." } }, where);
      }
      return;
    }
    const row = readStream(this.host.hub.reader(), request.stream);
    if (row) this.send({ t: "history.page", req: request.req, stream: request.stream, logId: row.logId as MessageOf<"history.page">["logId"], messages: [], hasMore: false, older: 0 });
  }

  private queueCmd(body: CmdBody): void { this.commands.queueCmd(body); }
  protected cmd(body: CmdBody): Promise<void> { return this.commands.cmd(body); }
  private queueCancel(message: MessageOf<"cancel">): void { this.commands.queueCancel(message); }
  private admin(message: MessageOf<"admin">): Promise<void> { return this.commands.admin(message); }
  private req(message: MessageOf<"req">): Promise<void> { return this.commands.req(message); }
  private content(message: MessageOf<"content.find"> | MessageOf<"content.open">): Promise<void> { return this.commands.content(message); }

  protected cancelRefusal(_message: MessageOf<"cancel">): boolean { return false; }
}

/** The stream a frame is about, for a log line. */
export function streamOf(message: Message): string | undefined {
  const stream = (message as { stream?: unknown }).stream;
  return typeof stream === "string" ? stream : undefined;
}
