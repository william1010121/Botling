// Remote v1 page (docs/remote-v1.md): one host's connection through the relay, and pairing. Plain WebSocket (the browser's,
// or Node's in tests), no Botling imports, so the page bundle stays small.
//
// Reads are asked again after a reconnect (they change nothing). Actions are never sent again by this code: one that
// was out when the connection dropped resolves `unconfirmed`, and the page asks the host for its receipt by the same key.
// An action asked while the host is not connected is not sent at all (`offline`): the page keeps the words as a draft.

export interface Pairing { hostId: string; hostName: string; room: string; token: string; deviceId: string; expiresAt: number }
export interface PairLink { v: 1; relayRoom: string; hostId: string; hostName: string; secret: string }
export type ConnState = "connecting" | "live" | "offline" | "revoked";
export interface CallError { code: string; message: string }
export type CallResult<T = unknown> = { ok: true; result: T } | { ok: false; error: CallError };

const ACTIONS = new Set(["chat.send", "chat.choose", "chat.answer"]);
const BACKOFF_MS = [1_000, 3_000, 10_000, 30_000];
const CALL_TIMEOUT_MS = 30_000;

export function parsePairLink(fragment: string): PairLink | null {
  const match = /(?:^#?|&)pair=([A-Za-z0-9_-]+)/.exec(fragment);
  if (!match) return null;
  try {
    const json = JSON.parse(new TextDecoder().decode(base64urlBytes(match[1]!))) as PairLink;
    if (json.v !== 1 || typeof json.relayRoom !== "string" || typeof json.hostId !== "string" || typeof json.secret !== "string") return null;
    return { v: 1, relayRoom: json.relayRoom, hostId: json.hostId, hostName: String(json.hostName ?? "").slice(0, 60), secret: json.secret };
  } catch { return null; }
}

function base64urlBytes(text: string): Uint8Array {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** A random key for one action (never a shared counter: two tabs of the same device each make their own). */
export function actionKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Pairs this device with a host from a pairing link; resolves with what to keep. */
export function pair(url: string, link: PairLink, name: string, timeoutMs = 20_000): Promise<Pairing> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let token = "";
    let settled = false;
    const finish = (error: Error | null, pairing?: Pairing) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(1000, "done"); } catch { /* closed */ }
      if (error) reject(error); else resolve(pairing!);
    };
    const timer = setTimeout(() => finish(new Error("Pairing timed out. Ask for a new code.")), timeoutMs);
    ws.addEventListener("open", () => ws.send(JSON.stringify({ t: "join", v: 1, room: link.relayRoom, token: link.secret })));
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as { t: string; d?: string; code?: string };
      if (msg.t === "joined") { ws.send(JSON.stringify({ t: "d", d: JSON.stringify({ t: "pair", v: 1, name: name.slice(0, 60) || "Device" }) })); return; }
      if (msg.t === "error") { finish(new Error(msg.code === "denied" ? "This pairing code was used or has expired." : "The host is not connected to the relay.")); return; }
      if (msg.t !== "d" || !msg.d) return;
      const inner = JSON.parse(msg.d) as { t: string; token?: string; deviceId?: string; expiresAt?: number; hostName?: string; reason?: string };
      if (inner.t === "paired" && inner.token) { token = inner.token; ws.send(JSON.stringify({ t: "d", d: JSON.stringify({ t: "ack" }) })); return; }
      if (inner.t === "ready" && token && inner.deviceId) {
        finish(null, { hostId: link.hostId, hostName: inner.hostName ?? link.hostName, room: link.relayRoom, token, deviceId: inner.deviceId, expiresAt: inner.expiresAt ?? 0 });
        return;
      }
      if (inner.t === "pair.refused") finish(new Error(inner.reason ?? "Pairing was refused."));
    });
    ws.addEventListener("close", () => finish(new Error("The connection closed before pairing finished.")));
    ws.addEventListener("error", () => undefined);
  });
}

interface Outstanding { op: string; args: unknown; resolve: (result: CallResult) => void; timer: ReturnType<typeof setTimeout>; sent: boolean }

export interface HostConnectionOptions {
  url: string;
  onState?: (state: ConnState) => void;
  /** Something changed on the host (null: the bot list); after a reconnect it is called with null too (catch up by reading). */
  onChanged?: (bots: string[] | null) => void;
  backoffMs?: number[];
}

export class HostConnection {
  private ws: WebSocket | null = null;
  private state: ConnState = "connecting";
  private counter = 0;
  private attempt = 0;
  private denied = 0;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly outstanding = new Map<string, Outstanding>();
  private readonly prefix = actionKey().slice(0, 8);

  constructor(readonly pairing: Pairing, private readonly options: HostConnectionOptions) {}

  get connState(): ConnState { return this.state; }

  start(): void { if (!this.ws && !this.stopped) this.connect(); }

  stop(): void {
    this.stopped = true;
    if (this.state !== "revoked") this.setState("offline");
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close(1000, "page closed");
    this.ws = null;
    this.dropOutstanding("offline", "Closed.");
  }

  /** Ends every call: an action already sent is `unconfirmed` (it may have arrived), anything else gets `code`. */
  private dropOutstanding(code: string, message: string): void {
    for (const [id, call] of this.outstanding) {
      this.settle(id, call, call.sent && ACTIONS.has(call.op) ? { ok: false, error: { code: "unconfirmed", message: "It was sent; no answer came before the connection ended." } } : { ok: false, error: { code, message } });
    }
  }

  /** Connect again now (the page came back, the network changed). */
  resume(): void {
    if (this.stopped || this.state === "revoked" || this.state === "live") return;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.ws) this.connect();
  }

  call<T = unknown>(op: string, args: unknown = {}): Promise<CallResult<T>> {
    if (this.state === "revoked") return Promise.resolve({ ok: false, error: { code: "revoked", message: "This device is no longer paired with this host." } });
    if (ACTIONS.has(op) && this.state !== "live") return Promise.resolve({ ok: false, error: { code: "offline", message: "Not connected: nothing was sent." } });
    const id = `${this.prefix}${++this.counter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const call = this.outstanding.get(id);
        if (call) this.settle(id, call, call.sent && ACTIONS.has(op) ? { ok: false, error: { code: "unconfirmed", message: "No answer yet; checking its receipt." } } : { ok: false, error: { code: "timeout", message: "No answer from the host." } });
      }, CALL_TIMEOUT_MS);
      const call: Outstanding = { op, args, resolve: resolve as (result: CallResult) => void, timer, sent: false };
      this.outstanding.set(id, call);
      if (this.state === "live") this.transmit(id, call);
    });
  }

  private settle(id: string, call: Outstanding, result: CallResult): void {
    clearTimeout(call.timer);
    this.outstanding.delete(id);
    call.resolve(result);
  }

  private transmit(id: string, call: Outstanding): void {
    call.sent = true;
    this.ws?.send(JSON.stringify({ t: "d", d: JSON.stringify({ t: "call", id, op: call.op, args: call.args }) }));
  }

  private setState(state: ConnState): void {
    if (this.state === state) return;
    this.state = state;
    this.options.onState?.(state);
  }

  private connect(): void {
    const ws = new WebSocket(this.options.url);
    this.ws = ws;
    ws.addEventListener("open", () => ws.send(JSON.stringify({ t: "join", v: 1, room: this.pairing.room, token: this.pairing.token })));
    ws.addEventListener("message", (event) => this.onMessage(ws, String(event.data)));
    ws.addEventListener("close", () => this.onClose(ws));
    ws.addEventListener("error", () => undefined);
  }

  private onMessage(ws: WebSocket, text: string): void {
    if (ws !== this.ws) return;
    const msg = JSON.parse(text) as { t: string; d?: string; code?: string };
    if (msg.t === "error") { if (msg.code === "denied") this.denied++; return; }
    if (msg.t !== "d" || !msg.d) return;
    const inner = JSON.parse(msg.d) as { t: string; id?: string; ok?: boolean; result?: unknown; error?: CallError; bots?: string[] | null };
    if (inner.t === "ready") {
      this.attempt = 0;
      this.denied = 0;
      this.setState("live");
      // Catch up: reads that were waiting go now; actions that were out when the line dropped were settled `unconfirmed`.
      for (const [id, call] of this.outstanding) if (!call.sent) this.transmit(id, call);
      this.options.onChanged?.(null);
      return;
    }
    if (inner.t === "revoked") { this.revoke(); return; }
    if (inner.t === "changed") { this.options.onChanged?.(inner.bots ?? null); return; }
    if (inner.t === "res" && inner.id) {
      const call = this.outstanding.get(inner.id);
      if (!call) return;
      this.settle(inner.id, call, inner.ok ? { ok: true, result: inner.result } : { ok: false, error: inner.error ?? { code: "internal", message: "Failed." } });
      if (!inner.ok && inner.error?.code === "revoked") this.revoke();
    }
  }

  private revoke(): void {
    this.setState("revoked");
    this.stopped = true;
    this.ws?.close(1000, "revoked");
    this.ws = null;
    this.dropOutstanding("revoked", "This device is no longer paired with this host.");
  }

  private onClose(ws: WebSocket): void {
    if (ws !== this.ws) return;
    this.ws = null;
    for (const [id, call] of this.outstanding) {
      if (!call.sent) continue;
      if (ACTIONS.has(call.op)) this.settle(id, call, { ok: false, error: { code: "unconfirmed", message: "The connection dropped; checking its receipt." } });
      else call.sent = false; // a read is asked again after the reconnect
    }
    if (this.stopped) return;
    // Three refusals in a row: the token is no longer on the host's list (revoked or expired).
    if (this.denied >= 3) { this.revoke(); return; }
    this.setState(this.attempt === 0 ? "connecting" : "offline");
    const delays = this.options.backoffMs ?? BACKOFF_MS;
    const delay = delays[Math.min(this.attempt, delays.length - 1)]!;
    this.attempt++;
    this.timer = setTimeout(() => { this.timer = null; this.connect(); }, delay);
  }
}
