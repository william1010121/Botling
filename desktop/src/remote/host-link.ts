// Remote v1 (docs/remote-v1.md): the host agent's one outbound connection, to the user's own relay (no port is opened
// on this machine). It opens the host's room, keeps the relay's allow list equal to the device store (sent again after
// every `ready`, and whenever devices.json changes), pairs devices with a one-time offer, and passes each paired device's
// calls to the gateway. Revocation: the device is taken off the allow list (the relay closes it), told `revoked`, and
// kicked; the gateway also refuses it on every call, so a relay that ignored the list could not help it.
//
// Outbound frames go out in order through a pacer (15/s, burst 40) under the relay's per-connection limit (20/s, burst
// 60), leaving room for control frames; each `d` is checked against MAX_D_BYTES before it is sent.
import { randomBytes } from "node:crypto";
import type { DeviceStore, HostConfig } from "./devices";
import type { RemoteGateway } from "./gateway";
import { DeviceMessage, MAX_D_BYTES, type HostMessage } from "./wire";

const PAIR_ACK_MS = 15_000;
const CHECK_MS = 2_000;
const PACE_PER_SECOND = 15;
const PACE_BURST = 40;

type Peer =
  | { kind: "device"; deviceId: string }
  | { kind: "pairing"; offerHash: string; pending: { name: string; token: string; timer: ReturnType<typeof setTimeout> } | null };

export interface HostLinkOptions {
  config: HostConfig;
  devices: DeviceStore;
  gateway: RemoteGateway;
  log?: (text: string) => void;
  /** Reconnect backoff bounds (ms). */
  backoffMinMs?: number;
  backoffMaxMs?: number;
}

export class HostLink {
  private socket: WebSocket | null = null;
  private readonly peers = new Map<string, Peer>();
  private ready = false;
  private stopped = false;
  private backoff: number;
  private allowSent = "";
  private readonly queue: string[] = [];
  private tokens = PACE_BURST;
  private refilledAt = Date.now();
  private paceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly checkTimer: ReturnType<typeof setInterval>;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly stopChanges: () => void;
  private readyWaiters: Array<() => void> = [];

  constructor(private readonly options: HostLinkOptions) {
    this.backoff = options.backoffMinMs ?? 1_000;
    this.checkTimer = setInterval(() => this.check(), CHECK_MS);
    this.checkTimer.unref?.();
    this.stopChanges = options.gateway.onChange((rev, bots) => { void this.notify(rev, bots); });
  }

  start(): void { if (!this.socket && !this.stopped) this.connect(); }

  /** Resolves once the relay said `ready` for the room (tests). */
  whenReady(): Promise<void> {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  get connected(): boolean { return this.ready; }

  /** Sends the allow list now if it changed (the 2 s check does this too; tests and a local `pair` call it at once). */
  syncAllow(): void { this.options.devices.reload(); this.sendAllow(false); }

  stop(): void {
    this.stopped = true;
    clearInterval(this.checkTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.paceTimer) clearTimeout(this.paceTimer);
    this.stopChanges();
    for (const peer of this.peers.values()) if (peer.kind === "pairing" && peer.pending) clearTimeout(peer.pending.timer);
    this.peers.clear();
    this.socket?.close(1000, "host stopping");
    this.socket = null;
  }

  private connect(): void {
    const socket = new WebSocket(this.options.config.relay);
    this.socket = socket;
    socket.addEventListener("open", () => socket.send(JSON.stringify({ t: "desk", v: 1, key: this.options.config.roomKey })));
    socket.addEventListener("message", (event) => this.onRelay(String(event.data)));
    socket.addEventListener("close", (event) => this.onClose(socket, event.code, event.reason));
    socket.addEventListener("error", () => undefined);
  }

  private onClose(socket: WebSocket, code: number, reason: string): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.ready = false;
    this.allowSent = "";
    this.queue.length = 0;
    for (const peer of this.peers.values()) if (peer.kind === "pairing" && peer.pending) clearTimeout(peer.pending.timer);
    this.peers.clear();
    if (this.stopped) return;
    this.options.log?.(`remote: relay connection closed (${code}${reason ? ` ${reason}` : ""}); retrying in ${Math.round(this.backoff / 1000)} s`);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, this.backoff);
    this.reconnectTimer.unref?.();
    this.backoff = Math.min(this.backoff * 2, this.options.backoffMaxMs ?? 30_000);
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
    }
  }

  private onOpen(peer: string, h: string): void {
    const device = this.options.devices.deviceByHash(h);
    if (device) {
      this.peers.set(peer, { kind: "device", deviceId: device.id });
      this.toPeer(peer, { t: "ready", hostId: this.options.config.hostId, hostName: this.options.config.hostName, deviceId: device.id, expiresAt: device.expiresAt });
      return;
    }
    if (this.options.devices.offer(h)) { this.peers.set(peer, { kind: "pairing", offerHash: h, pending: null }); return; }
    this.kick(peer);
  }

  private forget(peer: string): void {
    const known = this.peers.get(peer);
    if (known?.kind === "pairing" && known.pending) clearTimeout(known.pending.timer);
    this.peers.delete(peer);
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
    if (parsed.t !== "call") return;
    const device = this.options.devices.current(known.deviceId);
    if (!device) { this.toPeer(peer, { t: "revoked" }); this.kick(peer); return; }
    const result = await this.options.gateway.call(device.id, parsed.op, parsed.args);
    if (this.peers.get(peer) !== known) return;
    const answer: HostMessage = result.ok ? { t: "res", id: parsed.id, ok: true, result: result.result } : { t: "res", id: parsed.id, ok: false, error: result.error };
    if (!this.toPeer(peer, answer)) this.toPeer(peer, { t: "res", id: parsed.id, ok: false, error: { code: "too_large", message: "The answer is too large to send." } });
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
      this.toPeer(peer, { t: "ready", hostId: this.options.config.hostId, hostName: this.options.config.hostName, deviceId: device.id, expiresAt: device.expiresAt });
      // The new allow list has the device's token and no longer the spent code: the relay closes this pairing
      // connection, and the device joins again with its token.
      this.sendAllow(false);
      return;
    }
    this.kick(peer);
  }

  /** Every 2 s: devices.json changed (a revoke or pairing from the CLI) → new allow list; revoked peers are told and closed. */
  private check(): void {
    if (!this.ready) return;
    this.options.devices.reload();
    for (const [peer, known] of this.peers) {
      if (known.kind === "device" && !this.options.devices.current(known.deviceId)) { this.toPeer(peer, { t: "revoked" }); this.kick(peer); }
    }
    this.sendAllow(false);
  }

  private sendAllow(force: boolean): void {
    if (!this.ready) return;
    const tokens = this.options.devices.allowList();
    const text = JSON.stringify({ t: "allow", tokens });
    if (!force && text === this.allowSent) return;
    this.allowSent = text;
    this.enqueue(text);
  }

  private async notify(rev: number, bots: string[] | null): Promise<void> {
    for (const [peer, known] of this.peers) {
      if (known.kind !== "device") continue;
      let visible: string[] | null = null;
      if (bots) {
        visible = [];
        for (const bot of bots) if (await this.options.gateway.sees(known.deviceId, bot)) visible.push(bot);
        if (!visible.length) continue;
      }
      this.toPeer(peer, { t: "changed", rev, bots: visible });
    }
  }

  private kick(peer: string): void {
    this.forget(peer);
    this.enqueue(JSON.stringify({ t: "kick", peer }));
  }

  /** False when the message is too large to send. */
  private toPeer(peer: string, message: HostMessage): boolean {
    const d = JSON.stringify(message);
    if (Buffer.byteLength(d) > MAX_D_BYTES) return false;
    this.enqueue(JSON.stringify({ t: "to", peer, d }));
    return true;
  }

  /** In order (a `revoked` before its kick, a `ready` before the allow list that closes the pairing connection). */
  private enqueue(text: string): void {
    if (!this.socket || !this.ready) return;
    this.queue.push(text);
    this.pace();
  }

  private pace(): void {
    if (this.paceTimer) return;
    const now = Date.now();
    this.tokens = Math.min(PACE_BURST, this.tokens + ((now - this.refilledAt) / 1000) * PACE_PER_SECOND);
    this.refilledAt = now;
    while (this.queue.length && this.tokens >= 1 && this.socket) {
      this.tokens -= 1;
      this.socket.send(this.queue.shift()!);
    }
    if (this.queue.length) {
      this.paceTimer = setTimeout(() => { this.paceTimer = null; this.pace(); }, Math.ceil(1000 / PACE_PER_SECOND));
      this.paceTimer.unref?.();
    }
  }
}
