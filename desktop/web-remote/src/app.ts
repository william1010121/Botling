// Remote v1 page (docs/remote-v1.md): one responsive page for a phone (390 px: Waiting / Chat / Progress tabs, a host
// switcher on top) and a second computer (≥ 900 px: hosts and bots on the left, the chat on the right, the source host
// and its connection state above it). It talks only to the hosts it is paired with, through the relay that serves it.
//
// The page is built once and updated in place: the pairing name field and the panes are never replaced, and a chat's
// composer stays the same element while that chat is open, so a background update never takes the focus or breaks an
// IME composition. Each chat (host + bot) gets its own composer: switching chats retires the old one first (its draft
// saved, its late events ignored: they never write another chat's draft or send), and words coming back from an action
// go only to their own chat. While composing, Send and Ctrl/Cmd+Enter send nothing and say to finish the composition
// first (the IME keeps its Enter). Only the visible pane is redrawn, and a chat's lines are rebuilt only where they
// changed. A chat opens at its newest line; reading older lines keeps the line in view where it was; a jump to a waiting
// question stays put (one not among the lines shown is said, and the chat goes to its newest line). Bot lists are read
// one at a time per host; a chat is read at once when opened, and in the background (change notices) at most once a
// second, notices meanwhile merged, nothing left waiting once the chat is left; an answer for a chat no longer shown is
// dropped. Waiting questions of every host are on the Waiting tab; a tap opens the right host's chat at the question; an
// approval is marked for the computer. On a phone the page follows the visual viewport (the soft keyboard).
//
// Catching up without notices: the host agent sends change notices only for the few bots it follows (8 for all devices
// together; a bot never opened or pushed out by others gets none), so while the page is visible two kinds of deadline
// run, each on its own: per live host, its bot list (waiting questions, progress) is read again `syncMs` (30 s) after
// that host's last successful list read (a notice's read counts); and the open chat is read again `syncMs` after its
// own last successful read, whatever the list or other bots' notices do (another bot's notices never put it off). A
// failed read is tried again after 5 s, 10 s, 20 s, … up to `syncMs` (no busy loop). A deadline never asks a read that
// is still out, and an answer for a chat or host no longer shown sets no deadline. None while the page is hidden, the
// host not live, the chat left or the host removed; coming back to the front reads each live host and the open chat at
// once (one read however many events fire), and a reconnect catches up by its own `null` notice.
//
// Sending: offline, nothing is sent and the words stay as a draft. Every action carries a fresh random key; one that was
// out when the connection dropped is shown "unconfirmed" and checked by its receipt once the host is back; the page never
// sends an action again by itself (decisions included). A receipt the host does not know (`unknown`) is never taken as
// "not delivered": the action stays unconfirmed; the user may check again, send a message again under the same key (the
// host does it at most once), or stop tracking it. Only a definite outcome (done, failed, refused) settles an action.
import type { CallResult, ConnState, HostConnection, HostConnectionOptions, Pairing, PairLink } from "./client";
import { actionKey, parsePairLink } from "./client";
import { face, inline } from "./face";
import type { PageStore, Unconfirmed } from "./store";

// The host's views (copies of desktop/src/remote/wire.ts's, kept here so the page bundles nothing of the desktop app).
export interface RemoteWorker { id: string; title: string; status: string; startedAt: number; endedAt: number | null; waiting: string | null }
export interface RemoteBot { id: string; name: string; role: string; avatar: string; parent: string | null; phase: string; working: boolean; unread: number; approvals?: number; problem: string | null; job: string | null; doing: string | null; workers: RemoteWorker[] }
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
  /** Asks the user to confirm (removing a host); `window.confirm` in the page. */
  confirm?: (text: string) => boolean;
  /** Least time between two bot list reads of one host (ms; default 1 000). */
  listGapMs?: number;
  /** Least time between two background reads of one chat (ms; default 1 000). */
  readGapMs?: number;
  /**
   * A live host's bot list is read again this long after its last successful list read, and the open chat this long
   * after its own last successful read (ms; default 30 000). Failed reads are tried again sooner (from 5 s, doubling).
   */
  syncMs?: number;
  /** Whether the page is in front (default: `document.visibilityState` is not "hidden"). */
  visible?: () => boolean;
  /** The visual viewport to follow (default `window.visualViewport`; null: none) and the frame scheduler. */
  viewport?: ViewportLike | null;
  frame?: (run: () => void) => void;
}

/** What the page reads of `window.visualViewport`. */
export interface ViewportLike { height: number; offsetTop: number; scale: number; addEventListener(type: "resize" | "scroll", listener: () => void): void }

/** One chat's composer: its own textarea, retired (`live` false) when another chat is opened. */
interface Composer { el: HTMLTextAreaElement; hostId: string; botId: string; live: boolean; composing: boolean; restores: string[] }
interface ReadState { running: boolean; again: boolean; urgent: boolean; at: number; timer: ReturnType<typeof setTimeout> | null; wake: (() => void) | null }

/** The composer grows with its words up to this height (px), then scrolls. */
const COMPOSER_MAX = 160;
/** Within this of the bottom (px), the chat follows new lines and the keyboard. */
const NEAR_BOTTOM = 48;
/** How long after a live host's last bot list read (or the open chat's last read) it is read again without a notice (ms). */
const SYNC_MS = 30_000;
/** After a failed catch-up read: tried again this long after, doubling each time, never more than the sync time (ms). */
const SYNC_RETRY_MS = 5_000;

interface HostState { pairing: Pairing; conn: HostConnection; state: ConnState; bots: RemoteBot[]; waiting: RemoteWaiting[]; loaded: boolean; cut?: boolean }
type Tab = "waiting" | "chat" | "progress";

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
const T = zh ? {
  waiting: "待回答", chat: "對話", progress: "進度", live: "已連線", connecting: "連線中", offline: "離線", revoked: "已撤銷",
  nothingWaiting: "沒有等你回答的事", pickBot: "選一個 bot", send: "送出", placeholder: "輸入訊息…", answerElsewhere: "請在電腦上回答",
  offlineDraft: "目前離線，沒有送出；已存成草稿", unconfirmed: "已送出、尚未確認", checking: "查回執中…", notDelivered: "沒有送達，文字留在草稿",
  answered: "已回答", pairTitle: "與這台主機配對", deviceName: "裝置名稱", pairBtn: "配對", pairing: "配對中…", noHosts: "還沒有配對的主機。在主機上執行 pair，把它給的連結貼到上面。加到主畫面的 Botling 和 Safari 不共用配對，要各自配對一次。",
  pairNew: "配對一台主機", pastePlaceholder: "貼上配對連結", badLink: "這不是配對連結；請貼上主機 pair 給的整個連結", addHost: "加入主機", listFailed: "讀不到 bot 清單", listCut: "清單太長，部分 worker 或待回答項目只在電腦上看得到",
  working: "工作中", idle: "閒置", workers: "workers", sendAnswer: "送出回答", hosts: "主機", cut: "（內容過長，已截斷）", more: "較早的訊息請在電腦上看",
  removeHost: "移除", failed: "沒有完成", running: "執行中", check: "查回執",
  unknownReceipt: "主機還沒有這個動作的紀錄；仍未確認，不會自動重送", resendSame: "以同一請求再送", forget: "不再追蹤",
  answeredElsewhere: "這題已在電腦或其他裝置回答，畫面已更新", notAnswerable: "這題請在電腦上處理", notFound: "找不到這個 bot 或這一題",
  revokedShort: "此裝置已被撤銷", forgotten: "已不再追蹤；若對話裡沒有出現，可重新輸入",
  back: "返回 bot 清單", olderTarget: "這題在較早的訊息裡，這裡只看得到最近幾十行；請在電腦上回答", approvals: "個工具批准，請在電腦上處理",
  onComputer: "請在電腦上處理", finishIme: "正在選字：請先完成選字再送出",
  removeAsk: (name: string, drafts: number, pending: number) => `從這台裝置移除「${name}」？會一併刪除這台裝置上該主機的 ${drafts} 份草稿與 ${pending} 筆未確認動作。主機那邊的配對要在主機上撤銷。`,
} : {
  waiting: "Waiting", chat: "Chat", progress: "Progress", live: "Connected", connecting: "Connecting", offline: "Offline", revoked: "Revoked",
  nothingWaiting: "Nothing is waiting on you", pickBot: "Pick a bot", send: "Send", placeholder: "Message…", answerElsewhere: "Answer this on the computer",
  offlineDraft: "Offline: nothing was sent; kept as a draft", unconfirmed: "Sent, not confirmed yet", checking: "Checking its receipt…", notDelivered: "Not delivered; the words are back in the draft",
  answered: "Answered", pairTitle: "Pair with this host", deviceName: "Device name", pairBtn: "Pair", pairing: "Pairing…", noHosts: "No paired hosts yet. Run pair on a host and paste the link it gives above. A Home Screen Botling keeps its own pairings, apart from Safari: pair each once.",
  pairNew: "Pair a host", pastePlaceholder: "Paste the pairing link", badLink: "Not a pairing link; paste the whole link pair printed on the host", addHost: "Add a host", listFailed: "Could not read the bot list", listCut: "The list is long: some workers or waiting items show only on the computer",
  working: "Working", idle: "Idle", workers: "workers", sendAnswer: "Send answer", hosts: "Hosts", cut: "(too long; cut here)", more: "Older lines are on the computer",
  removeHost: "Remove", failed: "Not done", running: "Running", check: "Check",
  unknownReceipt: "The host has no record of it yet; still unconfirmed, never resent on its own", resendSame: "Send again (same request)", forget: "Stop tracking",
  answeredElsewhere: "Already answered on the computer or another device; updated", notAnswerable: "Handle this one on the computer", notFound: "That bot or question is not there",
  revokedShort: "This device was revoked", forgotten: "No longer tracked; if it is not in the chat, type it again",
  back: "Back to bots", olderTarget: "This question is further back than the lines shown here; answer it on the computer", approvals: "tool approvals: handle them on the computer",
  onComputer: "Handle this on the computer", finishIme: "Still composing: pick the characters first, then send",
  removeAsk: (name: string, drafts: number, pending: number) => `Remove "${name}" from this device? Its ${drafts} draft(s) and ${pending} unconfirmed action(s) on this device go too. Revoke the pairing on the host itself.`,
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
  back: "M15 5l-7 7 7 7",
  remove: "M6 6l12 12M18 6 6 18",
  add: "M12 5v14M5 12h14",
  lock: "M7 11V8a5 5 0 0 1 10 0v3M5 11h14v9H5z",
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
  /** A message for the user: about one host (shown only with it) or the page (`hostId` null). */
  notice: { text: string; hostId: string | null } | null = null;
  pairLink: PairLink | null = null;
  pairBusy = false;
  /** The pairing card is open for another host (with no host paired it is always there). */
  adding = false;
  private readonly picks = new Map<string, number[]>();
  /** Action keys whose call is still out from this tab (their receipts are not asked meanwhile). */
  private readonly inFlight = new Set<string>();
  /** Hosts whose receipts are being checked now (one check at a time per host). */
  private readonly checking = new Set<string>();
  /** Lines (host/bot/message) with a decision on its way from this tab. */
  private readonly deciding = new Set<string>();
  /** Reads in progress: bot lists per host, chats per host/bot (one each, plus at most one more asked meanwhile). */
  private readonly lists = new Map<string, { running: boolean; again: boolean; at: number; fails: number }>();
  private readonly reads = new Map<string, ReadState>();
  /** Per host: the bot list's catch-up read without notices (armed only while the page is visible and the host live). */
  private readonly syncTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The open chat's own catch-up: its host/bot, the timer, and failed reads in a row (for the backoff). */
  private chatSync: { key: string; timer: ReturnType<typeof setTimeout>; fails: number } | null = null;
  /** The open chat's composer (null: no chat open). */
  private composer: Composer | null = null;
  /** The chat (host/bot) whose lines are on screen, to tell a first draw (open at the newest line) from an update. */
  private shownChat: string | null = null;
  /** The lines drawn for the shown chat, by id, with what they were drawn from (unchanged lines are not rebuilt). */
  private readonly drawn = new Map<string, { sig: string; el: HTMLElement }>();
  private viewportQueued = false;
  private readonly pairName: HTMLInputElement;
  /** A pairing link pasted by hand: a Home Screen app has no address bar to open one (and keeps its own storage). */
  private readonly pairPaste: HTMLInputElement;
  private readonly pairCard: { card: HTMLElement; title: HTMLElement; button: HTMLButtonElement };
  private readonly el: {
    app: HTMLElement; header: HTMLElement; side: HTMLElement; main: HTMLElement; tabs: HTMLElement;
    pair: HTMLElement; notice: HTMLElement; unconfirmed: HTMLElement; empty: HTMLElement;
    panes: Record<Tab, HTMLElement>; chatHead: HTMLElement; pick: HTMLElement; lines: HTMLElement; composerBox: HTMLElement;
  };

  constructor(private readonly root: HTMLElement, private readonly deps: AppDeps) {
    this.pairName = h("input", { class: "pair-name", value: zh ? "我的手機" : "My phone", maxlength: "60", "aria-label": T.deviceName });
    this.pairPaste = h("input", { class: "pair-paste", type: "url", placeholder: T.pastePlaceholder, "aria-label": T.pastePlaceholder, autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
    const pairTitle = h("div", { class: "pair-title" });
    const pairButton = h("button", { class: "pair-btn", onclick: () => { void this.pairNow(this.pairName.value); } });
    // Built once: the fields are the same elements every time (typing in them is never cut by an update).
    this.pairCard = { card: h("div", { class: "pair-card" }, pairTitle, this.pairPaste, this.pairName, pairButton), title: pairTitle, button: pairButton };
    const send = h("button", { class: "send", title: T.send, "aria-label": T.send, onclick: () => { void this.sendMessage(); } }, svg(ICON.send, T.send));
    // A tap on Send does not take the focus from the composer (the keyboard stays up, the composition is not cut).
    send.addEventListener("pointerdown", (event) => event.preventDefault());
    const slot = (name: string) => h("div", { class: `slot ${name}` });
    const panes = { waiting: h("section", { class: "pane pane-waiting" }), chat: h("section", { class: "pane pane-chat" }), progress: h("section", { class: "pane pane-progress" }) };
    const chatHead = h("div", { class: "chat-head" });
    const pick = h("div", { class: "pick" });
    const lines = h("div", { class: "lines" });
    const composerBox = h("div", { class: "composer" }, send);
    panes.chat.append(chatHead, pick, lines, composerBox);
    const pair = slot("pair-slot"), notice = slot("notice-slot"), unconfirmed = slot("unconfirmed-slot"), empty = slot("empty-slot");
    const main = h("main", { class: "main" }, pair, notice, unconfirmed, empty, panes.waiting, panes.chat, panes.progress);
    const header = h("header", { class: "top" });
    const side = h("nav", { class: "side", "aria-label": T.hosts });
    const tabs = h("nav", { class: "tabs", "aria-label": "tabs" });
    const app = h("div", { class: "app tab-waiting" }, header, side, main, tabs);
    this.el = { app, header, side, main, tabs, pair, notice, unconfirmed, empty, panes, chatHead, pick, lines, composerBox };
    root.replaceChildren(app);
    const fragment = deps.takeFragment();
    this.pairLink = parsePairLink(fragment);
    // Kept in the (hidden) paste field: if this pairing fails, trying again needs no new link.
    if (this.pairLink) this.pairPaste.value = fragment;
    for (const pairing of deps.store.pairings()) this.addHost(pairing);
    this.hostId = this.hosts.keys().next().value ?? null;
    this.render();
    const viewport = deps.viewport !== undefined ? deps.viewport : typeof window !== "undefined" ? window.visualViewport ?? null : null;
    if (viewport) {
      const changed = () => this.viewportChanged(viewport);
      viewport.addEventListener("resize", changed);
      viewport.addEventListener("scroll", changed);
      this.followViewport(viewport);
    }
  }

  /** The visual viewport moved or resized (the soft keyboard): followed once per frame. */
  private viewportChanged(viewport: ViewportLike): void {
    if (this.viewportQueued) return;
    this.viewportQueued = true;
    const frame = this.deps.frame ?? ((run: () => void) => { requestAnimationFrame(() => run()); });
    frame(() => { this.viewportQueued = false; this.followViewport(viewport); });
  }

  /**
   * The page takes the visual viewport's height and offset (above the keyboard, where the browser scrolled it), only at
   * scale 1 (zoomed in, the layout is left alone). A chat read at its bottom stays at its bottom.
   */
  private followViewport(viewport: ViewportLike): void {
    const style = this.el.app.style;
    if (viewport.scale !== 1) { style.removeProperty("--vv-height"); style.removeProperty("--vv-top"); return; }
    const follow = this.nearBottom();
    style.setProperty("--vv-height", `${Math.round(viewport.height)}px`);
    style.setProperty("--vv-top", `${Math.round(viewport.offsetTop)}px`);
    if (follow) this.el.main.scrollTop = this.el.main.scrollHeight;
  }

  private nearBottom(): boolean {
    const main = this.el.main;
    return main.scrollHeight - main.scrollTop - main.clientHeight < NEAR_BOTTOM;
  }

  private addHost(pairing: Pairing): void {
    this.hosts.get(pairing.hostId)?.conn.stop();
    this.disarmSync(pairing.hostId);
    const host: HostState = { pairing, state: "connecting", bots: [], waiting: [], loaded: false, conn: null as unknown as HostConnection };
    host.conn = this.deps.connect(pairing, {
      url: this.deps.url,
      onState: (state) => {
        host.state = state;
        if (state === "revoked") this.say(`${pairing.hostName}: ${T.revoked}`, null);
        if (state === "live") this.armSync(host);
        else if (this.hosts.get(pairing.hostId) === host) { this.disarmSync(pairing.hostId); this.disarmChat(pairing.hostId); }
        this.render();
      },
      onChanged: (bots) => this.onChanged(host, bots),
    });
    this.hosts.set(pairing.hostId, host);
    host.conn.start();
  }

  /**
   * The page came back to the front or the network returned: each connection is checked, and each live host read at
   * once (bot list, and the open chat of the host shown). Several events at once read once: a read still out is not
   * asked again.
   */
  resume(): void {
    for (const host of this.hosts.values()) {
      host.conn.resume();
      this.syncHost(host, true);
    }
  }

  /** The page went to the background: no catch-up reads until it is back (`resume`). */
  pause(): void {
    for (const hostId of [...this.syncTimers.keys()]) this.disarmSync(hostId);
    this.disarmChat();
  }

  private visible(): boolean {
    return this.deps.visible ? this.deps.visible() : typeof document === "undefined" || document.visibilityState !== "hidden";
  }

  /**
   * Reads a live host's bot list now (and, `chatToo`, its open chat if it is the host shown); a read still out is not
   * asked again.
   */
  private syncHost(host: HostState, chatToo: boolean): void {
    const hostId = host.pairing.hostId;
    if (this.hosts.get(hostId) !== host || host.state !== "live" || !this.visible()) return;
    if (!this.lists.get(hostId)?.running) void this.loadHost(host);
    if (chatToo && this.current === host && this.botId && !this.reads.get(`${hostId}/${this.botId}`)?.running) void this.readChat();
  }

  /** How long until the next catch-up: the sync time after a success, a doubling retry (up to it) after failures. */
  private syncDelay(fails: number): number {
    const full = this.deps.syncMs ?? SYNC_MS;
    return fails > 0 ? Math.min(full, SYNC_RETRY_MS * 2 ** Math.min(fails - 1, 10)) : full;
  }

  /** (Re)starts a host's bot list timer from now, only while the page is visible and the host live. */
  private armSync(host: HostState): void {
    const hostId = host.pairing.hostId;
    if (this.hosts.get(hostId) !== host) return;
    this.disarmSync(hostId);
    if (host.state !== "live" || !this.visible()) return;
    this.syncTimers.set(hostId, setTimeout(() => {
      this.syncTimers.delete(hostId);
      this.syncHost(host, false);
    }, this.syncDelay(this.lists.get(hostId)?.fails ?? 0)));
  }

  /**
   * (Re)starts the open chat's own timer after a read of it (`ok`: it succeeded), only while that chat is still the one
   * shown, its host live and the page visible. Only this chat's reads move it.
   */
  private armChat(host: HostState, botId: string, ok: boolean): void {
    const key = `${host.pairing.hostId}/${botId}`;
    const fails = ok ? 0 : (this.chatSync?.key === key ? this.chatSync.fails : 0) + 1;
    this.disarmChat();
    if (!this.showing(host, botId) || host.state !== "live" || !this.visible()) return;
    const timer = setTimeout(() => {
      if (this.chatSync?.timer !== timer) return;
      // Kept (with its failures) until the read's answer arms it again; a read still out answers for it.
      if (this.showing(host, botId) && host.state === "live" && this.visible() && !this.reads.get(key)?.running) void this.readChat();
    }, this.syncDelay(fails));
    this.chatSync = { key, timer, fails };
  }

  /** Stops the open chat's timer (any, or only if it is one of this host's chats). */
  private disarmChat(hostId?: string): void {
    if (!this.chatSync || (hostId !== undefined && !this.chatSync.key.startsWith(`${hostId}/`))) return;
    clearTimeout(this.chatSync.timer);
    this.chatSync = null;
  }

  private disarmSync(hostId: string): void {
    const timer = this.syncTimers.get(hostId);
    if (timer) clearTimeout(timer);
    this.syncTimers.delete(hostId);
  }

  get current(): HostState | null { return this.hostId ? this.hosts.get(this.hostId) ?? null : null; }

  private say(text: string, hostId: string | null): void { this.notice = { text, hostId }; }

  private onChanged(host: HostState, bots: string[] | null): void {
    // Catch up by reading (after a reconnect `bots` is null): never by replaying anything. The bot list carries the
    // waiting questions and progress, so it is read on every change, the open chat when it is among the changed.
    void this.loadHost(host);
    if (bots === null) void this.checkReceipts(host);
    if (host.pairing.hostId === this.hostId && this.botId && (bots === null || bots.includes(this.botId))) void this.readChat();
  }

  /** Reads a host's bot list (waiting questions, progress): one read at a time, at most one more, spaced. */
  async loadHost(host: HostState): Promise<void> {
    const hostId = host.pairing.hostId;
    const state = this.lists.get(hostId) ?? { running: false, again: false, at: 0, fails: 0 };
    this.lists.set(hostId, state);
    if (state.running) { state.again = true; return; }
    state.running = true;
    let ok = false;
    try {
      do {
        state.again = false;
        const wait = state.at + (this.deps.listGapMs ?? 1_000) - this.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        state.at = this.now();
        const list = await host.conn.call<{ bots: RemoteBot[]; waiting: RemoteWaiting[]; cut?: boolean }>("bots.list");
        ok = list.ok;
        if (list.ok && this.hosts.get(hostId) === host) {
          host.bots = list.result.bots;
          host.waiting = list.result.waiting;
          host.cut = list.result.cut === true;
          host.loaded = true;
          this.render();
        } else if (!list.ok && !host.loaded && this.hosts.get(hostId) === host && list.error.code !== "revoked") {
          // Never loaded: an empty host would look like one with no bots, so the reason is said.
          this.say(`${T.listFailed}: ${errorText(list.error)}`, hostId);
          this.render();
        }
      } while (state.again && this.hosts.get(hostId) === host);
    } finally {
      state.running = false;
      // The next list catch-up: `syncMs` after this read if it succeeded (a notice's read counts), sooner and doubling
      // after failures. A removed host's late answer sets nothing (`armSync` checks it is still this host).
      state.fails = ok ? 0 : state.fails + 1;
      this.armSync(host);
    }
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  /** Reads the open chat in the background (a change notice): at most once per `readGapMs`, notices meanwhile merged. */
  readChat(): Promise<void> { return this.read(false); }

  /** The chat of this host and bot is the one shown. */
  private showing(host: HostState, botId: string): boolean {
    return this.current === host && this.botId === botId && this.hosts.get(host.pairing.hostId) === host;
  }

  /**
   * Reads the open chat: one read at a time per host/bot, at most one more after it; a background read waits out the
   * least gap since the last one (opening the chat, `now`, does not). An answer for a chat not shown is dropped.
   */
  private async read(now: boolean): Promise<void> {
    const host = this.current;
    const botId = this.botId;
    if (!host || !botId) return;
    const key = `${host.pairing.hostId}/${botId}`;
    let state = this.reads.get(key);
    if (!state) { state = { running: false, again: false, urgent: false, at: 0, timer: null, wake: null }; this.reads.set(key, state); }
    if (state.running) {
      state.again = true;
      if (now) { state.urgent = true; state.wake?.(); }
      return;
    }
    state.running = true;
    state.urgent = now;
    try {
      do {
        if (!state.urgent) await this.readGap(state);
        // Notices that came in while waiting are all answered by this read.
        state.urgent = false;
        state.again = false;
        if (!this.showing(host, botId)) break;
        state.at = this.now();
        // Looking for a waiting question: as many lines as the host gives.
        const read: CallResult<RemoteChat> = await host.conn.call<RemoteChat>("chat.read", { botId, limit: this.focus ? 80 : 60 });
        const fresh = read.ok && read.result.botId === botId;
        if (fresh && this.showing(host, botId)) {
          this.chat = read.result;
          this.render();
        }
        // This chat's own deadline moves only with its own reads, and only while it is still shown (a left chat's late
        // answer sets nothing).
        if (this.showing(host, botId)) this.armChat(host, botId, fresh);
      } while (state.again && this.showing(host, botId));
    } finally {
      state.running = false;
    }
  }

  /** Waits out the rest of the least gap between two reads of one chat (cut short by `wake`). */
  private readGap(state: ReadState): Promise<void> {
    const wait = state.at + (this.deps.readGapMs ?? 1_000) - this.now();
    if (wait <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        if (state.timer) clearTimeout(state.timer);
        state.timer = null;
        state.wake = null;
        resolve();
      };
      state.wake = done;
      state.timer = setTimeout(done, wait);
    });
  }

  /** Chats left: a background read waiting for its turn is dropped (it wakes, sees the chat is gone, and stops). */
  private leaveReads(): void {
    const open = this.hostId && this.botId ? `${this.hostId}/${this.botId}` : null;
    if (this.chatSync && this.chatSync.key !== open) this.disarmChat();
    for (const [key, state] of this.reads) {
      if (key === open) continue;
      state.again = false;
      state.wake?.();
      if (!state.running) this.reads.delete(key);
    }
  }

  selectHost(hostId: string): void {
    if (this.hostId === hostId) return;
    this.hostId = hostId;
    this.botId = null;
    this.chat = null;
    this.focus = null;
    this.leaveReads();
    this.render();
    const host = this.current;
    if (host && !host.loaded) void this.loadHost(host);
  }

  openChat(botId: string, focus: string | null = null): void {
    if (this.botId !== botId) this.shownChat = null;
    this.botId = botId;
    this.focus = focus;
    this.tab = "chat";
    // A jump to a question waits for a fresh read (the shown lines may not have it yet).
    if (this.chat?.botId !== botId || focus) this.chat = null;
    this.leaveReads();
    this.render();
    void this.read(true);
  }

  /** A waiting question of any host: switch to that host and open the chat at it. */
  openWaiting(hostId: string, item: RemoteWaiting): void {
    this.selectHost(hostId);
    this.openChat(item.botId, item.messageId);
  }

  /** Back to the bot list (phone). */
  closeChat(): void {
    this.botId = null;
    this.chat = null;
    this.focus = null;
    this.shownChat = null;
    this.leaveReads();
    this.render();
  }

  // ----------------------------------------------------------------------------------------------
  // The composer: one per chat. Every event and write checks it is still the open chat's composer and its host is still
  // paired, and writes only its own chat's draft.

  /** The open chat's composer: kept while that chat is open, else the old one is retired and a new one made. */
  private syncComposer(): void {
    const want = this.hostId && this.botId && this.hosts.has(this.hostId) ? { hostId: this.hostId, botId: this.botId } : null;
    const old = this.composer;
    if (old && want && old.hostId === want.hostId && old.botId === want.botId) return;
    if (old) {
      // Retired before its element goes: a blur or compositionend fired by the removal finds it dead.
      this.flushRestores(old);
      this.saveDraft(old);
      old.live = false;
      this.composer = null;
      old.el.remove();
    }
    if (!want) return;
    const next = this.makeComposer(want.hostId, want.botId);
    this.composer = next;
    this.el.composerBox.prepend(next.el);
    this.fit(next.el);
  }

  private makeComposer(hostId: string, botId: string): Composer {
    const el = h("textarea", { class: "composer-input", rows: "1", placeholder: T.placeholder, "aria-label": T.placeholder });
    el.value = this.deps.store.draft(hostId, botId);
    const composer: Composer = { el, hostId, botId, live: true, composing: false, restores: [] };
    // Events of a retired composer (a late input, compositionend or shortcut after another chat was opened) do nothing.
    const mine = (event: Event): boolean => composer.live && this.composer === composer && event.currentTarget === el && this.hosts.has(hostId);
    el.addEventListener("input", (event) => { if (!mine(event)) return; this.fit(el); this.saveDraft(composer); });
    el.addEventListener("compositionstart", (event) => { if (mine(event)) composer.composing = true; });
    el.addEventListener("compositionend", (event) => {
      if (!mine(event)) return;
      composer.composing = false;
      this.flushRestores(composer);
      if (this.notice?.text === T.finishIme) { this.notice = null; this.renderNotice(); }
    });
    el.addEventListener("keydown", (event) => {
      if (!mine(event) || event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
      // The IME keeps its Enter (picking characters): nothing is sent, the user is told why.
      if (event.isComposing || composer.composing) { this.stillComposing(composer); return; }
      event.preventDefault();
      void this.sendMessage();
    });
    return composer;
  }

  /** Grows the composer with its words, up to COMPOSER_MAX; then it scrolls. */
  private fit(el: HTMLTextAreaElement): void {
    el.style.height = "auto";
    const height = el.scrollHeight;
    el.style.height = height ? `${Math.min(height, COMPOSER_MAX)}px` : "";
    el.style.overflowY = height > COMPOSER_MAX ? "auto" : "hidden";
  }

  /** Send while composing: nothing goes, and the words are not sent later on their own. */
  private stillComposing(composer: Composer): void {
    this.say(T.finishIme, composer.hostId);
    this.renderNotice();
  }

  private saveDraft(composer: Composer): void {
    if (!composer.live || !this.hosts.has(composer.hostId)) return;
    this.deps.store.setDraft(composer.hostId, composer.botId, composer.el.value);
  }

  async sendMessage(): Promise<void> {
    const composer = this.composer;
    if (!composer?.live) return;
    const host = this.hosts.get(composer.hostId);
    const botId = composer.botId;
    if (!host) return;
    if (composer.composing) { this.stillComposing(composer); return; }
    const text = composer.el.value.trim();
    if (!text) return;
    this.saveDraft(composer);
    if (host.state !== "live") { this.say(T.offlineDraft, host.pairing.hostId); this.render(); return; }
    const key = actionKey();
    this.deps.store.addUnconfirmed({ key, hostId: host.pairing.hostId, botId, op: "chat.send", text, at: this.now() });
    composer.el.value = "";
    this.fit(composer.el);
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
    if (host.state !== "live") { this.say(T.offlineDraft, host.pairing.hostId); this.render(); return; }
    const lineKey = `${host.pairing.hostId}/${botId}/${line.id}`;
    // One decision per line from this tab (a double tap does nothing), and none while one is unconfirmed.
    if (this.deciding.has(lineKey) || this.deps.store.unconfirmed().some((x) => x.hostId === host.pairing.hostId && x.botId === botId && x.messageId === line.id)) return;
    this.deciding.add(lineKey);
    const key = actionKey();
    this.deps.store.addUnconfirmed({ key, hostId: host.pairing.hostId, botId, op, text: line.text.slice(0, 80), at: this.now(), messageId: line.id });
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
    this.say(T.forgotten, item.hostId);
    this.render();
  }

  private async settleAction(host: HostState, key: string, result: CallResult<Receipt>): Promise<void> {
    const store = this.deps.store;
    const hostId = host.pairing.hostId;
    if (result.ok) {
      const receipt = result.result;
      if (receipt.state === "done") await store.settle(key);
      else if (receipt.state === "failed") { if (await store.settle(key, (item) => this.restore(item))) this.say(`${T.failed}: ${errorText(receipt.error)}`, hostId); }
      else if (receipt.state === "unknown") await store.markUnknown(key);
      // pending: kept, its receipt is checked later.
    } else if (result.error.code === "unconfirmed" || result.error.code === "timeout" || result.error.code === "busy") {
      // `busy`: the host turned the call away before its gateway, but the same key may be out from another tab: kept
      // unconfirmed and checked by receipt, never taken as "not sent".
      this.say(T.unconfirmed, hostId);
    } else {
      // A definite refusal, or not sent at all (offline before sending): nothing happened; a message's words go back.
      const error = result.error;
      if (await store.settle(key, (item) => this.restore(item))) this.say(error.code === "offline" ? T.offlineDraft : errorText(error), hostId);
    }
    this.render();
    // The answer may have changed the chat, its waiting questions and progress.
    void this.loadHost(host);
    if (hostId === this.hostId) void this.readChat();
  }

  /**
   * A message that did not go: its words back into its own chat's draft (that chat's composer when it is open), never
   * another chat's; a host removed from this device meanwhile gets nothing back.
   */
  private restore(item: Unconfirmed): void {
    if (item.op !== "chat.send" || !this.hosts.has(item.hostId)) return;
    const composer = this.composer;
    const open = composer?.live && composer.hostId === item.hostId && composer.botId === item.botId ? composer : null;
    // The open chat's draft is the composer (it may be newer than the stored one).
    const draft = open ? open.el.value : this.deps.store.draft(item.hostId, item.botId);
    // Already back (another tab of a browser without Web Locks settled the same action too): not a second copy.
    if (draft === item.text || draft.startsWith(`${item.text}\n`) || open?.restores.includes(item.text)) return;
    if (open?.composing) { open.restores.push(item.text); return; }
    const text = draft ? `${item.text}\n${draft}` : item.text;
    this.deps.store.setDraft(item.hostId, item.botId, text);
    if (open) { open.el.value = text; this.fit(open.el); }
  }

  /** Words that came back while the user was composing, put in front once the composition ended (or the chat left). */
  private flushRestores(composer: Composer): void {
    if (!composer.restores.length) return;
    const back = composer.restores.splice(0).join("\n");
    composer.el.value = composer.el.value ? `${back}\n${composer.el.value}` : back;
    this.fit(composer.el);
    this.saveDraft(composer);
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
        else if (state === "failed") { if (await this.deps.store.settle(item.key, (taken) => this.restore(taken))) this.say(`${T.failed}: ${errorText(error)}`, hostId); }
        else if (state === "unknown") { await this.deps.store.markUnknown(item.key); unknown = true; }
      }
    } finally {
      this.checking.delete(hostId);
    }
    if (unknown) this.say(T.unknownReceipt, hostId);
    this.render();
  }

  async pairNow(name: string): Promise<void> {
    if (this.pairBusy) return;
    if (!this.pairLink) {
      // The whole link as the host printed it, or just its `#pair=` part.
      const text = this.pairPaste.value.trim();
      const link = parsePairLink(text.includes("#") ? text.slice(text.indexOf("#")) : text);
      if (!link) { this.say(T.badLink, null); this.render(); return; }
      this.pairLink = link;
    }
    this.pairBusy = true;
    this.render();
    try {
      const pairing = await this.deps.pair(this.deps.url, this.pairLink, name);
      this.deps.store.savePairing(pairing);
      this.pairLink = null;
      this.pairPaste.value = "";
      this.adding = false;
      this.addHost(pairing);
      this.hostId = pairing.hostId;
      this.notice = null;
    } catch (error) {
      // The link stays in the paste field: tap again to retry it, or paste a new one.
      this.pairLink = null;
      this.adding = true;
      this.say(error instanceof Error ? error.message : String(error), null);
    } finally {
      this.pairBusy = false;
      this.render();
    }
  }

  /** Asks first (its drafts and unconfirmed actions on this device go too), then forgets the host on this device. */
  askRemoveHost(hostId: string): void {
    const host = this.hosts.get(hostId);
    if (!host) return;
    const pending = this.deps.store.unconfirmed().filter((item) => item.hostId === hostId).length;
    const ask = this.deps.confirm ?? ((text: string) => window.confirm(text));
    if (ask(T.removeAsk(host.pairing.hostName, this.deps.store.drafts(hostId), pending))) this.removeHost(hostId);
  }

  removeHost(hostId: string): void {
    this.hosts.get(hostId)?.conn.stop();
    this.disarmSync(hostId);
    this.hosts.delete(hostId);
    this.lists.delete(hostId);
    this.deps.store.removePairing(hostId);
    if (this.notice?.hostId === hostId) this.notice = null;
    if (this.hostId === hostId) {
      this.hostId = this.hosts.keys().next().value ?? null;
      this.botId = null; this.chat = null; this.focus = null; this.shownChat = null;
    }
    this.leaveReads();
    this.render();
  }

  // ----------------------------------------------------------------------------------------------
  // Rendering: in place. The open chat's composer, the pairing field and the panes stay; only the visible pane is redrawn.

  render(): void {
    const host = this.current;
    this.syncComposer();
    this.el.app.className = `app tab-${this.tab}`;
    this.el.header.replaceChildren(...this.header(host));
    this.el.side.replaceChildren(this.hostList(), host ? this.botList(host) : "");
    this.renderPair();
    this.renderNotice();
    this.el.unconfirmed.replaceChildren(this.unconfirmedBar(host) ?? "");
    this.el.empty.replaceChildren(!this.hosts.size ? h("p", { class: "empty" }, T.noHosts) : "");
    const total = [...this.hosts.values()].reduce((sum, item) => sum + item.waiting.length, 0);
    this.el.tabs.replaceChildren(...(["waiting", "chat", "progress"] as Tab[]).map((tab) => {
      const count = tab === "waiting" ? total : 0;
      return h("button", { class: `tab${this.tab === tab ? " on" : ""}`, title: T[tab], "aria-label": T[tab], onclick: () => { if (tab === "chat" && this.tab !== "chat") this.shownChat = null; this.tab = tab; this.render(); } },
        svg(ICON[tab], T[tab]), h("span", { class: "tab-label" }, T[tab]), count ? h("span", { class: "badge" }, String(count)) : null);
    }));
    if (this.tab === "waiting") this.el.panes.waiting.replaceChildren(...this.waitingView());
    else if (this.tab === "chat") this.renderChat(host);
    else this.el.panes.progress.replaceChildren(...(host ? this.progressView(host) : []));
  }

  /** The notice, when it is the page's or the current host's. */
  private renderNotice(): void {
    const notice = this.notice && (this.notice.hostId === null || this.notice.hostId === this.hostId) ? this.notice : null;
    this.el.notice.replaceChildren(notice ? h("div", { class: "notice", role: "status", onclick: () => { this.notice = null; this.render(); } }, notice.text) : "");
  }

  /** The pairing card: an opened link's host, or a field to paste one (no host paired yet, or adding one). */
  private renderPair(): void {
    const { card, title, button } = this.pairCard;
    if (!this.pairLink && this.hosts.size && !this.adding) { card.remove(); return; }
    title.textContent = this.pairLink ? `${T.pairTitle}: ${this.pairLink.hostName}` : T.pairNew;
    this.pairPaste.hidden = this.pairLink !== null;
    button.disabled = this.pairBusy;
    button.textContent = this.pairBusy ? T.pairing : T.pairBtn;
    if (card.parentElement !== this.el.pair) this.el.pair.replaceChildren(card);
  }

  private renderChat(host: HostState | null): void {
    const pane = this.el.panes.chat;
    pane.classList.toggle("no-bot", !host || !this.botId);
    if (!host || !this.botId) {
      this.el.chatHead.replaceChildren();
      this.el.pick.replaceChildren(...(host ? [h("p", { class: "empty" }, T.pickBot), this.botList(host)] : []));
      this.el.lines.replaceChildren();
      this.drawn.clear();
      this.shownChat = null;
      return;
    }
    const bot = host.bots.find((item) => item.id === this.botId);
    this.el.chatHead.replaceChildren(
      h("button", { class: "back", title: T.back, "aria-label": T.back, onclick: () => this.closeChat() }, svg(ICON.back, T.back)),
      h("span", { class: "avatar" }, face(bot?.avatar ?? "")), h("span", { class: "bot-name" }, bot?.name ?? this.botId));
    this.el.pick.replaceChildren();
    this.el.composerBox.classList.toggle("offline", host.state !== "live");
    const chat = this.chat?.botId === this.botId ? this.chat : null;
    const scroller = this.el.main;
    const chatKey = `${host.pairing.hostId}/${this.botId}`;
    if (this.shownChat !== chatKey) this.drawn.clear();
    const first = chat !== null && this.shownChat !== chatKey;
    const atBottom = this.nearBottom();
    // Reading older lines: remember where the first line in view is, to keep it there after the redraw.
    const top = scroller.getBoundingClientRect().top;
    const anchorEl = first || atBottom ? undefined : [...this.el.lines.querySelectorAll<HTMLElement>("[data-line]")].find((el) => el.getBoundingClientRect().bottom > top);
    const anchor = anchorEl ? { id: anchorEl.dataset.line!, offset: anchorEl.getBoundingClientRect().top - top } : null;
    this.drawLines(chat);
    if (!chat) return;
    this.shownChat = chatKey;
    const lineEl = (id: string) => [...this.el.lines.querySelectorAll<HTMLElement>("[data-line]")].find((el) => el.dataset.line === id);
    if (this.focus) {
      const target = lineEl(this.focus);
      this.focus = null;
      if (target) { target.scrollIntoView?.({ block: "center" }); target.classList.add("flash"); return; }
      // Not among the lines shown: said plainly, and the chat is at its newest line (not left wherever it was).
      this.say(T.olderTarget, host.pairing.hostId);
      this.renderNotice();
      scroller.scrollTop = scroller.scrollHeight;
      return;
    }
    if (first || atBottom) { scroller.scrollTop = scroller.scrollHeight; return; }
    const kept = anchor ? lineEl(anchor.id) : undefined;
    if (kept && anchor) scroller.scrollTop += kept.getBoundingClientRect().top - top - anchor.offset;
  }

  /**
   * The chat's lines, each rebuilt only when what it shows changed (its text, state, choices, or this page's picks and
   * decision on its way); an unrelated redraw or a read with the same content leaves the elements alone.
   */
  private drawLines(chat: RemoteChat | null): void {
    const used = new Set<string>();
    const kept = (id: string, sig: string, make: () => HTMLElement): HTMLElement => {
      used.add(id);
      const hit = this.drawn.get(id);
      if (hit && hit.sig === sig) return hit.el;
      const el = make();
      this.drawn.set(id, { sig, el });
      return el;
    };
    const nodes: HTMLElement[] = [];
    if (chat?.more) nodes.push(kept("\u0000more", "", () => h("p", { class: "more" }, T.more)));
    for (const line of chat?.lines ?? []) {
      const key = this.lineKey(line.id);
      nodes.push(kept(line.id, JSON.stringify([line, this.deciding.has(key), this.picks.get(key) ?? null]), () => this.lineView(line)));
    }
    const running = chat?.running;
    if (running) {
      nodes.push(kept("\u0000running", JSON.stringify(running), () =>
        h("div", { class: "running" }, h("span", { class: "dot working" }), `${T.running}${running.steps.length ? ` · ${running.steps.at(-1)}` : ""}`)));
    }
    for (const id of [...this.drawn.keys()]) if (!used.has(id)) this.drawn.delete(id);
    const now = this.el.lines.children;
    if (now.length !== nodes.length || nodes.some((node, index) => now[index] !== node)) this.el.lines.replaceChildren(...nodes);
  }

  private dot(state: ConnState): HTMLElement { return h("span", { class: `dot ${state}`, title: T[state], "aria-label": T[state] }); }

  private header(host: HostState | null): Array<Node | string> {
    return [
      svg(ICON.host, T.hosts),
      h("span", { class: "host-name" }, host ? host.pairing.hostName : "Botling"),
      host ? this.dot(host.state) : "",
      host ? h("span", { class: "conn-label" }, T[host.state]) : "",
      host && this.botId ? h("span", { class: "crumb" }, `› ${host.bots.find((bot) => bot.id === this.botId)?.name ?? ""}`) : "",
    ];
  }

  private hostList(): HTMLElement {
    return h("div", { class: "hosts" }, ...[...this.hosts.values()].map((host) => {
      const id = host.pairing.hostId;
      return h("div", { class: `host${id === this.hostId ? " on" : ""}` },
        h("button", { class: "host-pick", onclick: () => this.selectHost(id), title: T[host.state] },
          this.dot(host.state), h("span", { class: "host-label" }, host.pairing.hostName),
          host.waiting.length ? h("span", { class: "badge" }, String(host.waiting.length)) : null),
        h("button", { class: "host-remove", title: T.removeHost, "aria-label": `${T.removeHost} ${host.pairing.hostName}`, onclick: () => this.askRemoveHost(id) }, svg(ICON.remove, T.removeHost)));
    }), this.hosts.size ? h("button", { class: `host-add${this.adding ? " on" : ""}`, title: T.addHost, "aria-label": T.addHost, onclick: () => { this.adding = !this.adding; this.render(); } }, svg(ICON.add, T.addHost)) : "");
  }

  private botList(host: HostState): HTMLElement {
    return h("div", { class: "bots" }, ...host.bots.map((bot) => {
      const waiting = host.waiting.filter((item) => item.botId === bot.id).length;
      return h("button", { class: `bot${bot.id === this.botId ? " on" : ""}`, onclick: () => this.openChat(bot.id) },
        h("span", { class: "avatar" }, face(bot.avatar)),
        h("span", { class: "bot-name" }, bot.name),
        bot.working ? h("span", { class: "dot working", title: T.working }) : null,
        waiting ? h("span", { class: "badge" }, String(waiting)) : null);
    }));
  }

  /** Every host's waiting questions, host by host (a tap switches to that host), and approvals left to the computer. */
  private waitingView(): Node[] {
    const groups: Node[] = [];
    for (const host of this.hosts.values()) {
      const approvals = host.bots.filter((bot) => (bot.approvals ?? 0) > 0);
      if (!host.waiting.length && !approvals.length) continue;
      const hostId = host.pairing.hostId;
      groups.push(h("div", { class: "waiting-host" },
        h("div", { class: "waiting-host-head" }, this.dot(host.state), h("span", { class: "host-label" }, host.pairing.hostName),
          host.waiting.length ? h("span", { class: "badge" }, String(host.waiting.length)) : null),
        ...host.waiting.map((item) => {
          const bot = host.bots.find((b) => b.id === item.botId);
          return h("button", { class: "waiting-item", "data-host": hostId, onclick: () => this.openWaiting(hostId, item) },
            h("span", { class: "avatar" }, face(bot?.avatar ?? "")),
            h("span", { class: "waiting-body" }, h("span", { class: "waiting-bot" }, bot?.name ?? item.botId), h("span", { class: "waiting-text" }, ...inline(item.text)),
              item.answerable ? null : h("span", { class: "waiting-where" }, T.onComputer)));
        }),
        ...approvals.map((bot) => h("div", { class: "waiting-item approval" },
          svg(ICON.lock, T.onComputer),
          h("span", { class: "waiting-body" }, h("span", { class: "waiting-bot" }, bot.name), h("span", { class: "waiting-where" }, `${bot.approvals} ${T.approvals}`))))));
    }
    return groups.length ? groups : [h("p", { class: "empty" }, T.nothingWaiting)];
  }

  private lineView(line: RemoteLine): HTMLElement {
    const body: Child[] = [h("div", { class: "text" }, ...inline(line.text)), line.cut ? h("div", { class: "cut" }, T.cut) : null];
    if (line.elsewhere) body.push(h("div", { class: "elsewhere" }, T.answerElsewhere));
    const lineKey = this.lineKey(line.id);
    const busy = this.deciding.has(lineKey);
    if (line.choices) {
      body.push(h("div", { class: "choices" }, ...line.choices.map((choice, index) =>
        h("button", { class: `choice${line.chosen === index ? " chosen" : ""}${choice.recommended ? " rec" : ""}`, disabled: !line.answerable || busy, onclick: () => { void this.choose(line, index); } },
          choice.label, choice.detail ? h("span", { class: "detail" }, choice.detail) : null))));
    }
    if (line.questions) {
      const picks = this.picks.get(lineKey) ?? line.questions.map(() => -1);
      body.push(h("div", { class: "questions" }, ...line.questions.map((question, qi) => h("div", { class: "question" },
        h("div", { class: "q" }, question.question),
        h("div", { class: "choices" }, ...question.options.map((option, oi) => {
          const on = line.answerable ? picks[qi] === oi : line.picked?.[qi] === oi;
          return h("button", { class: `choice${on ? " chosen" : ""}`, disabled: !line.answerable || busy, onclick: () => { picks[qi] = oi; this.picks.set(lineKey, picks); this.render(); } }, option.label);
        })))),
      line.answerable ? h("button", { class: "answer", disabled: busy || picks.some((pick) => pick < 0), onclick: () => { void this.answer(line); } }, T.sendAnswer) : null));
    }
    if ((line.choices || line.questions) && !line.answerable && !line.elsewhere) body.push(h("div", { class: "answered" }, T.answered));
    // The role is a `role-` class: a bare `bot` or `notice` is another part's class (the bot list row, the page notice).
    return h("div", { class: `line role-${line.role}${line.state === "streaming" ? " streaming" : ""}`, "data-line": line.id }, ...body);
  }

  private progressView(host: HostState): Node[] {
    if (!host.bots.length) return [h("p", { class: "empty" }, T.idle)];
    return [...host.bots.map((bot) => h("div", { class: "progress-bot" },
      h("button", { class: "progress-head", onclick: () => this.openChat(bot.id) },
        h("span", { class: "avatar" }, face(bot.avatar)), h("span", { class: "bot-name" }, bot.name),
        h("span", { class: `dot ${bot.working ? "working" : "idle"}`, title: bot.working ? T.working : T.idle })),
      bot.doing ? h("div", { class: "doing" }, ...inline(bot.doing)) : null,
      bot.problem ? h("div", { class: "problem" }, bot.problem) : null,
      bot.workers.length ? h("ul", { class: "workers" }, ...bot.workers.map((worker) =>
        h("li", { class: `worker ${worker.status}` }, h("span", { class: `dot ${worker.status}` }), h("span", {}, worker.title), worker.waiting ? h("span", { class: "detail" }, worker.waiting) : null))) : null)),
    ...(host.cut ? [h("p", { class: "more list-cut" }, T.listCut)] : [])];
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
}
