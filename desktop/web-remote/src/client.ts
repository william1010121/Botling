// Remote v1 page (docs/remote-v1.md): one host's connection through the relay, and pairing. Plain WebSocket (the browser's,
// or Node's in tests), no Botling imports, so the page bundle stays small.
//
// Reads are asked again after a reconnect (they change nothing). Actions are never sent again by this code: one that
// was out when the connection dropped resolves `unconfirmed`, and the page asks the host for its receipt by the same key.
// An action asked while the host is not connected is not sent at all (`offline`): the page keeps the words as a draft.
//
// A newer agent says `features` in `ready`: the page may then `watch` a chat (its running reply comes as `live`
// frames) and send `have` with reads. An older one says nothing and is asked for nothing new.
//
// A bad network: waiting for an answer with nothing heard for `stallMs`, a second connection is opened beside the first
// and whichever is heard first is kept, so a dead one is replaced quickly and a merely slow one is not cut (each
// replacement that did win doubles the wait until something is answered, so a slow line cannot loop).
//
// Liveness (a phone's socket can be half-open after sleep or a network change, with no close event): a connection must
// be live (the host's `ready`) within `readyMs` of connecting; live, it pings the relay every `pingMs` and is given up
// after `idleMs` without a frame; when the page comes back (`resume`) a live connection is probed, and if nothing is
// heard within `probeMs` a second one is opened beside it (the first heard is kept). Back from being away (hidden a
// while, the network changed), the second one is opened at once, without the wait. Giving up is the same as a close: actions out become `unconfirmed`, reads are asked
// again, and it reconnects after a jittered backoff.

export interface Pairing { hostId: string; hostName: string; room: string; token: string; deviceId: string; expiresAt: number }
export interface PairLink { v: 1; relayRoom: string; hostId: string; hostName: string; secret: string }
export type ConnState = "connecting" | "live" | "offline" | "revoked";
export interface CallError { code: string; message: string }
export type CallResult<T = unknown> = { ok: true; result: T } | { ok: false; error: CallError };

const ACTIONS = new Set(["chat.send", "chat.choose", "chat.answer", "approval.answer", "turn.stop", "bot.configure", "bot.pin", "bot.idle", "bot.graphic", "bot.answer",
  // Asks the computer to run something: never held for later, never asked twice.
  "widgets.refresh", "card.pin", "allow.run"]);
const BACKOFF_MS = [500, 1_000, 2_000, 5_000, 10_000];
const CALL_TIMEOUT_MS = 30_000;
// A message this large (characters of its frame) takes a slow line a while to carry up, and nothing is heard meanwhile.
// It is given the time it takes at `UP_BYTES_PER_MS` (about 8 KB/s) before the line is judged silent, or it would be
// cut and sent again from the start, over and over.
const LONG_FRAME_CHARS = 16 * 1024;
const UP_BYTES_PER_MS = 8;
// deniedMs: refusals count as a revocation only once they have gone on this long (a relay restart refuses for a moment).
const LIVENESS = { readyMs: 15_000, pingMs: 10_000, idleMs: 45_000, probeMs: 300, stallMs: 8_000, tickMs: 1_000, deniedMs: 10_000 };
/** Least time between two second connections opened at once on coming back (events come in bunches, a network flaps). */
const SPARE_GAP_MS = 1_000;
/** A connection still not live this long after it was opened is given up when the page comes back to the front. */
const STUCK_MS = 4_000;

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
      if (msg.t === "error") { finish(new Error(msg.code === "denied" ? "This pairing code was used or has expired." : "The computer is not connected to the relay.")); return; }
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

interface Outstanding {
  op: string; args: unknown; resolve: (result: CallResult) => void; timer: ReturnType<typeof setTimeout>; sent: boolean;
  /** A long message on its way up: until when the silence is its own. */
  slowUntil?: number;
}

export interface LiveText { botId: string; messageId: string; at: number; text: string }

/** A pushed change of a followed list or chat, as it came (follow.ts reads it). */
export interface PushFrame { part?: unknown; f?: unknown; n?: unknown; head?: unknown; bots?: unknown; waiting?: unknown; lines?: unknown; same?: unknown; resync?: unknown }

export interface HostConnectionOptions {
  url: string;
  onState?: (state: ConnState) => void;
  /** A watched chat's running reply: its line's text from `at` on. */
  onLive?: (live: LiveText) => void;
  /** A followed list or chat changed. */
  onPush?: (frame: PushFrame) => void;
  /** Something changed on the host (null: the bot list); after a reconnect it is called with null too (catch up by reading). */
  onChanged?: (bots: string[] | null) => void;
  backoffMs?: number[];
  /** Liveness timings (ms), for tests. */
  liveness?: Partial<typeof LIVENESS>;
}

export class HostConnection {
  private ws: WebSocket | null = null;
  private state: ConnState = "connecting";
  private counter = 0;
  private attempt = 0;
  private denied = 0;
  /** When the current run of refusals began (0: none). */
  private deniedSince = 0;
  /** This connection was refused (a close without it, as with no network, is never counted toward a revocation). */
  private refused = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly outstanding = new Map<string, Outstanding>();
  private readonly prefix = actionKey().slice(0, 8);
  private readonly timing: typeof LIVENESS;
  private beat: ReturnType<typeof setInterval> | null = null;
  private openedAt = 0;
  private heardAt = 0;
  private pingedAt = 0;
  private joined = false;
  /** When a resume probe went out (0: none waiting). */
  private probeAt = 0;
  /** Since when something sent has had nothing back (0: nothing is waited for). */
  private waitingSince = 0;
  /** The second connection, opened while the first is silent. */
  private spare: WebSocket | null = null;
  private spareAt = 0;
  private swaps = 0;
  private hostFeatures = 0;
  private hostReads = false;
  private hostHistory = false;
  private hostSearch = false;
  private hostWork = false;
  private hostFiles = false;
  private hostPrefs = false;
  private hostGraphic = false;
  private hostAnswerWith = false;
  private hostWidgets = false;
  private hostAllow = false;
  private hostPush = false;
  private hostLongSend = false;
  private sessions = 0;
  private watched: string | null = null;

  constructor(readonly pairing: Pairing, private readonly options: HostConnectionOptions) {
    this.timing = { ...LIVENESS, ...options.liveness };
  }

  get connState(): ConnState { return this.state; }

  /** What the host said it can do, this connection (0: an older agent, or not live). */
  get features(): number { return this.state === "live" ? this.hostFeatures : 0; }

  /** Whether the host takes `chat.markRead` (false: an older agent, or not live). */
  get reads(): boolean { return this.state === "live" && this.hostReads; }

  /** Whether the host gives older lines (`chat.older`; false: an older agent, or not live). */
  get history(): boolean { return this.state === "live" && this.hostHistory; }
  /** The host searches its chats (`chat.search`). */
  get search(): boolean { return this.state === "live" && this.hostSearch; }
  /** The host reads a reply's and a worker's steps (`work.read`). */
  get work(): boolean { return this.state === "live" && this.hostWork; }

  /** Whether the host reads linked files (false: an older agent, or not live). */
  get files(): boolean { return this.state === "live" && this.hostFiles; }
  /** The host reads and changes one bot's settings (false while not live). */
  get prefs(): boolean { return this.state === "live" && this.hostPrefs; }
  /** The agent can change a bot's visual replies (`bot.graphic`). */
  get graphic(): boolean { return this.state === "live" && this.hostGraphic; }
  /** The agent takes an engine for a message (`chat.send`'s `to`) and can change the bot's pick (`bot.answer`). */
  get answerWith(): boolean { return this.state === "live" && this.hostAnswerWith; }

  /** Whether the host serves pinned widgets (false: an older agent, or not live). */
  get widgets(): boolean { return this.state === "live" && this.hostWidgets; }
  /** The agent allows a component's command (kept while away, so the page's words do not flip to "on the computer"). */
  get allow(): boolean { return this.hostAllow; }

  /** Whether the host takes a message over 8,000 characters (false: an older agent, or not live). */
  get longSend(): boolean { return this.state === "live" && this.hostLongSend; }

  /** Whether the host sends changes of what is followed (false: an older agent, or not live). */
  get push(): boolean { return this.state === "live" && this.hostPush; }

  /** Goes up with each `ready`: the host knows nothing of what an earlier one followed. */
  get session(): number { return this.sessions; }

  /** A message about a following (`follow`, `unfollow`, `got`, `check`); only to a live host that says `push`. */
  tell(message: { t: "follow" | "unfollow" | "got" | "check" } & Record<string, unknown>): void {
    // `check` is answered; the others are not waited for.
    if (this.push) this.send({ t: "d", d: JSON.stringify(message) }, message.t === "check");
  }

  /** The chat shown (null: none); told to a host that sends running text, and again after each reconnect. */
  watch(botId: string | null): void {
    if (this.watched === botId) return;
    this.watched = botId;
    this.sendWatch();
  }

  private sendWatch(): void {
    if (this.features < 1) return;
    this.send({ t: "d", d: JSON.stringify({ t: "watch", botId: this.watched }) }, false);
  }

  private send(frame: unknown, answered = true): void {
    try { this.ws?.send(JSON.stringify(frame)); } catch { /* the close comes */ }
    if (answered && !this.waitingSince) this.waitingSince = Date.now();
  }

  /** The browser says the network is gone: what is open is given up now rather than waited on. */
  netDown(): void { if (!this.stopped) this.lost(); }

  start(): void { if (!this.ws && !this.stopped) this.connect(); }

  stop(): void {
    this.stopped = true;
    if (this.state !== "revoked") this.setState("offline");
    if (this.timer) clearTimeout(this.timer);
    this.stopBeat();
    this.dropSpare();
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

  /**
   * The page came back or the network changed: connect now, or, live, check the connection is still there (a socket
   * can look open after a phone slept) and give it up if the relay does not answer. `away`: it was likely lost (the page
   * was hidden a while, the network changed), so a second one is opened now and whichever answers is kept.
   */
  resume(away = false): void {
    if (this.stopped || this.state === "revoked") return;
    if (this.state === "live" && this.ws) {
      const now = Date.now();
      // Silent past `idleMs` only because the page was frozen: it has until the second one is ready to answer.
      if (away) this.heardAt = Math.max(this.heardAt, now - this.timing.idleMs + this.timing.readyMs);
      if (!this.probeAt) {
        this.probeAt = now;
        this.ping();
        // Sooner than the next tick: nothing heard by then, a second connection is opened beside this one.
        setTimeout(() => this.tick(), this.timing.probeMs + 5);
      }
      if (away && !this.spare && now - this.spareAt >= SPARE_GAP_MS) this.openSpare();
      return;
    }
    if (this.ws && Date.now() - this.openedAt >= STUCK_MS) this.lost();
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.ws) this.connect();
  }

  private ping(): void {
    this.pingedAt = Date.now();
    this.send({ t: "ping" });
  }

  private stopBeat(): void {
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
  }

  /** Runs every `tickMs` while a socket is open or opening. */
  private tick(): void {
    if (!this.ws) return;
    const now = Date.now();
    if (this.state !== "live") {
      if (now - this.openedAt >= this.timing.readyMs) this.lost();
      return;
    }
    // While a long message goes up, silence counts only from when it should have arrived.
    const up = this.uploadingUntil();
    const silent = (since: number): number => now - Math.max(since, up);
    if (silent(this.heardAt) >= this.timing.idleMs) { this.lost(); return; }
    if (this.spare) {
      if (now - this.spareAt >= this.timing.readyMs) this.dropSpare();
    } else if ((this.probeAt && silent(this.probeAt) >= this.timing.probeMs) || (this.waitingSince && silent(this.waitingSince) >= this.timing.stallMs * 2 ** Math.min(this.swaps, 2))) {
      this.probeAt = 0;
      this.openSpare();
    }
    if (this.joined && now - this.pingedAt >= this.timing.pingMs) this.ping();
  }

  private openSpare(): void {
    const spare = new WebSocket(this.options.url);
    this.spare = spare;
    this.spareAt = Date.now();
    spare.addEventListener("open", () => spare.send(JSON.stringify({ t: "join", v: 1, room: this.pairing.room, token: this.pairing.token })));
    spare.addEventListener("message", (event) => {
      if (spare !== this.spare) return this.onMessage(spare, String(event.data));
      let ready = false;
      try {
        const msg = JSON.parse(String(event.data)) as { t: string; d?: string };
        ready = msg.t === "d" && !!msg.d && (JSON.parse(msg.d) as { t: string }).t === "ready";
      } catch { return; }
      if (!ready) return;
      // The second one is heard and the first still is not: it takes over, as after a drop but with no wait.
      const old = this.ws;
      this.spare = null;
      this.swaps++;
      this.ws = spare;
      this.joined = true;
      this.failOutstanding();
      try { old?.close(1000, "replaced"); } catch { /* already closing */ }
      this.onMessage(spare, String(event.data));
    });
    spare.addEventListener("close", () => { if (spare === this.spare) this.spare = null; else this.onClose(spare); });
    spare.addEventListener("error", () => undefined);
  }

  private dropSpare(): void {
    const spare = this.spare;
    this.spare = null;
    try { spare?.close(1000, "not needed"); } catch { /* already closing */ }
  }

  /** The connection they went out on is gone: an action sent is `unconfirmed`, a read is asked again. */
  private failOutstanding(): void {
    for (const [id, call] of this.outstanding) {
      if (!call.sent) continue;
      if (ACTIONS.has(call.op)) this.settle(id, call, { ok: false, error: { code: "unconfirmed", message: "The connection dropped; checking its receipt." } });
      else call.sent = false;
    }
  }

  /** Gives up on this socket (it went silent): handled as a close, then it is closed for good. */
  private lost(): void {
    const ws = this.ws;
    if (!ws) return;
    this.onClose(ws);
    try { ws.close(); } catch { /* already closing */ }
  }

  call<T = unknown>(op: string, args: unknown = {}): Promise<CallResult<T>> {
    if (this.state === "revoked") return Promise.resolve({ ok: false, error: { code: "revoked", message: "This device is no longer paired with this computer." } });
    if (ACTIONS.has(op) && this.state !== "live") return Promise.resolve({ ok: false, error: { code: "offline", message: "Not connected: nothing was sent." } });
    const id = `${this.prefix}${++this.counter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.expire(id), CALL_TIMEOUT_MS);
      const call: Outstanding = { op, args, resolve: resolve as (result: CallResult) => void, timer, sent: false };
      this.outstanding.set(id, call);
      if (this.state === "live") this.transmit(id, call);
    });
  }

  private expire(id: string): void {
    const call = this.outstanding.get(id);
    if (call) this.settle(id, call, call.sent && ACTIONS.has(call.op) ? { ok: false, error: { code: "unconfirmed", message: "No answer yet; checking its receipt." } } : { ok: false, error: { code: "timeout", message: "No answer from the computer." } });
  }

  /** When the long messages now on their way up should have arrived (0: none is). */
  private uploadingUntil(): number {
    let until = 0;
    for (const call of this.outstanding.values()) if (call.sent && call.slowUntil) until = Math.max(until, call.slowUntil);
    return until;
  }

  private settle(id: string, call: Outstanding, result: CallResult): void {
    clearTimeout(call.timer);
    this.outstanding.delete(id);
    call.resolve(result);
  }

  private transmit(id: string, call: Outstanding): void {
    const d = JSON.stringify({ t: "call", id, op: call.op, args: call.args });
    if (call.op === "chat.send" && d.length > LONG_FRAME_CHARS) {
      // After any other long one still going: they share the line.
      call.slowUntil = Math.max(Date.now(), this.uploadingUntil()) + new TextEncoder().encode(d).length / UP_BYTES_PER_MS;
      clearTimeout(call.timer);
      call.timer = setTimeout(() => this.expire(id), call.slowUntil - Date.now() + CALL_TIMEOUT_MS);
    }
    call.sent = true;
    this.send({ t: "d", d });
  }

  private setState(state: ConnState): void {
    if (this.state === state) return;
    this.state = state;
    this.options.onState?.(state);
  }

  private connect(): void {
    const ws = new WebSocket(this.options.url);
    this.ws = ws;
    this.openedAt = this.heardAt = this.pingedAt = Date.now();
    this.joined = false;
    this.refused = false;
    this.probeAt = 0;
    this.waitingSince = 0;
    this.hostFeatures = 0;
    this.hostReads = false;
    this.hostFiles = false;
    this.hostPrefs = false;
    this.hostGraphic = false;
    this.hostWidgets = false;
    this.hostPush = false;
    this.hostLongSend = false;
    this.stopBeat();
    this.beat = setInterval(() => this.tick(), this.timing.tickMs);
    ws.addEventListener("open", () => ws.send(JSON.stringify({ t: "join", v: 1, room: this.pairing.room, token: this.pairing.token })));
    ws.addEventListener("message", (event) => this.onMessage(ws, String(event.data)));
    ws.addEventListener("close", () => this.onClose(ws));
    ws.addEventListener("error", () => undefined);
  }

  private onMessage(ws: WebSocket, text: string): void {
    if (ws !== this.ws) return;
    this.heardAt = Date.now();
    this.probeAt = 0;
    this.waitingSince = [...this.outstanding.values()].some((call) => call.sent) ? this.heardAt : 0;
    this.dropSpare();
    let msg: { t: string; d?: string; code?: string };
    let inner: { t: string; id?: string; ok?: boolean; result?: unknown; error?: CallError; bots?: string[] | null; features?: number; files?: boolean; reads?: boolean; history?: boolean; search?: boolean; work?: boolean; prefs?: boolean; graphic?: boolean; answerWith?: boolean; widgets?: boolean; allow?: boolean; push?: boolean; longSend?: boolean; botId?: string; messageId?: string; at?: number; text?: string };
    try {
      msg = JSON.parse(text) as typeof msg;
      if (msg.t === "joined") { this.joined = true; this.denied = 0; this.deniedSince = 0; return; }
      if (msg.t === "pong") return;
      if (msg.t === "error") { if (msg.code === "denied") { this.refused = true; this.denied++; if (!this.deniedSince) this.deniedSince = Date.now(); } return; }
      if (msg.t !== "d" || !msg.d) return;
      inner = JSON.parse(msg.d) as typeof inner;
    } catch { return; }
    if (inner.t === "ready") {
      this.attempt = 0;
      this.denied = 0;
      this.deniedSince = 0;
      this.hostFeatures = typeof inner.features === "number" ? inner.features : 0;
      this.hostReads = inner.reads === true;
      this.hostHistory = inner.history === true;
      this.hostSearch = inner.search === true;
      this.hostWork = inner.work === true;
      this.hostFiles = inner.files === true;
      this.hostPrefs = inner.prefs === true;
      this.hostGraphic = inner.graphic === true;
      this.hostAnswerWith = inner.answerWith === true;
      this.hostWidgets = inner.widgets === true;
      this.hostAllow = inner.allow === true;
      this.hostPush = inner.push === true;
      this.hostLongSend = inner.longSend === true;
      this.sessions++;
      const wasLive = this.state === "live";
      this.setState("live");
      this.sendWatch();
      // Catch up: reads that were waiting go now; actions that were out when the line dropped were settled `unconfirmed`.
      for (const [id, call] of this.outstanding) if (!call.sent) this.transmit(id, call);
      this.options.onChanged?.(null);
      // Swapped to the second connection: live all along, so the state listener is told again (waiting messages go).
      if (wasLive) this.options.onState?.("live");
      return;
    }
    if (inner.t === "live" && typeof inner.botId === "string" && typeof inner.messageId === "string" && typeof inner.text === "string" && Number.isSafeInteger(inner.at)) {
      this.options.onLive?.({ botId: inner.botId, messageId: inner.messageId, at: inner.at!, text: inner.text });
      return;
    }
    if (inner.t === "push") { this.options.onPush?.(inner as PushFrame); return; }
    if (inner.t === "revoked") { this.revoke(); return; }
    if (inner.t === "changed") { this.options.onChanged?.(inner.bots ?? null); return; }
    if (inner.t === "res" && inner.id) {
      const call = this.outstanding.get(inner.id);
      if (!call) return;
      this.swaps = 0;
      this.waitingSince = [...this.outstanding.values()].some((other) => other !== call && other.sent) ? this.heardAt : 0;
      this.settle(inner.id, call, inner.ok ? { ok: true, result: inner.result } : { ok: false, error: inner.error ?? { code: "internal", message: "Failed." } });
      if (!inner.ok && inner.error?.code === "revoked") this.revoke();
    }
  }

  private revoke(): void {
    this.setState("revoked");
    this.stopped = true;
    this.stopBeat();
    this.dropSpare();
    this.ws?.close(1000, "revoked");
    this.ws = null;
    this.dropOutstanding("revoked", "This device is no longer paired with this computer.");
  }

  private onClose(ws: WebSocket): void {
    if (ws !== this.ws) return;
    this.ws = null;
    this.stopBeat();
    this.dropSpare();
    this.failOutstanding(); // a read is asked again after the reconnect
    if (this.stopped) return;
    // At least three refusals in a row over at least `deniedMs`: the token is no longer on the host's list (revoked or
    // expired). Quick refusals alone (a relay that just restarted and has no allow list yet) only reconnect.
    if (this.refused && this.denied >= 3 && Date.now() - this.deniedSince >= this.timing.deniedMs) { this.revoke(); return; }
    this.setState(this.attempt === 0 ? "connecting" : "offline");
    const delays = this.options.backoffMs ?? BACKOFF_MS;
    // Jittered (half to all of the step), so pages do not all come back at once after a relay restart.
    const delay = Math.round(delays[Math.min(this.attempt, delays.length - 1)]! * (0.5 + Math.random() * 0.5));
    this.attempt++;
    this.timer = setTimeout(() => { this.timer = null; this.connect(); }, delay);
  }
}
