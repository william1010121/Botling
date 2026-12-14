// Remote v1 page (docs/remote-v1.md): one responsive page for a phone (390 px: Waiting / Chat / Progress tabs, a host
// switcher on top) and a second computer (≥ 900 px: hosts and bots on the left, the chat on the right, the source host
// and its connection state above it). It talks only to the hosts it is paired with, through the relay that serves it.
//
// Sending: offline, nothing is sent and the words stay as a draft. Every action carries a fresh random key; one that was
// out when the connection dropped is shown "unconfirmed" and checked by its receipt once the host is back; the page never
// sends an action again by itself (decisions included). A receipt the host does not know (`unknown`) is never taken as
// "not delivered": the action stays unconfirmed; the user may check again, send a message again under the same key (the
// host does it at most once), or stop tracking it. Only a definite outcome (done, failed, refused) settles an action.
import type { CallResult, ConnState, HostConnection, HostConnectionOptions, Pairing, PairLink } from "./client";
import { actionKey, parsePairLink } from "./client";
import type { PageStore, Unconfirmed } from "./store";

// The host's views (copies of desktop/src/remote/wire.ts's, kept here so the page bundles nothing of the desktop app).
export interface RemoteWorker { id: string; title: string; status: string; startedAt: number; endedAt: number | null; waiting: string | null }
export interface RemoteBot { id: string; name: string; role: string; avatar: string; parent: string | null; phase: string; working: boolean; unread: number; problem: string | null; job: string | null; doing: string | null; workers: RemoteWorker[] }
export interface RemoteWaiting { botId: string; messageId: string | null; text: string; at: string | null; answerable: boolean }
export interface RemoteChoice { label: string; detail: string | null; recommended: boolean }
export interface RemoteLine { id: string; role: string; text: string; time: string; state: string | null; cut: boolean; choices?: RemoteChoice[]; chosen?: number | null; questions?: Array<{ question: string; options: RemoteChoice[] }>; picked?: number[] | null; answerable?: boolean; elsewhere?: true }
export interface RemoteChat { botId: string; lines: RemoteLine[]; more: boolean; running: { turnId: string; replyId: string; steps: string[] } | null }
interface Receipt { key: string; state: "done" | "pending" | "failed" | "unknown"; messageId?: string; error?: { code: string; message: string } }

export interface AppDeps {
  store: PageStore;
  /** The relay's WebSocket address (same origin as the page). */
  url: string;
  connect(pairing: Pairing, options: HostConnectionOptions): HostConnection;
  pair(url: string, link: PairLink, name: string): Promise<Pairing>;
  /** The page's URL fragment, read once and cleared. */
  takeFragment(): string;
  now?: () => number;
}

interface HostState { pairing: Pairing; conn: HostConnection; state: ConnState; bots: RemoteBot[]; waiting: RemoteWaiting[]; loaded: boolean }
type Tab = "waiting" | "chat" | "progress";

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
const T = zh ? {
  waiting: "待回答", chat: "對話", progress: "進度", live: "已連線", connecting: "連線中", offline: "離線", revoked: "已撤銷",
  nothingWaiting: "沒有等你回答的事", pickBot: "選一個 bot", send: "送出", placeholder: "輸入訊息…", answerElsewhere: "請在電腦上回答",
  offlineDraft: "目前離線，沒有送出；已存成草稿", unconfirmed: "已送出、尚未確認", checking: "查回執中…", notDelivered: "沒有送達，文字留在草稿",
  answered: "已回答", pairTitle: "與這台主機配對", deviceName: "裝置名稱", pairBtn: "配對", pairing: "配對中…", noHosts: "還沒有配對的主機。請在主機上執行 pair，開啟它給的連結。",
  working: "工作中", idle: "閒置", workers: "workers", sendAnswer: "送出回答", hosts: "主機", cut: "（內容過長，已截斷）", more: "較早的訊息請在電腦上看",
  removeHost: "移除", failed: "沒有完成", running: "執行中", check: "查回執",
  unknownReceipt: "主機還沒有這個動作的紀錄；仍未確認，不會自動重送", resendSame: "以同一請求再送", forget: "不再追蹤",
  answeredElsewhere: "這題已在電腦或其他裝置回答，畫面已更新", notAnswerable: "這題請在電腦上處理", notFound: "找不到這個 bot 或這一題",
  revokedShort: "此裝置已被撤銷", forgotten: "已不再追蹤；若對話裡沒有出現，可重新輸入",
} : {
  waiting: "Waiting", chat: "Chat", progress: "Progress", live: "Connected", connecting: "Connecting", offline: "Offline", revoked: "Revoked",
  nothingWaiting: "Nothing is waiting on you", pickBot: "Pick a bot", send: "Send", placeholder: "Message…", answerElsewhere: "Answer this on the computer",
  offlineDraft: "Offline: nothing was sent; kept as a draft", unconfirmed: "Sent, not confirmed yet", checking: "Checking its receipt…", notDelivered: "Not delivered; the words are back in the draft",
  answered: "Answered", pairTitle: "Pair with this host", deviceName: "Device name", pairBtn: "Pair", pairing: "Pairing…", noHosts: "No paired hosts yet. Run pair on a host and open the link it gives.",
  working: "Working", idle: "Idle", workers: "workers", sendAnswer: "Send answer", hosts: "Hosts", cut: "(too long; cut here)", more: "Older lines are on the computer",
  removeHost: "Remove", failed: "Not done", running: "Running", check: "Check",
  unknownReceipt: "The host has no record of it yet; still unconfirmed, never resent on its own", resendSame: "Send again (same request)", forget: "Stop tracking",
  answeredElsewhere: "Already answered on the computer or another device; updated", notAnswerable: "Handle this one on the computer", notFound: "That bot or question is not there",
  revokedShort: "This device was revoked", forgotten: "No longer tracked; if it is not in the chat, type it again",
};

/** A host's refusal in the page's words. */
function errorText(error: { code: string; message: string } | undefined): string {
  switch (error?.code) {
    case "already_answered": return T.answeredElsewhere;
    case "not_answerable": return T.notAnswerable;
    case "not_found": return T.notFound;
    case "revoked": return T.revokedShort;
    case "offline": return T.offlineDraft;
    default: return error?.message ?? "";
  }
}

const ICON = {
  waiting: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 4v5l3 2",
  chat: "M4 5h16v11H8l-4 4V5Z",
  progress: "M5 6h14M5 12h10M5 18h6",
  send: "M4 12 20 4l-6 16-3-7-7-1Z",
  host: "M4 5h16v10H4zM8 19h8M12 15v4",
};

function svg(path: string, label: string): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const el = document.createElementNS(ns, "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("aria-hidden", "true");
  el.classList.add("icon");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", path);
  el.append(p);
  el.dataset.label = label;
  return el;
}

type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string | boolean | ((event: Event) => void)> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (typeof value === "function") el.addEventListener(name.slice(2), value);
    else if (value === true) el.setAttribute(name, "");
    else if (value !== false) el.setAttribute(name, value);
  }
  for (const child of children) if (child !== null && child !== undefined && child !== false) el.append(child);
  return el;
}

export class RemoteApp {
  readonly hosts = new Map<string, HostState>();
  hostId: string | null = null;
  botId: string | null = null;
  tab: Tab = "waiting";
  chat: RemoteChat | null = null;
  focus: string | null = null;
  notice: string | null = null;
  pairLink: PairLink | null = null;
  pairBusy = false;
  private readonly picks = new Map<string, number[]>();
  /** Action keys whose call is still out from this tab (their receipts are not asked meanwhile). */
  private readonly inFlight = new Set<string>();
  /** Hosts whose receipts are being checked now (one check at a time per host). */
  private readonly checking = new Set<string>();
  /** Lines (host/bot/message) with a decision on its way from this tab. */
  private readonly deciding = new Set<string>();
  private readonly composer: HTMLTextAreaElement;
  private readTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly root: HTMLElement, private readonly deps: AppDeps) {
    this.composer = h("textarea", { class: "composer-input", rows: "1", placeholder: T.placeholder, "aria-label": T.placeholder, oninput: () => this.saveDraft() });
    this.composer.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void this.sendMessage(); }
    });
    this.pairLink = parsePairLink(deps.takeFragment());
    for (const pairing of deps.store.pairings()) this.addHost(pairing);
    this.hostId = this.hosts.keys().next().value ?? null;
    this.render();
  }

  private addHost(pairing: Pairing): void {
    this.hosts.get(pairing.hostId)?.conn.stop();
    const host: HostState = { pairing, state: "connecting", bots: [], waiting: [], loaded: false, conn: null as unknown as HostConnection };
    host.conn = this.deps.connect(pairing, {
      url: this.deps.url,
      onState: (state) => { host.state = state; if (state === "revoked") this.notice = `${pairing.hostName}: ${T.revoked}`; this.render(); },
      onChanged: (bots) => this.onChanged(host, bots),
    });
    this.hosts.set(pairing.hostId, host);
    host.conn.start();
  }

  /** The page came back to the front or the network returned. */
  resume(): void { for (const host of this.hosts.values()) host.conn.resume(); }

  get current(): HostState | null { return this.hostId ? this.hosts.get(this.hostId) ?? null : null; }

  private onChanged(host: HostState, bots: string[] | null): void {
    // Catch up by reading (after a reconnect `bots` is null): never by replaying anything.
    if (bots === null) { void this.loadHost(host); void this.checkReceipts(host); }
    if (host.pairing.hostId === this.hostId && this.botId && (bots === null || bots.includes(this.botId))) this.scheduleRead();
    else if (bots) void this.loadHost(host);
  }

  async loadHost(host: HostState): Promise<void> {
    const list = await host.conn.call<{ bots: RemoteBot[]; waiting: RemoteWaiting[] }>("bots.list");
    if (!list.ok) return;
    host.bots = list.result.bots;
    host.waiting = list.result.waiting;
    host.loaded = true;
    this.render();
  }

  private scheduleRead(): void {
    if (this.readTimer) return;
    this.readTimer = setTimeout(() => { this.readTimer = null; void this.readChat(); }, 150);
  }

  async readChat(): Promise<void> {
    const host = this.current;
    const botId = this.botId;
    if (!host || !botId) return;
    const read = await host.conn.call<RemoteChat>("chat.read", { botId, limit: 60 });
    if (!read.ok || this.current !== host || this.botId !== botId) return;
    this.chat = read.result;
    this.render();
  }

  selectHost(hostId: string): void {
    if (this.hostId === hostId) return;
    this.saveDraft();
    this.hostId = hostId;
    this.botId = null;
    this.chat = null;
    this.focus = null;
    this.render();
    const host = this.current;
    if (host && !host.loaded) void this.loadHost(host);
  }

  openChat(botId: string, focus: string | null = null): void {
    this.saveDraft();
    this.botId = botId;
    this.focus = focus;
    this.tab = "chat";
    if (this.chat?.botId !== botId) this.chat = null;
    const host = this.current;
    this.composer.value = host ? this.deps.store.draft(host.pairing.hostId, botId) : "";
    this.render();
    void this.readChat();
  }

  private saveDraft(): void {
    const host = this.current;
    if (host && this.botId) this.deps.store.setDraft(host.pairing.hostId, this.botId, this.composer.value);
  }

  async sendMessage(): Promise<void> {
    const host = this.current;
    const botId = this.botId;
    const text = this.composer.value.trim();
    if (!host || !botId || !text) return;
    this.saveDraft();
    if (host.state !== "live") { this.notice = T.offlineDraft; this.render(); return; }
    const key = actionKey();
    this.deps.store.addUnconfirmed({ key, hostId: host.pairing.hostId, botId, op: "chat.send", text, at: (this.deps.now ?? Date.now)() });
    this.composer.value = "";
    this.deps.store.setDraft(host.pairing.hostId, botId, "");
    this.render();
    await this.run(host, key, () => host.conn.call<Receipt>("chat.send", { botId, text, key }));
  }

  /** Runs an action's call, marked in flight meanwhile, and settles it by its answer. */
  private async run(host: HostState, key: string, call: () => Promise<CallResult<Receipt>>): Promise<void> {
    this.inFlight.add(key);
    try { await this.settleAction(host, key, await call()); } finally { this.inFlight.delete(key); }
  }

  async choose(line: RemoteLine, index: number): Promise<void> {
    await this.decide(line, "chat.choose", { index });
  }

  async answer(line: RemoteLine): Promise<void> {
    const picks = this.picks.get(this.lineKey(line.id)) ?? [];
    if (!line.questions || picks.length !== line.questions.length || picks.some((pick) => pick < 0)) return;
    await this.decide(line, "chat.answer", { picks });
  }

  private async decide(line: RemoteLine, op: "chat.choose" | "chat.answer", args: Record<string, unknown>): Promise<void> {
    const host = this.current;
    const botId = this.botId;
    if (!host || !botId) return;
    if (host.state !== "live") { this.notice = T.offlineDraft; this.render(); return; }
    const lineKey = `${host.pairing.hostId}/${botId}/${line.id}`;
    // One decision per line from this tab (a double tap does nothing), and none while one is unconfirmed.
    if (this.deciding.has(lineKey) || this.deps.store.unconfirmed().some((x) => x.hostId === host.pairing.hostId && x.botId === botId && x.messageId === line.id)) return;
    this.deciding.add(lineKey);
    const key = actionKey();
    this.deps.store.addUnconfirmed({ key, hostId: host.pairing.hostId, botId, op, text: line.text.slice(0, 80), at: (this.deps.now ?? Date.now)(), messageId: line.id });
    this.render();
    try {
      await this.run(host, key, () => host.conn.call<Receipt>(op, { botId, messageId: line.id, key, ...args }));
    } finally {
      this.deciding.delete(lineKey);
      this.picks.delete(lineKey);
      this.render();
    }
  }

  /** A line's key in this page: host, bot and message (picks and decisions never mix across hosts or bots). */
  private lineKey(messageId: string): string { return `${this.hostId ?? ""}/${this.botId ?? ""}/${messageId}`; }

  /** A message whose receipt the host did not know, sent again under its own key (the host does it at most once). */
  async resendSame(host: HostState, item: Unconfirmed): Promise<void> {
    if (item.op !== "chat.send" || host.state !== "live" || this.inFlight.has(item.key)) return;
    await this.run(host, item.key, () => host.conn.call<Receipt>("chat.send", { botId: item.botId, text: item.text, key: item.key }));
  }

  /** Stops tracking an unconfirmed action (nothing is sent; its words are not put back). */
  async forget(item: Unconfirmed): Promise<void> {
    if (this.inFlight.has(item.key)) return;
    await this.deps.store.settle(item.key);
    this.notice = T.forgotten;
    this.render();
  }

  private async settleAction(host: HostState, key: string, result: CallResult<Receipt>): Promise<void> {
    const store = this.deps.store;
    if (result.ok) {
      const receipt = result.result;
      if (receipt.state === "done") await store.settle(key);
      else if (receipt.state === "failed") { if (await store.settle(key, (item) => this.restore(item))) this.notice = `${T.failed}: ${errorText(receipt.error)}`; }
      else if (receipt.state === "unknown") await store.markUnknown(key);
      // pending: kept, its receipt is checked later.
    } else if (result.error.code === "unconfirmed" || result.error.code === "timeout" || result.error.code === "busy") {
      // `busy`: the host turned the call away before its gateway, but the same key may be out from another tab: kept
      // unconfirmed and checked by receipt, never taken as "not sent".
      this.notice = T.unconfirmed;
    } else {
      // A definite refusal, or not sent at all (offline before sending): nothing happened; a message's words go back.
      const error = result.error;
      if (await store.settle(key, (item) => this.restore(item))) this.notice = error.code === "offline" ? T.offlineDraft : errorText(error);
    }
    this.render();
    if (host.pairing.hostId === this.hostId) this.scheduleRead();
  }

  /** A message that did not go: its words back into the draft (the composer when that chat is open). */
  private restore(item: Unconfirmed): void {
    if (item.op !== "chat.send") return;
    const draft = this.deps.store.draft(item.hostId, item.botId);
    // Already back (another tab of a browser without Web Locks settled the same action too): not a second copy.
    if (draft === item.text || draft.startsWith(`${item.text}\n`)) return;
    const text = draft ? `${item.text}\n${draft}` : item.text;
    this.deps.store.setDraft(item.hostId, item.botId, text);
    if (this.current?.pairing.hostId === item.hostId && this.botId === item.botId) this.composer.value = text;
  }

  /**
   * After a reconnect (or on the check button): asks the host what became of each unconfirmed action of this host, one
   * check at a time, skipping actions whose call is still out from this tab. Never sends an action again. `unknown`
   * keeps the action unconfirmed (it may still be on its way).
   */
  async checkReceipts(host: HostState): Promise<void> {
    const hostId = host.pairing.hostId;
    if (this.checking.has(hostId)) return;
    this.checking.add(hostId);
    let unknown = false;
    try {
      for (const item of this.deps.store.unconfirmed().filter((x) => x.hostId === hostId && !this.inFlight.has(x.key))) {
        const answer = await host.conn.call<Receipt>("receipt", { key: item.key });
        if (!answer.ok || this.inFlight.has(item.key)) continue;
        const state = answer.result.state;
        const error = answer.result.error;
        if (state === "done") await this.deps.store.settle(item.key);
        else if (state === "failed") { if (await this.deps.store.settle(item.key, (taken) => this.restore(taken))) this.notice = `${T.failed}: ${errorText(error)}`; }
        else if (state === "unknown") { await this.deps.store.markUnknown(item.key); unknown = true; }
      }
    } finally {
      this.checking.delete(hostId);
    }
    if (unknown) this.notice = T.unknownReceipt;
    this.render();
  }

  async pairNow(name: string): Promise<void> {
    if (!this.pairLink || this.pairBusy) return;
    this.pairBusy = true;
    this.render();
    try {
      const pairing = await this.deps.pair(this.deps.url, this.pairLink, name);
      this.deps.store.savePairing(pairing);
      this.pairLink = null;
      this.addHost(pairing);
      this.hostId = pairing.hostId;
      this.notice = null;
    } catch (error) {
      this.notice = error instanceof Error ? error.message : String(error);
    } finally {
      this.pairBusy = false;
      this.render();
    }
  }

  removeHost(hostId: string): void {
    this.hosts.get(hostId)?.conn.stop();
    this.hosts.delete(hostId);
    this.deps.store.removePairing(hostId);
    if (this.hostId === hostId) { this.hostId = this.hosts.keys().next().value ?? null; this.botId = null; this.chat = null; }
    this.render();
  }

  // ----------------------------------------------------------------------------------------------
  // Rendering

  render(): void {
    const hadFocus = document.activeElement === this.composer;
    const host = this.current;
    this.root.replaceChildren(h("div", { class: `app tab-${this.tab}` },
      this.header(host),
      h("nav", { class: "side", "aria-label": T.hosts }, this.hostList(), host ? this.botList(host) : null),
      h("main", { class: "main" },
        this.pairLink ? this.pairCard() : null,
        this.notice ? h("div", { class: "notice", role: "status", onclick: () => { this.notice = null; this.render(); } }, this.notice) : null,
        this.unconfirmedBar(host),
        !this.hosts.size && !this.pairLink ? h("p", { class: "empty" }, T.noHosts) : null,
        host ? h("section", { class: "pane pane-waiting" }, this.waitingView(host)) : null,
        host ? h("section", { class: "pane pane-chat" }, this.chatView(host)) : null,
        host ? h("section", { class: "pane pane-progress" }, this.progressView(host)) : null),
      h("nav", { class: "tabs", "aria-label": "tabs" }, ...(["waiting", "chat", "progress"] as Tab[]).map((tab) => {
        const count = tab === "waiting" && host ? host.waiting.length : 0;
        return h("button", { class: `tab${this.tab === tab ? " on" : ""}`, title: T[tab], "aria-label": T[tab], onclick: () => { this.tab = tab; this.render(); } },
          svg(ICON[tab], T[tab]), h("span", { class: "tab-label" }, T[tab]), count ? h("span", { class: "badge" }, String(count)) : null);
      }))));
    if (hadFocus) this.composer.focus();
    if (this.focus) {
      const focus = this.focus;
      const target = [...this.root.querySelectorAll<HTMLElement>("[data-line]")].find((el) => el.dataset.line === focus);
      if (target) { target.scrollIntoView?.({ block: "center" }); target.classList.add("flash"); this.focus = null; }
    }
  }

  private dot(state: ConnState): HTMLElement { return h("span", { class: `dot ${state}`, title: T[state], "aria-label": T[state] }); }

  private header(host: HostState | null): HTMLElement {
    return h("header", { class: "top" },
      svg(ICON.host, T.hosts),
      h("span", { class: "host-name" }, host ? host.pairing.hostName : "Botling"),
      host ? this.dot(host.state) : null,
      host ? h("span", { class: "conn-label" }, T[host.state]) : null,
      host && this.botId ? h("span", { class: "crumb" }, `› ${host.bots.find((bot) => bot.id === this.botId)?.name ?? ""}`) : null);
  }

  private hostList(): HTMLElement {
    return h("div", { class: "hosts" }, ...[...this.hosts.values()].map((host) =>
      h("button", { class: `host${host.pairing.hostId === this.hostId ? " on" : ""}`, onclick: () => this.selectHost(host.pairing.hostId), title: T[host.state] },
        this.dot(host.state), h("span", {}, host.pairing.hostName),
        host.waiting.length ? h("span", { class: "badge" }, String(host.waiting.length)) : null)));
  }

  private botList(host: HostState): HTMLElement {
    return h("div", { class: "bots" }, ...host.bots.map((bot) => {
      const waiting = host.waiting.filter((item) => item.botId === bot.id).length;
      return h("button", { class: `bot${bot.id === this.botId ? " on" : ""}`, onclick: () => this.openChat(bot.id) },
        h("span", { class: "avatar" }, bot.avatar || "🤖"),
        h("span", { class: "bot-name" }, bot.name),
        bot.working ? h("span", { class: "dot working", title: T.working }) : null,
        waiting ? h("span", { class: "badge" }, String(waiting)) : null);
    }));
  }

  private waitingView(host: HostState): Node[] {
    if (!host.waiting.length) return [h("p", { class: "empty" }, T.nothingWaiting)];
    return host.waiting.map((item) => {
      const bot = host.bots.find((b) => b.id === item.botId);
      return h("button", { class: "waiting-item", onclick: () => this.openChat(item.botId, item.messageId) },
        h("span", { class: "avatar" }, bot?.avatar ?? "🤖"),
        h("span", { class: "waiting-body" }, h("span", { class: "waiting-bot" }, bot?.name ?? item.botId), h("span", { class: "waiting-text" }, item.text)));
    });
  }

  private chatView(host: HostState): Node[] {
    if (!this.botId) return [h("p", { class: "empty" }, T.pickBot), h("div", { class: "pick" }, this.botList(host))];
    const chat = this.chat?.botId === this.botId ? this.chat : null;
    const lines = chat ? chat.lines.map((line) => this.lineView(line)) : [];
    const running = chat?.running ? h("div", { class: "running" }, h("span", { class: "dot working" }), `${T.running}${chat.running.steps.length ? ` · ${chat.running.steps.at(-1)}` : ""}`) : null;
    const offline = host.state !== "live";
    return [
      h("div", { class: "lines" }, chat?.more ? h("p", { class: "more" }, T.more) : null, ...lines, running),
      h("div", { class: `composer${offline ? " offline" : ""}` }, this.composer,
        h("button", { class: "send", title: T.send, "aria-label": T.send, onclick: () => { void this.sendMessage(); } }, svg(ICON.send, T.send))),
    ];
  }

  private lineView(line: RemoteLine): HTMLElement {
    const body: Child[] = [h("div", { class: "text" }, line.text), line.cut ? h("div", { class: "cut" }, T.cut) : null];
    if (line.elsewhere) body.push(h("div", { class: "elsewhere" }, T.answerElsewhere));
    if (line.choices) {
      body.push(h("div", { class: "choices" }, ...line.choices.map((choice, index) =>
        h("button", { class: `choice${line.chosen === index ? " chosen" : ""}${choice.recommended ? " rec" : ""}`, disabled: !line.answerable, onclick: () => { void this.choose(line, index); } },
          choice.label, choice.detail ? h("span", { class: "detail" }, choice.detail) : null))));
    }
    if (line.questions) {
      const pickKey = this.lineKey(line.id);
      const picks = this.picks.get(pickKey) ?? line.questions.map(() => -1);
      body.push(h("div", { class: "questions" }, ...line.questions.map((question, qi) => h("div", { class: "question" },
        h("div", { class: "q" }, question.question),
        h("div", { class: "choices" }, ...question.options.map((option, oi) => {
          const on = line.answerable ? picks[qi] === oi : line.picked?.[qi] === oi;
          return h("button", { class: `choice${on ? " chosen" : ""}`, disabled: !line.answerable, onclick: () => { picks[qi] = oi; this.picks.set(pickKey, picks); this.render(); } }, option.label);
        })))),
      line.answerable ? h("button", { class: "answer", disabled: picks.some((pick) => pick < 0), onclick: () => { void this.answer(line); } }, T.sendAnswer) : null));
    }
    if ((line.choices || line.questions) && !line.answerable && !line.elsewhere) body.push(h("div", { class: "answered" }, T.answered));
    return h("div", { class: `line ${line.role}${line.state === "streaming" ? " streaming" : ""}`, "data-line": line.id }, ...body);
  }

  private progressView(host: HostState): Node[] {
    if (!host.bots.length) return [h("p", { class: "empty" }, T.idle)];
    return host.bots.map((bot) => h("div", { class: "progress-bot" },
      h("button", { class: "progress-head", onclick: () => this.openChat(bot.id) },
        h("span", { class: "avatar" }, bot.avatar || "🤖"), h("span", { class: "bot-name" }, bot.name),
        h("span", { class: `dot ${bot.working ? "working" : "idle"}`, title: bot.working ? T.working : T.idle })),
      bot.doing ? h("div", { class: "doing" }, bot.doing) : null,
      bot.problem ? h("div", { class: "problem" }, bot.problem) : null,
      bot.workers.length ? h("ul", { class: "workers" }, ...bot.workers.map((worker) =>
        h("li", { class: `worker ${worker.status}` }, h("span", { class: `dot ${worker.status}` }), h("span", {}, worker.title), worker.waiting ? h("span", { class: "detail" }, worker.waiting) : null))) : null));
  }

  private unconfirmedBar(host: HostState | null): HTMLElement | null {
    if (!host) return null;
    const items = this.deps.store.unconfirmed().filter((item) => item.hostId === host.pairing.hostId);
    if (!items.length) return null;
    const live = host.state === "live";
    return h("div", { class: "unconfirmed" }, ...items.map((item) => {
      const busy = this.inFlight.has(item.key);
      return h("div", { class: `unconfirmed-item${item.unknown ? " unknown" : ""}` },
        h("span", {}, `${item.unknown ? T.unknownReceipt : T.unconfirmed}: ${item.text.slice(0, 60)}`),
        h("button", { class: "check", disabled: !live || busy || this.checking.has(host.pairing.hostId), onclick: () => { void this.checkReceipts(host); } }, T.check),
        item.unknown && item.op === "chat.send" ? h("button", { class: "check", disabled: !live || busy, onclick: () => { void this.resendSame(host, item); } }, T.resendSame) : null,
        item.unknown ? h("button", { class: "check", disabled: busy, onclick: () => { void this.forget(item); } }, T.forget) : null);
    }));
  }

  private pairCard(): HTMLElement {
    const name = h("input", { class: "pair-name", value: zh ? "我的手機" : "My phone", maxlength: "60", "aria-label": T.deviceName });
    return h("div", { class: "pair-card" },
      h("div", { class: "pair-title" }, `${T.pairTitle}: ${this.pairLink!.hostName}`),
      name,
      h("button", { class: "pair-btn", disabled: this.pairBusy, onclick: () => { void this.pairNow(name.value); } }, this.pairBusy ? T.pairing : T.pairBtn));
  }
}
