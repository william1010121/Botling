// Remote v1 (docs/remote-v1.md): the host agent's one outbound connection, to the user's own relay (no port is opened
// on this machine). It opens the host's room, keeps the relay's allow list equal to the device store (sent again after
// every `ready`, and whenever devices.json changes), pairs devices with a one-time offer, and passes each paired device's
// calls to the gateway. Revocation: the device is taken off the allow list (the relay closes it), told `revoked`, and
// kicked; the gateway also refuses it on every call, so a relay that ignored the list could not help it.
//
// Outbound frames go out in order through a pacer (15/s, burst 40) under the relay's per-connection limit (20/s, burst
// 60), leaving room for control frames; each `d` is checked against MAX_D_BYTES before it is sent. Bounds: a device has
// at most MAX_CALLS_PER_PEER calls at the gateway (more are answered `busy`, never queued) and at most PEER_QUEUE_BYTES
// waiting to go out (more: its queued frames are dropped and it is kicked); devices' frames together are bounded too
// (over it, the device with the most waiting is kicked). Room frames (allow list, kicks, pings) are never charged to a
// device and have their own bound (past it the agent reconnects), so they never get other devices closed. A revocation
// jumps the queue: the device's waiting frames are dropped and `revoked` and its kick go first.
//
// Liveness: a `ping` every PING_MS; a relay silent for IDLE_MS (or no `ready` within IDLE_MS of connecting) is taken as
// gone (a half-open socket) and the link reconnects with a jittered backoff. Closed with 4401 (another agent with this
// room key took the room) it stops instead of taking it back, so two agents never take turns throwing each other out.
import { randomBytes } from "node:crypto";
import type { DeviceStore, HostConfig } from "./devices";
import type { RemoteGateway } from "./gateway";
import { PushFeed, type PushTimings } from "./push";
import { DeviceMessage, MAX_D_BYTES, MAX_LINE_CHARS, type HostMessage } from "./wire";

const PAIR_ACK_MS = 15_000;
const CHECK_MS = 2_000;
const PACE_PER_SECOND = 15;
const PACE_BURST = 40;
export const MAX_CALLS_PER_PEER = 4;
const PEER_QUEUE_BYTES = 1024 * 1024;
const QUEUE_BYTES = 8 * 1024 * 1024;
const QUEUE_FRAMES = 4_000;
// Room frames (allow list, kicks, revocation notices, pings) are bounded on their own: they are never charged to a
// device, so they never make the agent close devices. A kick or ping already waiting is not queued twice, and a newer
// allow list replaces one still waiting, so they stay few; past this bound the relay is not taking frames and the
// agent reconnects (every device joins again) instead of closing devices one by one.
const CONTROL_BYTES = 2 * 1024 * 1024;
const CONTROL_FRAMES = 1_000;
const REPLACED = 4401;
/** Least time between two `live` frames to one device; more watching devices share the pace (`LIVE_SHARE_MS` each). */
const LIVE_MS = 150;
const LIVE_SHARE_MS = 150;

/** A frame waiting to go out: to one device (`peer`), or for the room (`kind`: allow list, kick, revocation notice, ping). */
interface Queued { text: string; peer: string | null; bytes: number; urgent: boolean; kind: Control | null; about: string | null }
type Control = "allow" | "kick" | "revoked" | "ping";

type Peer =
  | { kind: "device"; deviceId: string; watch?: Watch }
  | { kind: "pairing"; offerHash: string; pending: { name: string; token: string; timer: ReturnType<typeof setTimeout> } | null };

/** The chat one connection shows, and how far its running reply has been sent. */
interface Watch {
  botId: string;
  sent: { messageId: string; text: string } | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** A frame is being made. */
  busy: boolean;
  again: boolean;
  at: number;
}

export interface HostLinkOptions {
  config: HostConfig;
  devices: DeviceStore;
  gateway: RemoteGateway;
  log?: (text: string) => void;
  /** A paired device's connection opened (`devices` counts them). */
  onDevice?: () => void;
  /** Reconnect backoff bounds (ms). */
  backoffMinMs?: number;
  backoffMaxMs?: number;
  /** Liveness (ms): a ping this often; the relay is gone after this long without a frame; checks this often. */
  pingMs?: number;
  idleMs?: number;
  checkMs?: number;
  /** Queue bounds and pacing (tests use small ones). */
  limits?: Partial<LinkLimits>;
  /** How pushed changes are timed (tests use short ones). */
  push?: Partial<PushTimings>;
}

/** Device frames are bounded per device (`peerQueueBytes`) and together (`queueBytes`, `queueFrames`); room frames by `control*`. */
export interface LinkLimits {
  pacePerSecond: number; paceBurst: number; peerQueueBytes: number; queueBytes: number; queueFrames: number;
  controlBytes: number; controlFrames: number;
}
const LIMITS: LinkLimits = {
  pacePerSecond: PACE_PER_SECOND, paceBurst: PACE_BURST, peerQueueBytes: PEER_QUEUE_BYTES, queueBytes: QUEUE_BYTES, queueFrames: QUEUE_FRAMES,
  controlBytes: CONTROL_BYTES, controlFrames: CONTROL_FRAMES,
};

/** What waits in the agent's queue (tests and diagnostics). */
export interface QueueStats { frames: number; bytes: number; controlFrames: number; controlBytes: number; peers: Record<string, number> }

export class HostLink {
  private socket: WebSocket | null = null;
  private readonly peers = new Map<string, Peer>();
  private ready = false;
  private stopped = false;
  private backoff: number;
  private allowSent = "";
  private queue: Queued[] = [];
  private queuedBytes = 0;
  private controlBytes = 0;
  private controlFrames = 0;
  private readonly peerBytes = new Map<string, number>();
  /** Room frames waiting that are not queued twice: `kick:<peer>`, `ping`, `allow`. */
  private readonly waitingControl = new Set<string>();
  private trimming = false;
  private readonly calls = new Map<string, number>();
  private heardAt = 0;
  private pingedAt = 0;
  private replaced = false;
  /** What `ready` adds when linked files can be read. */
  private files(): { files?: true } { return this.options.gateway.readsFiles() ? { files: true } : {}; }
  /** What `ready` adds when chats can be searched. */
  private search(): { search?: true } { this.searchTold = this.options.gateway.offersSearch(); return this.searchTold ? { search: true } : {}; }
  private searchTold = false;
  /** What `ready` adds when a bot's settings can be read and changed. */
  private prefs(): { prefs?: true; graphic?: true; answerWith?: true } { return this.options.gateway.offersPrefs() ? { prefs: true, graphic: true, answerWith: true } : {}; }
  /** The `features` the devices were last told. */
  private features = 0;
  private readonly limits: LinkLimits;
  private tokens: number;
  private refilledAt = Date.now();
  private paceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly checkTimer: ReturnType<typeof setInterval>;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly stopChanges: () => void;
  private readonly stopLive: () => void;
  private readonly stopDirty: () => void;
  private readonly feed: PushFeed;
  private readyWaiters: Array<() => void> = [];

  constructor(private readonly options: HostLinkOptions) {
    this.limits = { ...LIMITS, ...options.limits };
    this.tokens = this.limits.paceBurst;
    this.backoff = options.backoffMinMs ?? 1_000;
    this.checkTimer = setInterval(() => this.check(), options.checkMs ?? CHECK_MS);
    this.checkTimer.unref?.();
    this.stopChanges = options.gateway.onChange((rev, bots, liveOnly) => {
      // A device whose visibility check fails (botlingd away) is told `changed` with no bots; the link attaching again
      // sends that too, so each reads again what it missed (daemon-port.ts).
      this.notify(rev, bots, liveOnly).catch((error) => this.options.log?.(`remote: change notice failed: ${error instanceof Error ? error.message : String(error)}`));
    });
    this.stopLive = options.gateway.onLive((botId) => {
      for (const [peer, known] of this.peers) if (known.kind === "device" && known.watch?.botId === botId) this.scheduleLive(peer, known.watch);
    });
    this.feed = new PushFeed(options.gateway, {
      device: (peer) => {
        const known = this.peers.get(peer);
        if (known?.kind !== "device") return null;
        if (!this.options.devices.current(known.deviceId)) { this.revoke(peer); return null; }
        return known.deviceId;
      },
      send: (peer, message) => this.toPeer(peer, message),
      waiting: (peer) => this.peerBytes.has(peer),
      log: options.log,
    }, options.push);
    this.stopDirty = options.gateway.onDirty((bots) => this.feed.dirty(bots));
  }

  start(): void { if (!this.socket && !this.stopped) { this.replaced = false; this.connect(); } }

  /** Resolves once the relay said `ready` for the room (tests). */
  whenReady(): Promise<void> {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  get connected(): boolean { return this.ready; }

  /** Paired devices connected now (a connection that is only pairing is not one). */
  get devices(): number {
    let count = 0;
    for (const peer of this.peers.values()) if (peer.kind === "device") count++;
    return count;
  }

  /** What waits to go out now; `peers` is the bytes waiting per device (none listed: nothing waits for it). */
  queueStats(): QueueStats {
    return {
      frames: this.queue.length, bytes: this.queuedBytes, controlFrames: this.controlFrames, controlBytes: this.controlBytes,
      peers: Object.fromEntries(this.peerBytes),
    };
  }

  /** Another agent with this room key took the room (4401): this one stopped serving until it is started again. */
  get displaced(): boolean { return this.replaced; }

  /** Sends the allow list now if it changed (the 2 s check does this too; tests and a local `pair` call it at once). */
  syncAllow(): void { this.options.devices.reload(); this.sendAllow(false); }

  stop(): void {
    this.stopped = true;
    clearInterval(this.checkTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.paceTimer) clearTimeout(this.paceTimer);
    this.stopChanges();
    this.stopLive();
    this.stopDirty();
    this.feed.stop();
    for (const peer of this.peers.values()) this.clearTimers(peer);
    this.peers.clear();
    this.socket?.close(1000, "host stopping");
    this.socket = null;
  }

  private connect(): void {
    const socket = new WebSocket(this.options.config.relay);
    this.socket = socket;
    this.heardAt = this.pingedAt = Date.now();
    socket.addEventListener("open", () => socket.send(JSON.stringify({ t: "desk", v: 1, key: this.options.config.roomKey })));
    socket.addEventListener("message", (event) => { if (this.socket === socket) this.heardAt = Date.now(); this.onRelay(String(event.data)); });
    socket.addEventListener("close", (event) => this.onClose(socket, event.code, event.reason));
    socket.addEventListener("error", () => undefined);
  }

  private onClose(socket: WebSocket, code: number, reason: string): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.ready = false;
    this.allowSent = "";
    this.clearQueue();
    this.feed.stop();
    for (const peer of this.peers.values()) this.clearTimers(peer);
    this.peers.clear();
    if (this.stopped) return;
    if (code === REPLACED) {
      this.replaced = true;
      this.options.log?.("remote: another host agent with this room key took the relay room; this one stops serving remote devices until it is started again");
      return;
    }
    // Jittered (half to all of the step) so many agents and pages do not come back in step after a relay restart.
    const delay = Math.round(this.backoff * (0.5 + Math.random() * 0.5));
    this.options.log?.(`remote: relay connection closed (${code}${reason ? ` ${reason}` : ""}); retrying in ${Math.max(1, Math.round(delay / 1000))} s`);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delay);
    this.reconnectTimer.unref?.();
    this.backoff = Math.min(this.backoff * 2, this.options.backoffMaxMs ?? 30_000);
  }

  /** The relay went silent (a half-open socket, or no `ready`): give up on this socket now and reconnect. */
  private lost(reason: string): void {
    const socket = this.socket;
    if (!socket) return;
    this.onClose(socket, 1006, reason);
    try { socket.close(); } catch { /* already closing */ }
  }

  /** Ping when quiet; a relay silent for too long (or a room never ready) is gone. */
  private liveness(): void {
    if (!this.socket) return;
    const now = Date.now();
    if (now - this.heardAt >= (this.options.idleMs ?? 60_000)) { this.lost(this.ready ? "relay silent" : "no ready from the relay"); return; }
    if (this.ready && now - this.pingedAt >= (this.options.pingMs ?? 20_000)) {
      this.pingedAt = now;
      this.control("ping", null, JSON.stringify({ t: "ping" }), true);
    }
  }

  private onRelay(text: string): void {
    let msg: { t?: string; peer?: string; h?: string; d?: string; code?: string };
    try { msg = JSON.parse(text) as typeof msg; } catch { return; }
    switch (msg.t) {
      case "ready":
        this.ready = true;
        this.backoff = this.options.backoffMinMs ?? 1_000;
        this.sendAllow(true);
        for (const done of this.readyWaiters.splice(0)) done();
        return;
      case "error": this.options.log?.(`remote: relay refused the room (${String(msg.code).slice(0, 40)})`); return;
      case "open": if (msg.peer && msg.h) this.onOpen(msg.peer, msg.h); return;
      case "from": if (msg.peer && typeof msg.d === "string") void this.onFrom(msg.peer, msg.d); return;
      case "close": if (msg.peer) this.forget(msg.peer); return;
      case "pong": return;
    }
  }

  private onOpen(peer: string, h: string): void {
    const device = this.options.devices.deviceByHash(h);
    if (device) {
      this.peers.set(peer, { kind: "device", deviceId: device.id });
      this.options.onDevice?.();
      this.toPeer(peer, {
        t: "ready", hostId: this.options.config.hostId, hostName: this.options.config.hostName,
        deviceId: device.id, expiresAt: device.expiresAt, features: (this.features = this.options.gateway.features()), reads: true, history: true, work: true,
        widgets: true, allow: true, push: true, longSend: true, ...this.search(), ...this.files(), ...this.prefs(),
      });
      return;
    }
    if (this.options.devices.offer(h)) { this.peers.set(peer, { kind: "pairing", offerHash: h, pending: null }); return; }
    this.kick(peer);
  }

  /** The device is gone (or being kicked): its state and every frame still waiting for it go. */
  private forget(peer: string): void {
    this.feed.drop(peer);
    const known = this.peers.get(peer);
    if (known) this.clearTimers(known);
    this.peers.delete(peer);
    this.calls.delete(peer);
    this.purge(peer);
  }

  private clearTimers(peer: Peer): void {
    if (peer.kind === "pairing") { if (peer.pending) clearTimeout(peer.pending.timer); return; }
    if (peer.watch?.timer) clearTimeout(peer.watch.timer);
    delete peer.watch;
  }

  /** A revoked device: nothing more goes to it but `revoked` and its kick, ahead of everything else. */
  private revoke(peer: string): void {
    this.forget(peer);
    const d = JSON.stringify({ t: "revoked" } satisfies HostMessage);
    this.control("revoked", peer, JSON.stringify({ t: "to", peer, d }), true);
    this.control("kick", peer, JSON.stringify({ t: "kick", peer }), true);
  }

  private async onFrom(peer: string, d: string): Promise<void> {
    const known = this.peers.get(peer);
    if (!known) return this.kick(peer);
    let parsed: DeviceMessage;
    try {
      const result = DeviceMessage.safeParse(JSON.parse(d));
      if (!result.success) return this.kick(peer);
      parsed = result.data;
    } catch { return this.kick(peer); }
    if (known.kind === "pairing") return this.pairing(peer, known, parsed);
    if (parsed.t === "pair" || parsed.t === "ack") return;
    const device = this.options.devices.current(known.deviceId);
    if (!device) { this.revoke(peer); return; }
    if (parsed.t === "watch") return this.watch(peer, known, parsed.botId);
    if (parsed.t === "follow") return this.feed.follow(peer, parsed);
    if (parsed.t === "unfollow") return this.feed.unfollow(peer, parsed.part);
    if (parsed.t === "got") return this.feed.got(peer, parsed.part, parsed.f, parsed.n);
    if (parsed.t === "check") return this.feed.check(peer, parsed.part, parsed.f, parsed.n);
    // A device's calls at the gateway are bounded; one over is answered at once and never reaches the gateway (for an
    // action: nothing was done; the page keeps it unconfirmed and asks its receipt).
    const running = this.calls.get(peer) ?? 0;
    if (running >= MAX_CALLS_PER_PEER) {
      this.toPeer(peer, { t: "res", id: parsed.id, ok: false, error: { code: "busy", message: "Too many requests at once; try again." } });
      return;
    }
    this.calls.set(peer, running + 1);
    const since = this.feed.seen();
    let result: Awaited<ReturnType<RemoteGateway["call"]>>;
    try {
      result = await this.options.gateway.call(device.id, parsed.op, parsed.args);
    } finally {
      if (this.peers.get(peer) === known) this.calls.set(peer, Math.max(0, (this.calls.get(peer) ?? 1) - 1));
    }
    if (this.peers.get(peer) !== known) return;
    const answer: HostMessage = result.ok ? { t: "res", id: parsed.id, ok: true, result: result.result } : { t: "res", id: parsed.id, ok: false, error: result.error };
    if (!this.toPeer(peer, answer)) this.toPeer(peer, { t: "res", id: parsed.id, ok: false, error: { code: "too_large", message: "The answer is too large to send." } });
    else if (result.ok && (parsed.op === "bots.list" || parsed.op === "chat.read")) {
      // The gateway has checked these arguments. A read ahead follows nothing.
      const args = parsed.args as { follow?: number; botId?: string; limit?: number; peek?: true } | undefined;
      if (args?.follow && !args.peek) this.feed.adopt(peer, parsed.op === "bots.list" ? "list" : "chat", args.follow, args, result.result as object, since);
    }
  }

  private pairing(peer: string, known: Extract<Peer, { kind: "pairing" }>, msg: DeviceMessage): void {
    if (msg.t === "pair" && !known.pending) {
      if (!this.options.devices.offer(known.offerHash)) { this.toPeer(peer, { t: "pair.refused", reason: "This pairing code was used or has expired." }); this.kick(peer); return; }
      const token = randomBytes(32).toString("base64url");
      const timer = setTimeout(() => { this.toPeer(peer, { t: "pair.refused", reason: "No answer from the device in time." }); this.kick(peer); }, PAIR_ACK_MS);
      timer.unref?.();
      known.pending = { name: msg.name, token, timer };
      // Stored only on the device's ack: a lost `paired` leaves the code usable (within its 5 minutes) and nothing stored.
      this.toPeer(peer, { t: "paired", token, hostId: this.options.config.hostId, hostName: this.options.config.hostName });
      return;
    }
    if (msg.t === "ack" && known.pending) {
      clearTimeout(known.pending.timer);
      const device = this.options.devices.completePairing(known.offerHash, known.pending.name, known.pending.token);
      known.pending = null;
      if (!device) { this.toPeer(peer, { t: "pair.refused", reason: "This pairing code was used or has expired." }); this.kick(peer); return; }
      this.options.log?.(`remote: paired device ${device.id} (${device.name})`);
      this.toPeer(peer, {
        t: "ready", hostId: this.options.config.hostId, hostName: this.options.config.hostName,
        deviceId: device.id, expiresAt: device.expiresAt, features: (this.features = this.options.gateway.features()), reads: true, history: true, work: true,
        widgets: true, allow: true, push: true, longSend: true, ...this.search(), ...this.files(), ...this.prefs(),
      });
      // The new allow list has the device's token and no longer the spent code: the relay closes this pairing
      // connection, and the device joins again with its token.
      this.sendAllow(false);
      return;
    }
    this.kick(peer);
  }

  /**
   * Every 2 s: liveness; devices.json changed (a revoke or pairing from the CLI) → new allow list, ahead of other frames;
   * revoked peers are told and closed first.
   */
  private check(): void {
    this.liveness();
    if (!this.ready) return;
    this.options.devices.reload();
    for (const [peer, known] of [...this.peers]) {
      if (known.kind === "device" && !this.options.devices.current(known.deviceId)) this.revoke(peer);
    }
    this.sendAllow(false, true);
  }

  private sendAllow(force: boolean, urgent = false): void {
    if (!this.ready) return;
    const tokens = this.options.devices.allowList();
    const text = JSON.stringify({ t: "allow", tokens });
    if (!force && text === this.allowSent) return;
    this.allowSent = text;
    this.control("allow", null, text, urgent);
  }

  private async watch(peer: string, known: Extract<Peer, { kind: "device" }>, botId: string | null): Promise<void> {
    this.clearTimers(known);
    if (botId === null) return;
    const watch: Watch = { botId, sent: null, timer: null, busy: false, again: false, at: 0 };
    known.watch = watch;
    await this.options.gateway.watch(known.deviceId, botId);
    if (this.peers.get(peer) === known && known.watch === watch) this.scheduleLive(peer, watch);
  }

  private liveGap(): number {
    let watching = 0;
    for (const peer of this.peers.values()) if (peer.kind === "device" && peer.watch) watching++;
    return Math.max(LIVE_MS, watching * LIVE_SHARE_MS);
  }

  private scheduleLive(peer: string, watch: Watch): void {
    if (watch.busy) { watch.again = true; return; }
    if (watch.timer) return;
    watch.timer = setTimeout(() => { watch.timer = null; void this.sendLive(peer, watch); }, Math.max(0, watch.at + this.liveGap() - Date.now()));
    watch.timer.unref?.();
  }

  /**
   * What this device has not seen of the running reply, as one frame. Nothing is queued behind a frame still waiting
   * for this device (the next one carries more instead), so running text never fills the queue or delays an answer.
   */
  private async sendLive(peer: string, watch: Watch): Promise<void> {
    const current = (): Extract<Peer, { kind: "device" }> | null => {
      const known = this.peers.get(peer);
      return known?.kind === "device" && known.watch === watch ? known : null;
    };
    const known = current();
    if (!known) return;
    if (this.peerBytes.has(peer)) { watch.at = Date.now(); this.scheduleLive(peer, watch); return; }
    watch.busy = true;
    watch.again = false;
    try {
      // The device's scope, asked for every frame: a bot it no longer sees sends it nothing more.
      if (!await this.options.gateway.sees(known.deviceId, watch.botId)) return;
      const line = await this.options.gateway.liveLine(watch.botId);
      if (!line || !current()) return;
      // Checked again right before it goes: the awaits above may have outlived the pairing.
      if (!this.options.devices.current(known.deviceId)) { this.revoke(peer); return; }
      const text = line.text.slice(0, MAX_LINE_CHARS);
      const sent = watch.sent?.messageId === line.messageId ? watch.sent.text : "";
      if (text === sent) return;
      let at = 0;
      while (at < sent.length && at < text.length && sent[at] === text[at]) at++;
      watch.sent = { messageId: line.messageId, text };
      watch.at = Date.now();
      this.toPeer(peer, { t: "live", botId: watch.botId, messageId: line.messageId, at, text: text.slice(at) });
    } catch (error) {
      this.options.log?.(`remote: running text failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      watch.busy = false;
      if (watch.again && current()) this.scheduleLive(peer, watch);
    }
  }

  /** botlingd was swapped for one with or without pictures: every device is told `ready` again with what is so now. */
  private tellFeatures(): void {
    const features = this.options.gateway.features();
    if (features === this.features && this.options.gateway.offersSearch() === this.searchTold) return;
    this.features = features;
    for (const [peer, known] of this.peers) {
      const device = known.kind === "device" ? this.options.devices.current(known.deviceId) : null;
      if (device) this.toPeer(peer, { t: "ready", hostId: this.options.config.hostId, hostName: this.options.config.hostName, deviceId: device.id, expiresAt: device.expiresAt,
        features, reads: true, history: true, work: true, widgets: true, allow: true, push: true, longSend: true, ...this.search(), ...this.files(), ...this.prefs() });
    }
  }

  private async notify(rev: number, bots: string[] | null, liveOnly: boolean): Promise<void> {
    this.tellFeatures();
    for (const [peer, known] of this.peers) {
      if (known.kind !== "device") continue;
      let visible: string[] | null = null;
      if (bots) {
        visible = [];
        // Running text of the chat it watches reaches it as `live` frames: no notice, so nothing is read again for it.
        try {
          for (const bot of bots) if (!(liveOnly && known.watch?.botId === bot) && await this.options.gateway.sees(known.deviceId, bot)) visible.push(bot);
        } catch (error) {
          // Which of them it sees could not be read: it is told to read again, naming none, rather than nothing.
          this.options.log?.(`remote: change notice failed: ${error instanceof Error ? error.message : String(error)}`);
          if (this.options.devices.current(known.deviceId)) this.toPeer(peer, { t: "changed", rev, bots: null });
          continue;
        }
        if (!visible.length) continue;
      }
      this.toPeer(peer, { t: "changed", rev, bots: visible });
    }
  }

  private kick(peer: string): void {
    this.forget(peer);
    this.control("kick", peer, JSON.stringify({ t: "kick", peer }), false);
  }

  /** False when the message is too large to send. */
  private toPeer(peer: string, message: HostMessage): boolean {
    const d = JSON.stringify(message);
    if (Buffer.byteLength(d) > MAX_D_BYTES) return false;
    this.enqueue(JSON.stringify({ t: "to", peer, d }), peer);
    return true;
  }

  /** Drops every frame still waiting for this device (room frames about it, like its kick, stay). */
  private purge(peer: string): void {
    if (!this.peerBytes.has(peer)) return;
    this.queue = this.queue.filter((item) => {
      if (item.peer !== peer) return true;
      this.queuedBytes -= item.bytes;
      return false;
    });
    this.peerBytes.delete(peer);
  }

  private clearQueue(): void {
    this.queue = [];
    this.queuedBytes = this.controlBytes = this.controlFrames = 0;
    this.peerBytes.clear();
    this.waitingControl.clear();
  }

  /** A frame for one device: over its share of the queue, the device is closed (its frames dropped) instead. */
  private enqueue(text: string, peer: string): void {
    if (!this.socket || !this.ready) return;
    const bytes = Buffer.byteLength(text);
    const mine = (this.peerBytes.get(peer) ?? 0) + bytes;
    if (mine > this.limits.peerQueueBytes) {
      this.options.log?.(`remote: a device is not keeping up (over ${this.limits.peerQueueBytes} bytes waiting); closing it`);
      this.kick(peer);
      return;
    }
    this.peerBytes.set(peer, mine);
    this.push({ text, peer, bytes, urgent: false, kind: null, about: null });
  }

  /**
   * A room frame. A kick (per device) or ping already waiting is not queued again (an urgent one moves it ahead); a newer allow list replaces one still
   * waiting (the newest is the one the relay must end up with; it stays urgent when the one it replaces was).
   */
  private control(kind: Control, about: string | null, text: string, urgent: boolean): void {
    if (!this.socket || !this.ready) return;
    const once = kind === "kick" ? `kick:${about}` : kind === "ping" ? "ping" : kind === "allow" ? "allow" : null;
    if (once && this.waitingControl.has(once)) {
      const at = this.queue.findIndex((item) => item.kind === kind && item.about === about);
      if (kind !== "allow") {
        // Already waiting; an urgent one (a revocation's kick) moves it ahead.
        if (urgent && at >= 0 && !this.queue[at]!.urgent) {
          const [moved] = this.queue.splice(at, 1);
          moved!.urgent = true;
          const ahead = this.queue.findIndex((item) => !item.urgent);
          this.queue.splice(ahead < 0 ? this.queue.length : ahead, 0, moved!);
        }
        return;
      }
      if (at >= 0) {
        const [old] = this.queue.splice(at, 1);
        if (old!.urgent) urgent = true;
        this.queuedBytes -= old!.bytes;
        this.controlBytes -= old!.bytes;
        this.controlFrames -= 1;
      }
    }
    if (once) this.waitingControl.add(once);
    const bytes = Buffer.byteLength(text);
    this.controlBytes += bytes;
    this.controlFrames += 1;
    this.push({ text, peer: null, bytes, urgent, kind, about });
  }

  /**
   * In order (a `ready` before the allow list that closes the pairing connection); `urgent` frames (revocations, the
   * allow list from a check, pings) go ahead of the rest, in their own order. Then the bounds: devices' frames over the
   * whole queue's bound close the device with the most waiting (its kick is a room frame: it never counts against
   * another device, and closing one never starts another round from inside); room frames over their own bound mean the
   * relay is not taking frames: the agent drops the connection and reconnects instead of closing devices.
   */
  private push(item: Queued): void {
    if (item.urgent) {
      const at = this.queue.findIndex((queued) => !queued.urgent);
      this.queue.splice(at < 0 ? this.queue.length : at, 0, item);
    } else this.queue.push(item);
    this.queuedBytes += item.bytes;
    if (!this.trimming) {
      this.trimming = true;
      try {
        while (this.peerBytes.size && (this.queuedBytes - this.controlBytes > this.limits.queueBytes || this.queue.length - this.controlFrames > this.limits.queueFrames)) {
          const [worst] = [...this.peerBytes].sort((a, b) => b[1] - a[1])[0]!;
          this.options.log?.("remote: the relay queue is full; closing the device with the most waiting");
          this.kick(worst);
        }
      } finally { this.trimming = false; }
      if (this.controlBytes > this.limits.controlBytes || this.controlFrames > this.limits.controlFrames) {
        this.options.log?.("remote: the relay is not taking frames (too many room frames waiting); connecting again");
        this.lost("room frames over their bound");
        return;
      }
    }
    this.pace();
  }

  private pace(): void {
    if (this.paceTimer) return;
    const now = Date.now();
    this.tokens = Math.min(this.limits.paceBurst, this.tokens + ((now - this.refilledAt) / 1000) * this.limits.pacePerSecond);
    this.refilledAt = now;
    while (this.queue.length && this.tokens >= 1 && this.socket) {
      this.tokens -= 1;
      const item = this.queue.shift()!;
      this.queuedBytes -= item.bytes;
      if (item.peer !== null) {
        const left = (this.peerBytes.get(item.peer) ?? item.bytes) - item.bytes;
        if (left > 0) this.peerBytes.set(item.peer, left); else this.peerBytes.delete(item.peer);
      } else {
        this.controlBytes -= item.bytes;
        this.controlFrames -= 1;
        if (item.kind === "kick") this.waitingControl.delete(`kick:${item.about}`);
        else if (item.kind === "ping" || item.kind === "allow") this.waitingControl.delete(item.kind);
      }
      this.socket.send(item.text);
    }
    if (this.queue.length) {
      this.paceTimer = setTimeout(() => { this.paceTimer = null; this.pace(); }, Math.ceil(1000 / this.limits.pacePerSecond));
      this.paceTimer.unref?.();
    }
  }
}
