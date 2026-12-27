// One front end's session on botlingd's local socket (M1 step 9, protocol v1 §5, §6.1, §8.3, §9, §11, §13.1): the
// local shell around the session core (session-core.ts, which says what each frame does).
// The SSH-managed remote botlingd design forwards this same Unix socket (docs/remote-server-ssh.md).
//
//   hello (first frame; local token, constant-time compare)  → the core's welcome; the desktop window ("desktop")
//                                                              answers the core's app ops (shell bridge)
//   hello { as: "peer" } (satellite mode only, `peer.token`)  → a peer session (design P, peer/satellite.ts
//                                                              `admitHello`): role `peer`, its own `peer:` stream,
//                                                              `peer` commands as `req` (peer/dispatch.ts); a
//                                                              primary refuses it
//   cmd                                                      → scope `local` (the desktop window on its own server);
//                                                              a satellite takes none
//   req                                                      → reads and selected live local commands (servedAsReq)
//   content.find / content.open / shell.done                 → served here only (local-only rows of the role table)
//
// Frames are length-prefixed on the socket and checked with the protocol's role table (decodeFrame "fe", local): a
// malformed, oversized or out-of-role frame ends the session with its `bye`. A front end that does not read (its socket
// buffer above `maxBuffered`) is dropped rather than let botlingd's memory grow: it re-attaches from its cursors.
//
// This file stays the only place in botlingd that writes frames to a socket (test/unit/server-session-frames.test.ts).
import type { Socket } from "node:net";
import type { Command, PeerWelcome } from "../../contract";
import { decodeFrame, FrameSplitter, packFrame, type CmdBody, type Message, type MessageOf, type Scope, type SessionKind } from "../../protocol";
import { routeOf } from "../intents";
import type { PeerGrant } from "../peer/dispatch";
import { admitHello } from "../peer/satellite";
import type { PeerStreamReader } from "../peer/stream";
import { peerStreamId } from "../../protocol/peer";
import type { ShellWindow } from "../shell-bridge";
import { errorText, LOCAL_REQS, MAX_BUFFERED, servedAsReq, SessionCore, type SessionHost, type SessionOptions, type ShellRefusal } from "./session-core";

export { LOCAL_REQS, REQ_ALSO, servedAsReq, type ContentHandler, type SessionHost, type SessionOptions } from "./session-core";

/** Every session starts local; an admitted peer hello turns it into a peer session (never local). */
const LOCAL_KIND: SessionKind = { local: true };
/**
 * N1 (D67): after a `bye`, how long the socket may take to write what is still queued in front of the `bye` (log
 * frames of a catch-up: up to MAX_BUFFERED) before it is destroyed. The front end counts `bye{unsettled}` endings only
 * when the `bye` arrives; destroying the socket at once threw it away with the queued frames.
 */
const BYE_FLUSH_MS = 5_000;

export class Session extends SessionCore implements ShellWindow {
  protected kind: SessionKind = LOCAL_KIND;
  /** Set with `kind.peer` by an admitted peer hello: the `welcome.peer` and the standing each request is checked by. */
  private peer: { welcome: PeerWelcome; grant: PeerGrant } | null = null;
  private snapshotTimed = false;
  /** A peer session's reader of its `peer:` stream (R11), made at its first `sub`. */
  private peerReader: PeerStreamReader | null = null;
  private readonly splitter = new FrameSplitter();
  /** endTransport began: the socket is writing what is queued, then ends (destroyTransport leaves it alone). */
  private ending = false;

  constructor(private readonly socket: Socket, host: SessionHost, options: SessionOptions = {}) {
    super(host, options);
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", () => this.close());
    socket.on("close", () => this.close());
    this.startTimers();
  }

  protected get writable(): boolean { return !this.socket.destroyed; }

  protected override taken(): Promise<void> {
    const socket = this.socket;
    if (this.state === "closed" || socket.destroyed || !socket.writableNeedDrain) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { socket.off("drain", done); socket.off("close", done); resolve(); };
      socket.once("drain", done);
      socket.once("close", done);
    });
  }

  protected override sendRes(...args: Parameters<SessionCore["sendRes"]>): boolean {
    const sent = super.sendRes(...args);
    const [message, command] = args;
    if (sent && message.ok && command === "chat.snapshot" && this.kind.local) {
      // Told once the answer has left this process: at once when the socket kept up, else when its buffer has drained
      // ("sent" in `perf req.timing` only means queued here; a local socket takes 8 KB at a time).
      const queuedAt = performance.now();
      const drained = () => {
        const ms = Math.round(performance.now() - queuedAt);
        if (!this.snapshotTimed || ms >= 30) this.host.log(`perf snapshot drained ${JSON.stringify({ req: message.req, ms })}`);
        this.snapshotTimed = true;
        this.host.viewSent?.();
      };
      if (this.socket.writableNeedDrain) this.socket.once("drain", drained);
      else drained();
    }
    return sent;
  }

  override send(message: Message, what?: string): boolean {
    if (message.t === "welcome" && !this.kind.peer && !this.host.satellite && this.host.engine.isReadOnlyPluginCall !== undefined) {
      return super.send({ ...message, views: { ...message.views, pluginReadReq: 1 } }, what);
    }
    return super.send(message, what);
  }

  /**
   * Writes encoded frames in order; false when the front end does not read (it is dropped) or the session ended. The
   * only place that writes to the socket: every frame is packed (and its size checked) before any is written, so a set
   * of frames goes whole or not at all, and one over the limit is logged and refused, never attempted.
   */
  protected writeTexts(texts: string[], t: string, what?: string): boolean {
    return this.writeFrames(texts, t, what);
  }


  private writeFrames(frames: Array<string | Uint8Array>, t: string, what?: string): boolean {
    if (this.state === "closed" || this.socket.destroyed) return false;
    if (this.socket.writableLength > (this.options.maxBuffered ?? MAX_BUFFERED)) {
      this.host.log(`session ${this.deviceId ?? "?"}: dropped, it does not read (${this.socket.writableLength} bytes waiting)`);
      this.close();
      return false;
    }
    let packed: Uint8Array[];
    try {
      packed = frames.map((frame) => packFrame(frame));
    } catch (error) {
      this.host.log(`session: cannot send ${t}${what ? ` (${what})` : ""}: ${errorText(error)}`);
      return false;
    }
    for (const frame of packed) this.socket.write(frame);
    this.lastSent = Date.now();
    return true;
  }

  /** Lets the queued frames (the `bye` last) leave, then ends the socket; a front end that does not read is cut off. */
  protected endTransport(): void {
    if (this.ending || this.socket.destroyed) return;
    this.ending = true;
    const socket = this.socket;
    const timer = setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, this.options.byeFlushMs ?? BYE_FLUSH_MS);
    timer.unref?.();
    socket.once("close", () => clearTimeout(timer));
    socket.end();
  }

  protected destroyTransport(): void { if (!this.ending && !this.socket.destroyed) this.socket.destroy(); }

  protected closing(): void {
    this.host.shell.detach(this);
    this.peerReader?.close();
    this.peerReader = null;
  }

  /**
   * A peer session's `sub` / `ack` / `unsub` (R11): only its own `peer:<primary>` stream (the codec refused every
   * other already; checked again here), only while its `peer.token` is still the current one (CS-12), read from the
   * satellite's stream (peer/stream.ts). Without one (no workers) the `sub` ends the session (`bye{closing}`).
   */
  protected peerStreamFrame(message: MessageOf<"sub"> | MessageOf<"ack"> | MessageOf<"unsub">): void {
    const grant = this.peer?.grant;
    const stream = this.host.satellite?.stream ?? null;
    if (!grant || !stream || message.stream !== peerStreamId(grant.primary)) { this.bye("closing", `subscription failed: ${message.stream}`); return; }
    if (!grant.tokenCurrent()) { this.bye("token", "peer.token changed (setup ran again); dial again with the new token"); return; }
    if (message.t === "unsub") { this.peerReader?.unsub(); return; }
    if (message.t === "ack") { void this.peerReader?.ack(message.cursor); return; }
    // Every batch or reset pushed later (new entries, after an await) checks the token again first (CS-02, CS-12): a
    // session whose peer.token was replaced since gets `bye{token}`, never another entry.
    this.peerReader ??= stream.attach(grant.primary, (frame) => {
      if (!grant.tokenCurrent()) { this.bye("token", "peer.token changed (setup ran again); dial again with the new token"); return false; }
      return this.send(frame, message.stream);
    });
    void this.peerReader.subscribe(message.cursor);
  }

  protected checkHello(hello: MessageOf<"hello">): ShellRefusal | null {
    const admitted = admitHello(hello, this.host.token(), this.host.satellite ?? null);
    if (!admitted.ok) return admitted.refusal;
    this.kind = admitted.kind;
    this.peer = admitted.peer ?? null;
    return null;
  }

  protected welcomePeer(): PeerWelcome | undefined { return this.peer?.welcome; }

  protected peerGrant(): PeerGrant | null { return this.kind.peer ? this.peer?.grant ?? null : null; }

  // The desktop window answers the core's app ops (browser, screenshot, install, quit).
  protected opened(hello: MessageOf<"hello">): void { if (hello.deviceId === "desktop") this.host.shell.attach(this); }

  /**
   * Binds `cmd.slot.origin` to the session's `hello.deviceId` before assigning scope `local`.
   * The desktop window identifies itself as `desktop` and the admin CLI as `botlingd-cli`.
   */
  protected cmdScope(body: CmdBody): { scope: Scope } | ShellRefusal {
    // A satellite runs workers for its primary only: no bot, chat, setting or satellite is changed through it (no heads,
    // no chaining). A peer session's `cmd` never gets here (the codec refuses it), checked again all the same.
    if (this.host.satellite || this.kind.peer) return { reason: "role", detail: "this botlingd is a satellite: it takes no commands (it runs workers for its primary)" };
    if (this.deviceId === null || body.slot.origin !== this.deviceId) return { reason: "role", detail: "a local client's commands name its own hello deviceId as their origin" };
    return { scope: "local" };
  }

  protected reqRefusal(cmd: Command): { code: "bad_request" | "forbidden"; message: string } | null {
    const peerCommand = routeOf(cmd.type).kind === "peer";
    if (this.kind.peer) return peerCommand ? null : { code: "forbidden", message: `a peer link may not ask "${cmd.type}"` };
    if (peerCommand) return { code: "forbidden", message: `"${cmd.type}" is asked only on a satellite's peer link` };
    // No chaining: a satellite has no satellites of its own. `satellites.list` is a read (served as a req), so a local
    // session on a satellite would reach the registry without this (the other `satellites.*` are cmds, refused by `cmdScope`).
    if (this.host.satellite && cmd.type.startsWith("satellites.")) return { code: "forbidden", message: "this botlingd is a satellite: it has no satellites of its own" };
    if (LOCAL_REQS.has(cmd.type) && !this.kind.local) return { code: "forbidden", message: `"${cmd.type}" is asked only by this machine's own window` };
    if (cmd.type === "plugins.call" && this.kind.local && !this.host.satellite && this.host.engine.isReadOnlyPluginCall?.(cmd.name, cmd.method)) return null;
    return servedAsReq(cmd.type) ? null : { code: "bad_request", message: `${cmd.type} changes state: send it as a cmd, not a req.` };
  }

  private onData(chunk: Buffer): void {
    if (this.state === "closed") return;
    this.lastHeard = Date.now();
    const split = this.splitter.push(chunk);
    if (!split.ok) { this.bye("too-large", split.detail); return; }
    for (const frame of split.frames) {
      if ((this.state as string) === "closed") return;
      const decoded = decodeFrame(frame, "fe", this.kind);
      if (!decoded.ok) { this.send(decoded.bye); this.endTransport(); this.close(); return; }
      try {
        this.onMessage(decoded.message);
      } catch (error) {
        this.frameFailed(decoded.message, error);
      }
    }
  }
}
