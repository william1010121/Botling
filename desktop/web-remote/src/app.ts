// Remote v1 page (docs/remote-v1.md): one responsive page for a phone (390 px: the bot list, or one bot's chat; a host
// switcher on top) and a second computer (≥ 900 px: the bot list on the left, the chat on the right, the source host
// and its connection state above it). It talks only to the hosts it is paired with, through the relay that serves it.
//
// The page is built once and updated in place: the pairing name field and the panes are never replaced, and a chat's
// composer stays the same element while that chat is open, so a background update never takes the focus or breaks an
// IME composition. Each chat (host + bot) gets its own composer: switching chats retires the old one first (its draft
// saved, its late events ignored: they never write another chat's draft or send), and words coming back from an action
// go only to their own chat. While composing, Send and Ctrl/Cmd+Enter send nothing and say to finish the composition
// first (the IME keeps its Enter). Only what is shown is redrawn, and a chat's lines are rebuilt only where they
// changed. A chat opens at its newest line; reading older lines keeps the line in view where it was; a jump to a waiting
// question stays put (one not among the lines shown is said, and the chat goes to its newest line). Bot lists are read
// one at a time per host; a chat is read at once when opened (the lines last seen are shown meanwhile, kept in memory and
// by `cache`), and in the background (change notices) at most once a
// second, notices meanwhile merged, nothing left waiting once the chat is left; an answer for a chat no longer shown is
// dropped. A waiting question is answered in its bot's chat (a tap on the bot's row goes to it); an approval is marked
// for the computer. On a phone the page follows the visual viewport (the soft keyboard).
//
// Look (the 2026-12-16 redesign, .bot/artifacts/phone-redesign): one host button ("Mac ● ▾") whose menu holds every host,
// its state and count, removal, adding one and the pasted link. Home: the desktop's left column (renderer/rail-idle.ts):
// Main bot and Maintainer, Pinned in the order pinned, the rest newest first, then a folded Idle row holding the bots
// the user sent there, with their waiting count; sub bots are under their parent's row and in a search. A row's blue
// count unfolds its running workers (step or what it waits on, engine, time); an ended one is not listed; an orange count is
// what waits on you; a lock or a clock marks what is handled on the computer or was asked earlier. A chat is the
// desktop's (--user-bubble; no face on a line: the bot's is in the head, and a reply uses the full width); under its
// lines: what is for the computer, and its running workers. A host without the newer fields still shows each part: its
// question's text, the shape's own colour, no engine icon, and (no `idle`) the list grouped by activity.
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
// Running text: with a newer host agent the open chat's reply grows as `live` frames say (only that line is touched);
// reads carry the hashes of what is held, so an unchanged line, bot or waiting item is not sent again.
//
// Sending a message: it shows at once as a waiting line and is kept (store.ts) until the host has it. Messages of one
// chat go one at a time, in order, also those written while offline. One whose outcome is not known is asked about by
// its receipt and, if the host never had it (or was busy), sent again under its own key, which the host does at most
// once: 1 s later, doubling to 16 s, for up to 24 h (then the user decides). A refusal stops and says why; its words are
// back in the draft too. A decision (choose, answer) is never sent again by the page: offline nothing is sent, and one
// left unconfirmed is checked by receipt only. Only a definite outcome (done, failed, refused) settles an action.
import { actionButton, copy, COPY, decorateCode, QUOTE, quoteAppend, quoteOf, ACTION_WORDS, selectedReply, spoken } from "./actions";
import { Past, PAGE, lastBefore, DRAWN, SEEK_PAGE } from "./history";
import { MAX_PICTURES, Pictures, stemOf, type PicturesDeps } from "./pictures";
import { pastedPictures, shots, Tray, type Shot } from "./tray";
import { longPaste, pasteChip, PASTE_ICON, pasteTag, PASTE_WORDS, PasteSheet } from "./paste-view";
import { countLines, splitCutPasted, splitPasted, withPasted } from "../../builtin-plugins/botling.chat-extras/src/paste-text";
import { MAX_SEND_BYTES, MAX_SEND_CHARS, sendBytes, SHORT_SEND_CHARS } from "../../src/remote/limits";
import type { CallResult, ConnState, HostConnection, HostConnectionOptions, Pairing, PairLink, PushFrame } from "./client";
import { Follows, type Lists } from "./follow";
import { actionKey, parsePairLink } from "./client";
import { ChatHistory, edgeSwipe, type Nav } from "./back";
import { ChatFiles, type ChatFilesDeps } from "./files";
import type { FilePiece } from "../../src/remote/wire";
import { h, morph, svg, sync, type Child } from "./dom";
import { onMathDraw } from "./math";
import { face } from "./face";
import { inline, markdown, plain } from "./markdown";
import { typed } from "./typed";
import { ReadMarks } from "./read-state";
import { RenderCards, type RenderDoc, type RenderRef } from "./render-card";
import { ChatCards, type ChatCardsDeps } from "./chat-card";
import { rowTime } from "./list";
import type { OfflineCache, Stored } from "./offline";
import type { RemoteApproval, RemoteCardRef, RemoteEngine, RemoteGraphic, RemoteHit, RemoteWidgetSummary } from "../../src/remote/wire";
import { AllowSheet } from "./allow";
import { approvalNotShown, approvalView, visible } from "./approval";
import type { PageStore, Prefs, Unconfirmed } from "./store";
import { applyLook, GEAR, SETTINGS_WORDS, SettingsPage } from "./settings";
import { BOT_WORDS, BotSettingsPage } from "./bot-settings";
import { EnginePick } from "./engine-pick";
import { VisualMode } from "./graphic";
import type { UpdateResult } from "./update";
import { chatAddress, parseChatAddress, type ChatAt } from "./address";
import { WorkPill, type Work } from "./work";
import { WorkLogs, type LogSpec, type WorkAnswer, progressBar, fillProgress } from "./worklog";
import { CHAT_ICON, WIDGET_WORDS, WIDGETS_ICON, WidgetsPanel, type WidgetsDeps } from "./widgets";

// The host's views (copies of desktop/src/remote/wire.ts's, kept here so the page bundles nothing of the desktop app).
// The newer fields are optional here: an older host agent does not send them.
export interface RemoteWorker { id: string; title: string; status: string; startedAt: number; endedAt: number | null; waiting: string | null; engine?: string | null; step?: string | null; /** It waits for a job (`app_wait`): the wait's label. */ held?: string }
export interface RemoteBot {
  id: string; name: string; role: string; avatar: string; parent: string | null; phase: string; working: boolean; unread: number; approvals?: number; problem: string | null; job: string | null; doing: string | null; workers: RemoteWorker[];
  pinned?: boolean; color?: string | null; maintainer?: boolean; lastAt?: string | null; last?: string;
  /** In the desktop's Idle group, and its place in the group holding it; absent: an older host. */
  idle?: boolean; rank?: number;
  /** Tool approvals answerable here (how many, and the oldest: its card, tool and what would run); absent: none. */
  ask?: { here: number; messageId: string; tool: string; text: string };
  /** Its visual replies; absent: an older agent. */
  graphic?: RemoteGraphic;
}
export interface RemoteWaiting { botId: string; messageId: string | null; text: string; at: string | null; answerable: boolean; replied?: true; question?: string; choices?: RemoteChoice[]; questions?: Array<{ question: string; options: RemoteChoice[] }> }
/** A question asked longer ago than this is an earlier one (also remote/gateway.ts). */
const EARLIER_MS = 7 * 24 * 60 * 60_000;
/**
 * The one rule for an earlier question: the user wrote in its chat after it was asked (the host says so), or it was
 * asked more than 7 days ago; neither known: current. An earlier one is counted nowhere and is filed in its own fold.
 */
export function isEarlier(item: RemoteWaiting, now: number): boolean {
  return item.replied === true || (item.at !== null && now - Date.parse(item.at) > EARLIER_MS);
}
export interface RemoteChoice { label: string; detail: string | null; recommended: boolean }
export interface RemoteLine { h?: string; id: string; role: string; text: string; time: string; state: string | null; cut: boolean; work?: number; choices?: RemoteChoice[]; chosen?: number | null; questions?: Array<{ question: string; options: RemoteChoice[] }>; picked?: number[] | null; answerable?: boolean; elsewhere?: true; approval?: RemoteApproval; closed?: string; approvalCut?: true; lasts?: true; renders?: RenderRef[]; cards?: RemoteCardRef[]; attachments?: Array<{ name: string; kind: string }> }
export interface RemoteChat { widgets?: RemoteWidgetSummary; pinned?: Array<{ name: string; waits?: true; id?: string }>; botId: string; lines: RemoteLine[]; more: boolean; from?: string; running: { turnId: string; replyId: string; steps: string[]; since?: string } | null; answer?: { engines: RemoteEngine[]; to: RemoteEngine }; progress?: Array<{ id: string; percent: number; current?: number; total?: number; label?: string }> }
/** A bot list or chat as the host answered it: an entry may be only the hash of one the page holds. */
type Same = { h: string; same?: true };
interface Receipt { key: string; state: "done" | "pending" | "failed" | "unknown"; messageId?: string; error?: { code: string; message: string } }

export interface AppDeps {
  /** How long the allow sheet's button stays off (tests). */
  allowArmMs?: number;
  /** How widgets' gzipped contents are read (tests; default the browser's own). */
  inflate?: WidgetsDeps["inflate"];
  store: PageStore;
  /** The bot lists and chats kept in this browser (offline.ts); none: memory only. */
  offline?: OfflineCache;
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
  /** The same for the bot list while it is on screen (ms; default `syncMs`, else 10 000). */
  listSyncMs?: number;
  /** How often a followed list or chat is checked (ms; tests). */
  checkMs?: number;
  /** The page's address after `#` names the chat shown, so each window keeps its own (none: not kept). */
  address?: { read(): string; write(hash: string): void };
  /** How long the page is left alone before a chat is read ahead (ms; default 300). */
  preloadDelayMs?: number;
  /** Whether the page is in front (default: `document.visibilityState` is not "hidden"). */
  visible?: () => boolean;
  /** The visual viewport to follow (default `window.visualViewport`; null: none) and the frame scheduler. */
  viewport?: ViewportLike | null;
  frame?: (run: () => void) => void;
  /** The browser's history (the system's back closes a chat on a phone). */
  nav?: Nav;
  /** Tests: where chosen pictures are kept and how one is made small. */
  pictures?: Pick<PicturesDeps, "disk" | "prepare">;
  /** Opened from the Home Screen: no back gesture of the system, so the page's edge swipe. */
  standalone?: boolean;
  /** Tests: the PDF drawer. */
  loadPdf?: ChatFilesDeps["loadPdf"];
  /** This page's version, and the check for a newer one (update.ts). */
  version?: string;
  checkUpdate?: () => Promise<UpdateResult>;
}

/** What the page reads of `window.visualViewport`. */
export interface ViewportLike { height: number; offsetTop: number; scale: number; addEventListener(type: "resize" | "scroll", listener: () => void): void }

/** One chat's composer: its own textarea, retired (`live` false) when another chat is opened. */
interface Composer { el: HTMLTextAreaElement; hostId: string; botId: string; live: boolean; composing: boolean; restores: string[]; /** The long paste waiting as a chip. */ paste: string | null }
type PictureRefs = NonNullable<Unconfirmed["pictures"]>;
/** A Send tapped while its chat's visual replies were being changed: the composer and what it held then. */
interface WaitingSend { composer: Composer; text: string; paste: string | null; pictures: string }
/** The host's feature number from which it takes pictures. */
const FEATURE_PICTURES = 3;
/** A message whose pictures the host says it lost is uploaded again this many times before it is given back. */
const REUPLOADS = 3;
/** A sent message no longer tracked but still to be shown: taken (until a read brings its line) or refused. */
interface Echo { key: string; hostId: string; botId: string; text: string; pictures?: PictureRefs; to?: RemoteEngine; state: "sent" | "failed"; after: number; error?: string }
/** A message of this device as it shows after a chat's lines. */
interface Outgoing { key: string; text: string; pictures?: PictureRefs; state: "queued" | "sending" | "sent" | "unconfirmed" | "unknown" | "failed"; busy: boolean; item?: Unconfirmed; echo?: Echo }
interface ReadState { running: boolean; again: boolean; urgent: boolean; at: number; timer: ReturnType<typeof setTimeout> | null; wake: (() => void) | null }

/** A second computer's width: the bot list stays left of the chat. */
const WIDE = "(min-width: 900px)";
/**
 * A finger moving up or down on the composer moves nothing: it is in no scroll box, so iOS would pan the page (with the
 * keyboard up) or bounce it. Left to the browser: a sideways drag, two fingers (a pinch), a button (a tap that slips is
 * still its tap), and words being edited (iOS moves the caret, the loupe and a selection with the same movement) or
 * taller than the field (they scroll). Editing matters more than a page that pans under such a drag.
 */
function holdStill(box: HTMLElement): void {
  let from: { x: number; y: number } | null = null;
  box.addEventListener("touchstart", (event) => {
    const touch = event.touches?.[0];
    from = touch ? { x: touch.clientX, y: touch.clientY } : null;
  }, { passive: true });
  box.addEventListener("touchmove", (event) => {
    const touch = event.touches?.[0], on = event.target;
    if ((event.touches?.length ?? 0) > 1 || (on instanceof Element && on.closest("button"))) return;
    if (on instanceof HTMLTextAreaElement && (on.scrollHeight > on.clientHeight || (on.value !== "" && on.ownerDocument.activeElement === on))) return;
    if (from && touch && Math.abs(touch.clientX - from.x) > Math.abs(touch.clientY - from.y)) return;
    event.preventDefault();
  }, { passive: false });
}

/** Within this of an end of what is drawn (px), more is brought in: older lines are read ahead of the finger. */
const NEAR_EDGE = 800;
/** The chat is at rest this long after its last scroll (ms): only then is anything put in above the lines in view. */
const REST_MS = 150;

/** The composer grows with its words up to this height (px), then scrolls. */
const COMPOSER_MAX = 160;
/** Within this of the bottom (px), the chat follows new lines and the keyboard. */
const NEAR_BOTTOM = 48;
/** Kept between a line brought into view and the composer (px): bare, and with the work pill or jump button over the chat. */
const CLEAR = 8;
const UNDER_PILL = 56;
/** How many of a chat's newest lines a question may be among for a tap on the bot's row to go to it. */
const NEWEST = 3;
/** Right after a message is taken, its chat is read at this gap until the reply shows, for this long at most (ms). */
const REPLY_GAP_MS = 250;
const REPLY_WAIT_MS = 3_000;
/** How long after a live host's last bot list read (or the open chat's last read) it is read again without a notice (ms). */
const SYNC_MS = 30_000;
/** The bot list while it is on screen (with the page in front): read again this soon. */
const LIST_SYNC_MS = 10_000;
/** A followed list or chat changes by itself; this often the computer is asked whether it is current. */
const CHECK_MS = 60_000;
/** Hidden longer than this, a connection is taken as likely gone (client.ts opens the second one at once). */
const AWAY_MS = 5_000;
/** How many lines of the chat on screen are followed. */
const FOLLOW_LINES = 60;
/** A chat opened again this soon after it was last on screen is gone straight back to (ms). */
const RETURN_MS = 30 * 60_000;
/** Chats read ahead of a tap, at most: those waiting for the user, then unread ones. */
const PRELOADS = 5;
const PRELOAD_DELAY_MS = 300;
/** The same chat is read ahead at most once in this long: one with new words all the time is not read at every list. */
const PRELOAD_GAP_MS = 60_000;
/** A second computer: a wide window with a mouse. Its keyboard sends with Enter and has the shortcuts. */
const DESKTOP = "(min-width: 900px) and (pointer: fine)";
/** A finger moving this far down the chat (px) puts the keyboard away. */
const DRAG_HIDES = 56;
/** The slide into a chat (remote.css); the class goes after it. */
const SLIDE_MS = 250;
/** After a failed catch-up read: tried again this long after, doubling each time, never more than the sync time (ms). */
const SYNC_RETRY_MS = 5_000;
/** A message whose outcome is not known is tried again this long after, doubling, never more than `SEND_MAX_MS`. */
const SEND_RETRY_MS = 1_000;
const SEND_MAX_MS = 16_000;
/** Older than this, a message is no longer sent again by itself (the host forgets an outcome after 7 days or 500). */
const SEND_AGE_MS = 24 * 60 * 60_000;
/** A connection state other than live is shown only once it has lasted this long (a short drop does not flash). */
const NOTE_MS = 400;
/** Chats kept in memory, and the lines a chat never seen asks for first (a newer agent; the rest follow at once). */
const CHATS = 30;
const FIRST_LINES = 15;
/** What the host takes of the user's own words for one question. */
const OTHER_CHARS = 1_000;
/** The visual viewport this much shorter than the page: an on-screen keyboard (a toolbar alone is less). */
const KEYBOARD_MIN = 150;

/** A search of the chats waits this long after the last keystroke; words shorter than this are not searched. */
const SEARCH_PAUSE_MS = 350, SEARCH_CHARS = 2;
/** Pages of older lines read to reach a line found, at most. */
const SEEK_PAGES = 300;

interface HostState { follows: Follows; /** Pushes are applied one after another. */ applying?: Promise<void>; peek?: boolean; pairing: Pairing; conn: HostConnection; state: ConnState; shown: ConnState; note: ReturnType<typeof setTimeout> | null; features: number; longSend: boolean; work?: boolean; prefs?: boolean; listAt?: number; listAsked?: number; bots: RemoteBot[]; waiting: RemoteWaiting[]; loaded: boolean; cut?: boolean;
  /** The list on screen is the one kept from before (no read has come yet): nothing in it can be acted on. */
  stored?: boolean;
  /** The bot ids of the last whole list read (a bot not in it keeps no chat). */
  listed?: ReadonlySet<string>;
}
const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
const T = zh ? {
  bots: "Bot 清單", live: "已連線", connecting: "連線中", offline: "離線", revoked: "已撤銷",
  pickBot: "選一個 bot", send: "送出", placeholder: "輸入訊息…", answerElsewhere: "請在電腦上回答",
  offlineDraft: "目前離線，沒有送出；已存成草稿", unconfirmed: "已送出、尚未確認", checking: "查回執中…", notDelivered: "沒有送達，文字留在草稿",
  answered: "已回答", over: "已不在等待回答", earlierAsk: "較早的提問", earlierAnswer: "若還沒回答，請在電腦上回答", pairTitle: "與這台電腦配對", deviceName: "裝置名稱", pairBtn: "配對", pairing: "配對中…", noHosts: "還沒有配對的電腦。在電腦上執行 pair，把它給的連結貼到上面。加到主畫面的 Botling 和 Safari 不共用配對，要各自配對一次。",
  pairNew: "配對一台電腦", pastePlaceholder: "貼上配對連結", badLink: "這不是配對連結；請貼上電腦 pair 給的整個連結", addHost: "加入電腦", listFailed: "讀不到 bot 清單", listCut: "清單太長，部分 worker 或待回答項目只在電腦上看得到",
  searchAll: "搜尋 bot 和訊息", seekFailed: "讀不到那則訊息，請在電腦上看", messages: "訊息", searching: "搜尋中", onlyPictures: "只能拖放照片", searchFailed: "搜尋失敗", moreHits: "只列出最新的結果", seeking: "讀取到那則訊息（點一下回到最新）", nextBot: "下一個等你的 bot：", workers: "workers", worked: (n: number) => `工作了 ${n} 步`, steps: "步驟", crew: (running: number) => `${running} 個 worker 執行中`, held: (held: number) => `${held} 個 worker 等待中`, mixed: (running: number, held: number) => `${running} 個執行中 · ${held} 個等待中`, waitingWord: "等待中", logWords: { earlier: "更早的步驟", loading: "讀取步驟", failed: "讀不到步驟", retry: "重試", offline: "離線中，連上後可看步驟", empty: "沒有步驟", task: "交辦內容", report: "回報" }, hosts: "電腦", cut: "（內容過長，已截斷）", more: "較早的訊息請在電腦上看", olderOffline: "離線中，連上後可看更早的訊息", olderFailed: "讀不到更早的訊息", olderLoading: "讀取更早的訊息", showFull: "顯示完整回報", hideFull: "隱藏完整回報",
  removeHost: "移除", failed: "沒有完成", running: "執行中", check: "查回執",
  unknownReceipt: "電腦還沒有這個動作的紀錄；仍未確認，不會自動重送", resendSame: "以同一請求再送", forget: "不再追蹤",
  answeredElsewhere: "這題已在電腦或其他裝置回答，畫面已更新", notAnswerable: "這題請在電腦上處理", notFound: "找不到這個 bot 或這一題",
  revokedShort: "此裝置已被撤銷", forgotten: "已不再追蹤；若對話裡沒有出現，可重新輸入",
  back: "返回 bot 清單", olderTarget: "這題在較早的訊息裡，這裡只看得到最近幾十行；請在電腦上回答", approvals: "個工具批准，請在電腦上處理",
  approvalOffline: "目前離線，沒有送出", approvalChanged: "這張批准卡已經變了，請看更新後的內容再按",
  onComputer: "請在電腦上處理", finishIme: "正在選字：請先完成選字再送出",
  queued: "等待連線後送出", sendingNote: "傳送中", retry: "再送一次", cancel: "取消（放回草稿）", dismiss: "關閉", latest: "跳到最新", loading: "讀取中", offlineEmpty: "離線中，還沒有這個對話的內容", stale: "先前的內容",
  recommended: "建議", sending: "送出中…", sent: (bot: string) => `已送出 · ${bot} 收到了`, earlier: "有較早的題目",
  searchBots: (n: number) => `搜尋 ${n} 個 bot`, search: "搜尋", pinned: "Pinned", idleFold: "Idle", botCount: (n: number) => `${n} 個`,
  writing: "Writing…", waitingPill: "等你回答", runningPill: (n: number) => `${n} worker 執行中`, subBots: (n: number) => `${n} 個子 bot`,
  waitingOn: "等待：",
  hostSub: (state: string, n: number) => `${state} · ${n} 個 bot`, otherHosts: (n: number) => `其他電腦有 ${n} 題`, yourPick: "等你選", single: "單選",
  minutes: (m: number) => `${m} 分`, hours: (h: number, m: number) => m ? `${h} 小時 ${m} 分` : `${h} 小時`,
  stop: "停止", stopping: "停止中…", stopQueued: "連上後停止", alreadyDone: "這則回覆已經完成了", alreadyAnswered: "這題已經回答過了", stopExpired: "停止指令等太久沒送出，已取消", sendWhenLive: "連上後送出",
  reconnecting: (at: string) => at ? `重新連線中 · ${at} 的內容` : "重新連線中", other: "其他…",
  addPicture: "加照片", removePicture: "移除照片", retryPicture: "再傳一次", tooMany: `一則訊息最多 ${MAX_PICTURES} 張照片`, noRoom: "這個瀏覽器的儲存空間已滿，沒有送出；內容還在",
  unreadable: "這張照片無法使用（這個瀏覽器讀不了）", tooLarge: "這張照片太大，無法使用", pictureGone: "這台裝置上的照片不見了，沒有送出",
  uploading: (percent: number) => `照片上傳中 ${percent}%`, pictureFailed: "照片沒有傳上去", noPictures: "電腦端還不能收照片（請更新）", engineOff: "這個 bot 已經沒有開這個引擎，沒有送出", noEngineChoice: "電腦上的 Botling 現在不能指定引擎，先不送出",
  removeAsk: (name: string, drafts: number, pending: number) => `從這台裝置移除「${name}」？會一併刪除這台裝置上該電腦的 ${drafts} 份草稿與 ${pending} 筆未確認動作。電腦那邊的配對要在電腦上撤銷。`,
} : {
  bots: "Bots", live: "Connected", connecting: "Connecting", offline: "Offline", revoked: "Revoked",
  pickBot: "Pick a bot", send: "Send", placeholder: "Message…", answerElsewhere: "Answer this on the computer",
  offlineDraft: "Offline: nothing was sent; kept as a draft", unconfirmed: "Sent, not confirmed yet", checking: "Checking its receipt…", notDelivered: "Not delivered; the words are back in the draft",
  answered: "Answered", over: "No longer waiting", earlierAsk: "Earlier question", earlierAnswer: "If not answered yet, answer it on the computer", pairTitle: "Pair with this computer", deviceName: "Device name", pairBtn: "Pair", pairing: "Pairing…", noHosts: "No paired computers yet. Run pair on a computer and paste the link it gives above. A Home Screen Botling keeps its own pairings, apart from Safari: pair each once.",
  pairNew: "Pair a computer", pastePlaceholder: "Paste the pairing link", badLink: "Not a pairing link; paste the whole link pair printed on the computer", addHost: "Add a computer", listFailed: "Could not read the bot list", listCut: "The list is long: some workers or waiting items show only on the computer",
  searchAll: "Search bots and messages", seekFailed: "Could not reach that message; see it on the computer", messages: "Messages", searching: "Searching", onlyPictures: "Only pictures can be dropped here", searchFailed: "Search failed", moreHits: "Only the newest results are listed", seeking: "Reading back to that message (tap for the latest)", nextBot: "Next bot waiting for you:", workers: "workers", worked: (n: number) => `Worked · ${n} ${n === 1 ? "step" : "steps"}`, steps: "Steps", crew: (running: number) => `${running} ${running === 1 ? "worker" : "workers"} running`, held: (held: number) => `${held} ${held === 1 ? "worker" : "workers"} waiting`, mixed: (running: number, held: number) => `${running} running · ${held} waiting`, waitingWord: "Waiting", logWords: { earlier: "Earlier steps", loading: "Loading steps", failed: "Could not load the steps", retry: "Retry", offline: "Offline: steps load once connected", empty: "No steps", task: "Task", report: "Report" }, hosts: "Computers", cut: "(too long; cut here)", more: "Older lines are on the computer", olderOffline: "Offline: older lines load once connected", olderFailed: "Could not load older lines", olderLoading: "Loading older lines", showFull: "Show the full report", hideFull: "Hide the full report",
  removeHost: "Remove", failed: "Not done", running: "Running", check: "Check",
  unknownReceipt: "The computer has no record of it yet; still unconfirmed, never resent on its own", resendSame: "Send again (same request)", forget: "Stop tracking",
  answeredElsewhere: "Already answered on the computer or another device; updated", notAnswerable: "Handle this one on the computer", notFound: "That bot or question is not there",
  revokedShort: "This device was revoked", forgotten: "No longer tracked; if it is not in the chat, type it again",
  back: "Back to bots", olderTarget: "This question is further back than the lines shown here; answer it on the computer", approvals: "tool approvals: handle them on the computer",
  approvalOffline: "Offline: nothing was sent", approvalChanged: "That approval card changed: read it again before answering",
  onComputer: "Handle this on the computer", finishIme: "Still composing: pick the characters first, then send",
  queued: "Waiting for the connection", sendingNote: "Sending", retry: "Send again", cancel: "Cancel (back to the draft)", dismiss: "Dismiss", latest: "Jump to latest", loading: "Loading", offlineEmpty: "Offline: nothing of this chat is here yet", stale: "Earlier content",
  recommended: "Recommended", sending: "Sending…", sent: (bot: string) => `Sent · ${bot} got it`, earlier: "Has earlier questions",
  searchBots: (n: number) => `Search ${n} bots`, search: "Search", pinned: "Pinned", idleFold: "Idle", botCount: (n: number) => `${n} bots`,
  writing: "Writing…", waitingPill: "Waiting on you", runningPill: (n: number) => `${n} running`, subBots: (n: number) => `${n} sub bots`,
  waitingOn: "Waiting: ",
  hostSub: (state: string, n: number) => `${state} · ${n} bots`, otherHosts: (n: number) => `${n} questions on other computers`, yourPick: "Your pick", single: "Single choice",
  minutes: (m: number) => `${m}m`, hours: (h: number, m: number) => m ? `${h}h ${m}m` : `${h}h`,
  stop: "Stop", stopping: "Stopping…", stopQueued: "Stops when connected", alreadyDone: "That reply had already finished", alreadyAnswered: "That question had already been answered", stopExpired: "A stop waited too long to be sent and was dropped", sendWhenLive: "Sends when connected",
  reconnecting: (at: string) => at ? `Reconnecting · as of ${at}` : "Reconnecting", other: "Other…",
  addPicture: "Add a picture", removePicture: "Remove the picture", retryPicture: "Upload again", tooMany: `At most ${MAX_PICTURES} pictures go with one message`, noRoom: "This browser's storage is full: not sent, everything is still here",
  unreadable: "This picture cannot be used (this browser cannot read it)", tooLarge: "This picture is too large to be used", pictureGone: "A picture is no longer on this device; nothing was sent",
  uploading: (percent: number) => `Uploading pictures ${percent}%`, pictureFailed: "A picture did not upload", noPictures: "The computer cannot take pictures yet (update it)", engineOff: "That engine is no longer on for this bot; nothing was sent", noEngineChoice: "The computer cannot choose the engine right now; not sent",
  removeAsk: (name: string, drafts: number, pending: number) => `Remove "${name}" from this device? Its ${drafts} draft(s) and ${pending} unconfirmed action(s) on this device go too. Revoke the pairing on the computer itself.`,
};

/** A host's refusal in the page's words. */
function errorText(error: { code: string; message: string } | undefined): string {
  switch (error?.code) {
    case "already_answered": return T.answeredElsewhere;
    case "not_answerable": return T.notAnswerable;
    case "not_found": return T.notFound;
    case "revoked": return T.revokedShort;
    case "offline": return T.offlineDraft;
    case "changed": return T.approvalChanged;
    case "engine_off": return T.engineOff;
    default: return error?.message ?? "";
  }
}

// The design's icons (.bot/artifacts/phone-redesign/index.html), one path each.
const ICON = {
  send: "M12 19V5M6 11l6-6 6 6",
  host: "M5 4h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM8 20h8M12 16v4",
  back: "m14 6-6 6 6 6",
  down: "m7 10 5 5 5-5",
  right: "m10 7 5 5-5 5",
  search: "M11 4.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zm9 15.5-4.2-4.2",
  remove: "M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12",
  add: "M12 5v14M5 12h14",
  check: "m5 12.5 4.5 4.5L19 7.5",
  link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
  choices: "M9 6h11M9 12h11M9 18h11M4.5 5.2v1.6M4.5 11.2v1.6M4.5 17.2v1.6",
  lock: "M7 11h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2zM8 11V8a4 4 0 0 1 8 0v3",
  cross: "M6 6l12 12M18 6 6 18",
  clock: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 8v4.5l3 2",
  alert: "M12 4 2.8 19.5h18.4zM12 10v4M12 17v.1",
  noNet: "M3 3l18 18M8.5 16.5a5 5 0 0 1 7 0M5 13a10 10 0 0 1 5-2.7M19 13a10 10 0 0 0-2-1.500M2 9.500a15 15 0 0 1 4-2.600M22 9.500A15 15 0 0 0 11 5.100M12 20h.01",
  edit: "M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4",
  again: "M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5",
  next: "m6 6 6 6-6 6M13 6l6 6-6 6",
  message: "M5 5h14a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 17h-8l-5 3.5V17H5a1.5 1.5 0 0 1-1.500-1.500v-9A1.500 1.500 0 0 1 5 5z",
};

/** Each engine's mark (16 × 16, the desktop's engine colours) and name, for its tooltip. */
const ENGINES: Record<string, { name: string; color: string; d: string; circle?: true }> = {
  claude: { name: "Claude", color: "#D97757", d: "M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2" },
  codex: { name: "Codex", color: "#6E9BFF", d: "M5.5 8h5", circle: true },
  agy: { name: "Antigravity", color: "#8B7CF6", d: "M8 2.2 13.8 13H2.2Z" },
};

/** A line as `ReadMarks` knows it at a chat's opening: a reply still being written then is not the finished one. */
const asOpened = (line: RemoteLine | undefined): string | undefined => line?.state === "streaming" ? `${line.id} streaming` : line?.id;

export class RemoteApp {
  readonly hosts = new Map<string, HostState>();
  hostId: string | null = null;
  botId: string | null = null;
  chat: RemoteChat | null = null;
  focus: string | null = null;
  /** A message for the user: about one host (shown only with it) or the page (`hostId` null). */
  notice: { text: string; hostId: string | null } | null = null;
  pairLink: PairLink | null = null;
  pairBusy = false;
  /** The pairing card is open for another host (with no host paired it is always there). */
  adding = false;
  /** The host menu is open. */
  menuOpen = false;
  /** What the search field holds: it filters the bot list. */
  query = "";
  /** Bots whose workers and sub bots show in the bot list (host/bot), and folds the user opened or closed. */
  private readonly showWorkers = new Set<string>();
  private readonly folds = new Map<string, boolean>();
  /** The open chat's lists of steps (worklog.ts). */
  private readonly logs: WorkLogs;
  /** Picks a decision of this tab went out with and was done (host/bot/message): the card says it was sent. */
  private readonly sent = new Map<string, number[]>();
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
  private waitingSend: WaitingSend | null = null;
  /** The composer's row for its long paste (paste-view.ts), and what it shows. */
  private readonly pasteRow: HTMLElement;
  private pasteDrawn = "";
  private pasteShown: string | null = null;
  /** The chat (host/bot) whose lines are on screen, to tell a first draw (open at the newest line) from an update. */
  private shownChat: string | null = null;
  /** `focus` came from a tap on a bot's row: it is gone to only when it is among the newest lines (NEWEST). */
  private rowFocus = false;
  /** Where the bot list was scrolled when a chat was opened over it (phone): the list and the chat share one scroll box. */
  private listAt = 0;
  /** The chat whose reply is being waited for: read at `REPLY_GAP_MS` until it shows, or `until`. */
  private awaited: { key: string; reply: string; until: number } | null = null;
  /** Unread counts seen here (read-state.ts). */
  private readonly marks = new ReadMarks();
  /** The lines drawn for the shown chat, by id, with what they were drawn from (unchanged lines are not rebuilt). */
  private readonly drawn = new Map<string, { sig: string; rest: string; el: HTMLElement }>();
  private viewportQueued = false;
  /** What the shown chat's newest line was, to tell new words from a redraw. */
  private news = "";
  /** Chats' lines last read, by host/bot (newest last), and each host's bot list entries by their hash. */
  private readonly chats = new Map<string, RemoteChat>();
  private readonly entries = new Map<string, Map<string, unknown>>();
  /** Chats (host/bot) shown from what was kept, not read since: their stop and questions cannot be acted on. */
  private readonly stored = new Set<string>();
  /** Messages taken or refused that are still shown, the chats (host/bot) whose messages are going out, their retries. */
  private echoes: Echo[] = [];
  private readonly pumping = new Set<string>();
  private pictureQueued = false;
  private readonly retries = new Map<string, { timer: ReturnType<typeof setTimeout> | null; fails: number }>();
  /** Messages the host holds but has not finished with (not sent again meanwhile). */
  private readonly held = new Set<string>();
  /** The chat's own lines each message was written after, so its own line is told from an older one like it. */
  private readonly before = new Map<string, Set<string>>();
  /** The message (its key) each line was taken to be: no other one takes it, after that bubble is gone too. */
  private readonly claims = new Map<string, string>();
  private readSeq = 0;
  /** When each chat (host/bot) was last read, to say how old what shows is. */
  private readonly readAt = new Map<string, number>();
  /** Turns (host/bot/turn) a stop was taken for: "stopping" until a read shows the turn over. */
  private readonly stopped = new Set<string>();
  /** When a turn (host/bot/turn) was first seen, for a host that does not say when it began. */
  private readonly seenAt = new Map<string, number>();
  private readonly stopPumps = new Set<string>();
  private readonly stopRetries = new Map<string, ReturnType<typeof setTimeout>>();
  /** The lines the user has had at the bottom of the chat, to count what came while reading further back. */
  private had = new Set<string>();
  private paintQueued = false;
  /** Charts in bot lines (render-card.ts): read when near the chat's visible part, shown in sandboxed frames. */
  private readonly cards: RenderCards;
  /** Component cards in bot lines (chat-card.ts). */
  private readonly chatCards: ChatCards;
  private readonly allowSheet: AllowSheet;
  private readonly pasteSheet: PasteSheet;
  /** A finger is on the scroll box: a redraw meanwhile does not pull the chat to its end (iOS stops a drag the page scrolls under). */
  private touching = false;
  /** The open chat's older lines (history.ts); null: none read, or no chat. */
  private past: Past | null = null;
  /** The chat has scrolled within the last `REST_MS`, and what waits for it to rest. */
  private rolling: ReturnType<typeof setTimeout> | null = null;
  private readonly resting: Array<() => void> = [];
  /** Chats (host/bot) whose only read so far is the first, short one: nothing older is read before the next. */
  private readonly partial = new Set<string>();
  /** The message whose copy and quote buttons show, and the words of a reply selected now. */
  private acted: string | null = null;
  /** What the search field's words found in the chats of one computer; null: nothing is searched. */
  private found: { hostId: string; query: string; state: "wait" | "done" | "failed"; hits: RemoteHit[]; more: boolean } | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  /** The search field holds words still being composed (Zhuyin, say): not searched until they are picked. */
  private searchComposing = false;
  /** A found line being read back to in the open chat. */
  private seek: { botId: string; id: string; busy: boolean } | null = null;
  private selected = "";
  private readonly pairName: HTMLInputElement;
  /** A pairing link pasted by hand: a Home Screen app has no address bar to open one (and keeps its own storage). */
  private readonly pairPaste: HTMLInputElement;
  private readonly pairCard: { card: HTMLElement; title: HTMLElement; button: HTMLButtonElement };
  /** The search field and the bot list's rows: built once, moved where they show (typing in the field is never cut). */
  private readonly searchInput: HTMLInputElement;
  private readonly searchBox: HTMLElement;
  private readonly botRows: HTMLElement;
  /** A wide window with no chat open. */
  private readonly pickHint = h("p", { class: "empty" }, T.pickBot);
  private readonly work: WorkPill;
  /** The user's own words typed as answers and not sent, per line (one per question): in memory only. */
  private readonly ownWords = new Map<string, string[]>();
  private composingAnswer = false;
  /** The question the head's pill last stepped to. */
  private stepped: string | null = null;
  private readonly history: ChatHistory;
  private readonly files: ChatFiles;
  private readonly widgets: WidgetsPanel;
  private readonly settings: SettingsPage;
  /** One bot's settings, over its chat (bot-settings.ts). */
  private readonly botPage: BotSettingsPage;
  /** The open bot's visual replies, at the composer (graphic.ts). */
  private readonly visual: VisualMode;
  /** The engine the open bot's messages go to, at the composer's left (engine-pick.ts). */
  private readonly engines: EnginePick;
  /** When the chat held was last asked for, by host and bot. */
  private readonly chatAsked = new Map<string, number>();
  /** The look chosen on the settings page (kept here too, so it holds when the browser keeps nothing). */
  private look: Prefs;
  private readonly pictures: Pictures;
  private readonly tray: Tray;
  /** The chat and its composer, in one box. */
  private readonly stack: HTMLElement;
  /**
   * Chats read ahead (host/bot): what the list said of each then, and when. Read again only when that changes, and not
   * within `PRELOAD_GAP_MS` (a read that came to nothing: `sig` empty, so again after that).
   */
  private readonly preloaded = new Map<string, { sig: string; at: number }>();
  private preloadTimer: ReturnType<typeof setTimeout> | null = null;
  private preloading = false;
  /** Since when the page has been in the background (null: in front). */
  private hiddenAt: number | null = null;
  /** The chat (host/bot) opened from the address or from last time, until a read or a list says it is there. */
  private restoring: string | null = null;
  /** What the address was last made to say. */
  private addressed = "";
  /** Times a message's pictures were uploaded again because the host no longer had them. */
  private readonly reuploads = new Map<string, number>();
  private readonly el: {
    strip: HTMLElement;
    app: HTMLElement; header: HTMLElement; side: HTMLElement; main: HTMLElement;
    pair: HTMLElement; notice: HTMLElement; unconfirmed: HTMLElement; empty: HTMLElement;
    pane: HTMLElement; pick: HTMLElement; lines: HTMLElement; composerBox: HTMLElement; jump: HTMLButtonElement;
    menu: HTMLElement; menuHosts: HTMLElement; menuPair: HTMLElement; menuFoot: HTMLElement; dim: HTMLElement;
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
    this.searchInput = h("input", { class: "search-input", type: "search", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "100", "aria-label": T.search });
    const typed = (): void => { this.query = this.searchInput.value; this.searchSoon(); this.render(); };
    this.searchInput.addEventListener("input", typed);
    this.searchInput.addEventListener("compositionstart", () => { this.searchComposing = true; });
    this.searchInput.addEventListener("compositionend", () => { this.searchComposing = false; typed(); });
    this.searchBox = h("label", { class: "search" }, svg(ICON.search, T.search), this.searchInput);
    this.botRows = h("div", { class: "bots" });
    const slot = (name: string) => h("div", { class: `slot ${name}` });
    const pane = h("section", { class: "pane pane-chat" });
    const pick = h("div", { class: "pick" });
    const lines = h("div", { class: "lines" });
    const jump = h("button", { class: "jump", title: T.latest, "aria-label": T.latest, onclick: () => this.toLatest() }, svg(ICON.down, T.latest), h("span", { class: "badge jump-count" }));
    jump.addEventListener("pointerdown", (event) => event.preventDefault());
    jump.hidden = true;
    this.work = new WorkPill(T, () => this.now(), () => { void this.stop(); }, () => this.openWork());
    this.logs = new WorkLogs({
      read: (spec, step) => this.hosts.get(spec.hostId)?.conn.call<WorkAnswer>("work.read", { botId: spec.botId, ...(spec.messageId ? { messageId: spec.messageId, ...this.beforeOf(spec.hostId, spec.botId, spec.messageId) } : { workerId: spec.workerId }), ...(step ? { step } : {}) }) ?? Promise.resolve({ ok: false as const, error: { code: "offline", message: "" } }),
      live: (hostId) => { const host = this.hosts.get(hostId); return host?.state === "live" && host.conn.work === true; },
      visible: () => this.visible(),
      keep: (change) => this.keepEnd(change),
      words: (text) => markdown(text),
    }, T.logWords);
    this.tray = new Tray(T.addPicture, (files) => { if (this.composer) void this.addPictures(this.composer, files); });
    this.tray.plus.addEventListener("pointerdown", (event) => event.preventDefault());
    this.pasteRow = h("div", { class: "paste-row" });
    this.pasteRow.hidden = true;
    this.pictures = new Pictures({
      ...deps.pictures,
      target: (hostId) => { const host = this.hosts.get(hostId); return host && host.state === "live" && host.features >= FEATURE_PICTURES ? host.conn : null; },
      wanted: (hostId) => this.deps.store.unconfirmed().flatMap((item) => item.hostId === hostId ? (item.pictures ?? []).map((picture) => picture.id) : []),
      changed: () => this.paintPictures(),
      settled: (hostId, botId) => { const host = this.hosts.get(hostId); if (host) void this.pump(host, botId); },
    });
    const quoting = h("button", { class: "quote-sel", title: ACTION_WORDS.selection, "aria-label": ACTION_WORDS.selection, onclick: () => this.quoteSelected() }, svg(QUOTE, ACTION_WORDS.selection));
    // The press leaves the selection where it is.
    quoting.addEventListener("pointerdown", (event) => event.preventDefault());
    quoting.hidden = true;
    lines.addEventListener("click", (event) => this.tapped(event));
    let dropping: ReturnType<typeof setTimeout> | null = null;
    root.ownerDocument.addEventListener("selectionchange", () => {
      if (dropping) clearTimeout(dropping);
      dropping = null;
      const words = selectedReply(lines);
      if (words) { this.selected = words; quoting.hidden = false; }
      // A press on the button may drop the selection first: the words stay for that moment.
      else dropping = setTimeout(() => { this.selected = ""; quoting.hidden = true; }, 300);
    });
    this.visual = new VisualMode({
      call: (hostId, args) => this.hosts.get(hostId)?.conn.call("bot.graphic", args) ?? Promise.resolve({ ok: false as const, error: { code: "offline", message: "" } }),
      listAgain: (hostId) => { const host = this.hosts.get(hostId); if (host) void this.loadHost(host); },
      say: (words, hostId) => { this.say(words, hostId); this.renderNotice(); },
      now: () => this.now(),
      changed: () => { this.render(); this.sendWaiting(); },
    });
    this.engines = new EnginePick({
      call: (hostId, args) => this.hosts.get(hostId)?.conn.call("bot.answer", args) ?? Promise.resolve({ ok: false as const, error: { code: "offline", message: "" } }),
      icon: (engine) => ({ name: ENGINES[engine]?.name ?? engine, icon: engineIcon(engine) }),
      chatAgain: (hostId, botId) => { if (hostId === this.hostId && botId === this.botId) this.refreshChat(); },
      say: (words, hostId) => { this.say(words, hostId); this.renderNotice(); },
      now: () => this.now(),
    });
    const composerBox = h("div", { class: "composer" }, this.visual.el, this.work.el, jump, this.pasteRow, this.tray.row, this.engines.el, this.tray.plus, quoting, send, this.tray.input);
    pane.append(pick, lines);
    const pair = slot("pair-slot"), notice = slot("notice-slot"), unconfirmed = slot("unconfirmed-slot"), empty = slot("empty-slot");
    const strip = slot("strip-slot");
    const main = h("main", { class: "main" }, strip, pair, notice, unconfirmed, empty, pane);
    const lifted = (event: Event) => { this.touching = ((event as TouchEvent).touches?.length ?? 0) > 0; if (!this.touching) this.rest(); };
    // The composer is below the scroll box, not in it (iOS bounces a scroll box's sticky children with its content).
    const stack = h("div", { class: "stack" }, main, composerBox);
    this.stack = stack;
    this.dragHidesKeyboard(main);
    // A finger on a chat still sliding in takes over (the edge swipe moves the same box).
    stack.addEventListener("touchstart", () => stack.classList.remove("sliding"), { passive: true });
    for (const area of [main, composerBox]) {
      area.addEventListener("touchstart", (event) => {
        this.touching = true;
        // A touch ends where it started, even off the page: a redraw may take that element away (the streaming last line).
        for (const type of ["touchend", "touchcancel"]) event.target?.addEventListener(type, lifted, { once: true, passive: true });
      }, { passive: true });
      for (const type of ["touchend", "touchcancel"]) area.addEventListener(type, lifted, { passive: true });
    }
    holdStill(composerBox);
    const header = h("header", { class: "top" });
    const side = h("nav", { class: "side", "aria-label": T.bots });
    const menuHosts = h("div", { class: "menu-hosts" });
    const menuPair = h("div", { class: "menu-pair" });
    const menuFoot = h("div", { class: "menu-foot" });
    // The host menu and its dimmer stay outside the header (redrawn on every update), so the paste field in it keeps its focus.
    const menu = h("div", { class: "host-menu", role: "menu", "aria-label": T.hosts }, menuHosts, menuPair, menuFoot);
    const dim = h("div", { class: "menu-dim", onclick: () => { this.menuOpen = false; this.adding = false; this.render(); } });
    // Read before the chat to go back to is chosen: a pairing link comes first.
    const fragment = deps.takeFragment();
    this.pairLink = parsePairLink(fragment);
    const back = this.wanted();
    this.history = new ChatHistory(deps.nav ?? null, () => this.closeChat(), back !== null && !this.wide());
    this.files = new ChatFiles({
      call: (hostId, args) => this.hosts.get(hostId)?.conn.call<FilePiece>("file.read", { ...args, ...this.beforeOf(hostId, args.botId, args.messageId) }) ?? Promise.resolve({ ok: false as const, error: { code: "offline", message: "" } }),
      host: (hostId) => { const host = this.hosts.get(hostId); return { live: host?.state === "live", files: host?.conn.files === true }; },
      scroller: () => main,
      onResize: (resize) => this.keepEnd(resize),
      history: this.history,
      loadPdf: deps.loadPdf,
    });
    this.settings = new SettingsPage({
      history: this.history,
      hosts: () => [...this.hosts.values()].map((host) => ({ id: host.pairing.hostId, name: host.pairing.hostName, state: host.shown, words: T[host.shown], expiresAt: host.pairing.expiresAt })),
      prefs: () => this.look,
      setPrefs: (prefs) => this.setLook(prefs),
      remove: (hostId) => this.askRemoveHost(hostId),
      adding: () => this.adding,
      toggleAdd: () => { this.adding = !this.adding; this.render(); },
      chats: { size: () => this.deps.offline?.size() ?? Promise.resolve(0), clear: () => this.clearKept() },
      confirm: (text) => (this.deps.confirm ?? ((words: string) => window.confirm(words)))(text),
      version: deps.version ?? "",
      ...(deps.checkUpdate ? { checkUpdate: deps.checkUpdate } : {}),
      changed: () => this.render(),
    });
    this.botPage = new BotSettingsPage({
      history: this.history,
      host: ({ hostId, botId }) => {
        const host = this.hosts.get(hostId);
        if (!host || host.state === "revoked" || (host.loaded && !host.stored && !host.cut && !host.bots.some((bot) => bot.id === botId))) return null;
        const live = host.state === "live" && host.conn.prefs;
        return { live, older: host.state === "live" && !host.conn.prefs, name: host.pairing.hostName, call: <T>(op: string, args: unknown) => host.conn.call<T>(op, args) };
      },
      engineIcon: (engine) => ({ name: ENGINES[engine]?.name ?? engine, icon: engineIcon(engine) }),
      listChanged: (hostId) => { const host = this.hosts.get(hostId); if (host) void this.loadHost(host); },
      changed: () => this.render(),
    });
    this.widgets = new WidgetsPanel({
      call: <T>(hostId: string, op: string, args: unknown) => this.hosts.get(hostId)?.conn.call<T>(op, args) ?? Promise.resolve({ ok: false as const, error: { code: "offline", message: "" } }),
      live: (hostId) => this.hosts.get(hostId)?.state === "live",
      theme: () => this.look.theme,
      canAllow: (hostId) => !!this.hosts.get(hostId)?.conn.allow,
      allow: (hostId, target, allowed) => this.allowSheet.show(hostId, target, allowed),
      ...(deps.inflate ? { inflate: deps.inflate } : {}),
    });
    this.allowSheet = new AllowSheet({
      call: <T>(hostId: string, op: string, args: unknown) => this.hosts.get(hostId)?.conn.call<T>(op, args) ?? Promise.resolve({ ok: false as const, error: { code: "offline", message: "" } }),
      live: (hostId) => this.hosts.get(hostId)?.state === "live",
      botName: (hostId, botId) => this.hosts.get(hostId)?.bots.find((bot) => bot.id === botId)?.name ?? "",
      opened: (close) => this.history.overlayOpened(close),
      closed: () => this.history.overlayClosed(),
      ...(deps.allowArmMs === undefined ? {} : { armMs: deps.allowArmMs }),
    });
    this.pasteSheet = new PasteSheet(this.history);
    const app = h("div", { class: "app" }, header, side, stack, this.widgets.el, dim, menu, this.settings.el, this.botPage.el, this.files.el, this.pasteSheet.el, this.allowSheet.el);
    main.addEventListener("scroll", () => {
      this.syncJump();
      if (this.rolling) clearTimeout(this.rolling);
      this.rolling = setTimeout(() => { this.rolling = null; this.rest(); }, REST_MS);
      this.edges();
    }, { passive: true });
    if (deps.standalone) {
      edgeSwipe(app, stack, () => this.botId !== null && !this.wide() && !this.files.open && !this.settings.open && !this.botPage.open && !this.widgets.open && !this.pasteSheet.open, () => this.closeChat());
      edgeSwipe(this.botPage.el, this.botPage.el, () => this.botPage.open, () => this.botPage.back());
      edgeSwipe(this.widgets.el, this.widgets.el, () => this.widgets.open && !this.settings.open && !this.botPage.open, () => this.closeWidgets());
      edgeSwipe(this.settings.el, this.settings.el, () => this.settings.open, () => this.settings.back());
      edgeSwipe(this.files.el, this.files.el, () => this.files.open, () => this.files.close());
      edgeSwipe(this.pasteSheet.el, this.pasteSheet.el, () => this.pasteSheet.open, () => this.pasteSheet.close());
    }
    this.el = { strip, app, header, side, main, pair, notice, unconfirmed, empty, pane, pick, lines, composerBox, jump, menu, menuHosts, menuPair, menuFoot, dim };
    // A chart that grows once loaded (its own height) pushes the chat's end down: a chat that was at its end stays there,
    // as for a new line (not under a finger; iOS has no scroll anchoring to do it).
    this.cards = new RenderCards(() => main, (resize) => this.keepEnd(resize), () => this.look.theme);
    onMathDraw((change) => this.keepEnd(change));
    this.chatCards = new ChatCards(() => main, {
      call: <T>(hostId: string, op: string, args: unknown) => this.hosts.get(hostId)?.conn.call<T>(op, args) ?? Promise.resolve({ ok: false as const, error: { code: "offline", message: "" } }),
      live: (hostId) => this.hosts.get(hostId)?.state === "live" && !this.kept(),
      pinned: (hostId, botId) => (this.hostId === hostId && this.chat?.botId === botId ? this.chat.pinned : undefined) ?? [],
      theme: () => this.look.theme,
      changed: () => { void this.read(true); },
      canAllow: (hostId) => !!this.hosts.get(hostId)?.conn.allow && !this.kept(),
      allow: (hostId, target, allowed) => this.allowSheet.show(hostId, target, allowed),
      openWidgets: () => this.openWidgets(),
      onResize: (resize) => this.keepEnd(resize),
      ...(deps.inflate ? { inflate: deps.inflate } : {}),
    } satisfies ChatCardsDeps);
    this.look = deps.store.prefs();
    applyLook(this.look, root.ownerDocument);
    // "System": the page follows the phone when it turns dark or light.
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") window.matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", () => applyLook(this.look, root.ownerDocument));
    root.replaceChildren(app);
    // A second computer: the bot list sits left of the chat (and moves when the window crosses 900 px).
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") window.matchMedia(WIDE).addEventListener?.("change", () => this.render());
    // Kept in the (hidden) paste field: if this pairing fails, trying again needs no new link.
    if (this.pairLink) this.pairPaste.value = fragment;
    for (const pairing of deps.store.pairings()) this.addHost(pairing);
    // Messages waiting for pictures kept from before this page opened go on once those are read.
    void this.pictures.ready.then(() => {
      // Left of a pairing removed as the page closed.
      this.pictures.keepOnly(new Set(deps.store.pairings().map((pairing) => pairing.hostId)));
      for (const hostId of this.hosts.keys()) this.wake(hostId);
    });
    this.hostId = this.hosts.keys().next().value ?? null;
    this.addressed = deps.address?.read() ?? "";
    this.listen(root.ownerDocument);
    this.render();
    if (back) {
      this.hostId = back.hostId;
      this.restoring = `${back.hostId}/${back.botId}`;
      this.openChat(back.botId, null, false, true);
    }
    void this.showKept();
    const viewport = deps.viewport !== undefined ? deps.viewport : typeof window !== "undefined" ? window.visualViewport ?? null : null;
    if (viewport) {
      const changed = () => this.viewportChanged(viewport);
      viewport.addEventListener("resize", changed);
      viewport.addEventListener("scroll", changed);
      this.followViewport(viewport);
    }
  }

  /**
   * The chat the page opens in: the one its address names, else the one on screen less than half an hour ago. None with a
   * pairing link to take, or for a computer this browser is not paired with (the list).
   */
  private wanted(): ChatAt | null {
    if (this.pairLink) return null;
    const address = this.deps.address?.read() ?? "";
    // A window that has been here before goes by its own record; only a new one takes the one all windows share.
    const own = this.deps.store.tabChat();
    const last = own === undefined ? this.deps.store.lastChat() : own;
    const at = address.startsWith("#chat=") ? parseChatAddress(address) : last && this.now() - last.at < RETURN_MS ? last : null;
    return at && this.deps.store.pairings().some((pairing) => pairing.hostId === at.hostId) ? at : null;
  }

  /** A second computer's window: wide, with a mouse. */
  private desktop(): boolean { return typeof window !== "undefined" && window.matchMedia?.(DESKTOP).matches === true; }

  /** The page-wide keys of a second computer, and files or links let go over the page. */
  private listen(doc: Document): void {
    doc.addEventListener("keydown", (event) => this.shortcut(event));
    // Never the browser's own way with them: a dropped file or link would open in this tab and the page be gone.
    const taken = (event: DragEvent): boolean => {
      const types = [...(event.dataTransfer?.types ?? [])];
      if (types.includes("Files")) return true;
      // A link let go in a field is its words.
      return types.includes("text/uri-list") && !(event.target instanceof Element && event.target.closest("textarea, input"));
    };
    doc.addEventListener("dragover", (event) => {
      if (!taken(event)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = "copy";
    });
    doc.addEventListener("drop", (event) => {
      if (!taken(event)) return;
      event.preventDefault();
      this.dropped([...(event.dataTransfer!.files ?? [])]);
    });
  }

  /** Pictures dropped on an open chat go the way chosen ones do; anything else is refused with a note. */
  private dropped(files: File[]): void {
    const composer = this.composer;
    const open = composer?.live && !this.settings.open && !this.botPage.open && !this.widgets.open ? composer : null;
    const pictures = files.filter((file) => file.type.startsWith("image/"));
    if (open && pictures.length) {
      if ((this.hosts.get(open.hostId)?.features ?? 0) >= FEATURE_PICTURES) void this.addPictures(open, pictures);
      else this.say(T.noPictures, open.hostId);
    }
    if (pictures.length < files.length || !files.length) this.say(T.onlyPictures, null);
    this.renderNotice();
  }

  /**
   * Cmd/Ctrl+K: search; Alt+Up/Down: the bot above or below; Cmd/Ctrl+,: settings. None while words are composed. In a
   * field with words, Alt+Up/Down stays the system's (a paragraph up or down); under a file preview no bot changes.
   */
  private shortcut(event: KeyboardEvent): void {
    // Under the paste window nothing opens: its entry in the history stays the top one.
    if (event.defaultPrevented || this.pasteSheet.open || !this.el.app.isConnected || !this.desktop()) return;
    if (event.isComposing || event.keyCode === 229 || this.composer?.composing || this.searchComposing || this.composingAnswer) return;
    const command = event.metaKey || event.ctrlKey;
    if (command && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      this.searchInput.focus();
      this.searchInput.select();
    } else if (event.altKey && !command && !event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      const at = event.target;
      if (this.files.open || ((at instanceof HTMLTextAreaElement || at instanceof HTMLInputElement) && at.value !== "")) return;
      event.preventDefault();
      this.stepBot(event.key === "ArrowUp" ? -1 : 1);
    } else if (command && event.key === ",") {
      event.preventDefault();
      this.settings.show();
    }
  }

  /** The bot above or below the open one, as the list shows them (folded ones are passed over), around the ends. */
  private stepBot(by: 1 | -1): void {
    const host = this.current;
    if (!host) return;
    const ids = [...this.botRows.querySelectorAll<HTMLElement>(".bot-line > .bot, .sub-bot")].filter((row) => !row.closest("details:not([open])"))
      .map((row) => row.closest<HTMLElement>("[data-bot]")!.dataset.bot!);
    if (!ids.length) return;
    const at = this.botId === null ? -1 : ids.indexOf(this.botId);
    this.openBot(host, ids[at < 0 ? (by > 0 ? 0 : ids.length - 1) : (at + by + ids.length) % ids.length]!);
  }

  /** A second computer can type at once: unless a field, a card or selected words have the user's attention. */
  private focusComposer(): void {
    const composer = this.composer;
    if (!composer || !this.desktop()) return;
    const doc = this.el.app.ownerDocument;
    const at = doc.activeElement;
    if (at && at !== composer.el && (at.matches("input, textarea, select") || at.closest(".ic, .approval"))) return;
    if (doc.getSelection?.()?.isCollapsed === false) return;
    composer.el.focus({ preventScroll: true });
  }

  /** A finger drawing the chat down a little puts the keyboard away. Up never does: the composer stays where it is. */
  private dragHidesKeyboard(main: HTMLElement): void {
    let from: { x: number; y: number } | null = null;
    main.addEventListener("touchstart", (event) => {
      const touch = event.touches?.[0];
      // Not in a box that scrolls by itself, nor on a field.
      const own = event.target instanceof Element && event.target.closest(".log-box, pre, .md-table, .math, input, textarea");
      from = touch && event.touches.length === 1 && !own ? { x: touch.clientX, y: touch.clientY } : null;
    }, { passive: true });
    main.addEventListener("touchmove", (event) => {
      const touch = event.touches?.[0];
      if (!from || !touch || event.touches.length !== 1) { from = null; return; }
      const down = touch.clientY - from.y;
      if (down < DRAG_HIDES || down < Math.abs(touch.clientX - from.x) * 1.5) return;
      from = null;
      const at = main.ownerDocument.activeElement;
      if (this.composer?.composing || this.composingAnswer) return;
      if (at instanceof HTMLElement && at.matches(".composer-input, .other-input")) at.blur();
    }, { passive: true });
  }

  /** The visual viewport moved or resized (the soft keyboard): followed once per frame. */
  private viewportChanged(viewport: ViewportLike): void {
    if (this.viewportQueued) return;
    this.viewportQueued = true;
    const frame = this.deps.frame ?? ((run: () => void) => { requestAnimationFrame(() => run()); });
    frame(() => { this.viewportQueued = false; this.followViewport(viewport); });
  }

  /**
   * The page takes the visual viewport's height, and with the keyboard up its offset (where the browser scrolled it),
   * only at scale 1 (zoomed in, the layout is left alone). A chat read at its bottom stays at its bottom, unless a
   * finger is on it; the bot list is never moved. With no keyboard an offset is the browser's rubber band: following
   * it would move the page against the finger.
   */
  private followViewport(viewport: ViewportLike): void {
    const style = this.el.app.style;
    if (viewport.scale !== 1) { style.removeProperty("--vv-height"); style.removeProperty("--vv-top"); this.el.app.classList.remove("kb"); return; }
    const follow = this.botId !== null && !this.touching && this.nearBottom();
    // The keyboard is up (it covers the layout viewport's end, the home indicator with it): no room is kept for that.
    const keyboard = this.el.app.ownerDocument.documentElement.clientHeight - viewport.height > KEYBOARD_MIN;
    style.setProperty("--vv-height", `${Math.round(viewport.height)}px`);
    style.setProperty("--vv-top", `${keyboard ? Math.round(viewport.offsetTop) : 0}px`);
    this.el.app.classList.toggle("kb", keyboard);
    if (follow) this.el.main.scrollTop = this.el.main.scrollHeight;
    this.revealField();
  }

  private nearBottom(): boolean {
    const main = this.el.main;
    return !this.past?.end && main.scrollHeight - main.scrollTop - main.clientHeight < NEAR_BOTTOM;
  }

  /** A choice made on the settings page: kept, and on screen at once. */
  private setLook(prefs: Prefs): void {
    const old = this.look;
    this.look = prefs;
    this.deps.store.setPrefs(prefs);
    // Words of another size move the chat: one at its end stays there.
    this.keepEnd(() => {
      applyLook(prefs, this.el.app.ownerDocument);
      if (this.composer) this.fit(this.composer.el);
    });
    if (old.theme !== prefs.theme) { this.cards.retheme(); this.chatCards.retheme(); this.widgets.retheme(); }
    this.render();
  }

  /** The kept bot lists and chats go, from the browser and from what is on screen from it; what a host has said stays. */
  private async clearKept(): Promise<boolean> {
    if (this.deps.offline && !(await this.deps.offline.clear())) return false;
    for (const key of this.stored) {
      this.chats.delete(key);
      this.readAt.delete(key);
      if (key === `${this.hostId}/${this.botId}`) this.chat = null;
    }
    this.stored.clear();
    for (const [hostId, host] of this.hosts) {
      if (!host.stored) continue;
      host.bots = []; host.waiting = []; host.loaded = host.stored = false;
      delete host.listAt;
      this.entries.delete(hostId);
    }
    this.render();
    return true;
  }

  private addHost(pairing: Pairing): void {
    this.hosts.get(pairing.hostId)?.conn.stop();
    this.disarmSync(pairing.hostId);
    this.entries.delete(pairing.hostId);
    const host: HostState = { pairing, state: "connecting", shown: "connecting", note: null, features: 0, longSend: this.deps.store.longSend(pairing.hostId), bots: [], waiting: [], loaded: false, conn: null as unknown as HostConnection, follows: null as unknown as Follows };
    host.follows = new Follows(() => host.conn);
    host.conn = this.deps.connect(pairing, {
      url: this.deps.url,
      onState: (state) => {
        host.state = state;
        this.noteState(host);
        if (state === "revoked") {
          this.forgetChats(pairing.hostId);
          this.deps.store.forgetLast(pairing.hostId);
          void this.deps.offline?.purge(pairing, "revoked");
          host.bots = []; host.waiting = []; host.loaded = host.stored = false;
          if (this.hostId === pairing.hostId) this.chat = null;
          this.say(`${pairing.hostName}: ${T.revoked}`, null);
        }
        if (state === "live") { void this.deps.offline?.revive(pairing); host.features = host.conn.features ?? 0; host.longSend = host.conn.longSend === true; this.deps.store.setLongSend(pairing.hostId, host.longSend); host.work = host.conn.work; host.prefs = host.conn.prefs; this.armSync(host); this.wake(pairing.hostId); }
        else if (this.hosts.get(pairing.hostId) === host) { this.disarmSync(pairing.hostId); this.disarmChat(pairing.hostId); }
        this.render();
      },
      onChanged: (bots) => this.onChanged(host, bots),
      onLive: (live) => this.onLive(host, live),
      onPush: (frame) => this.onPush(host, frame),
    });
    this.hosts.set(pairing.hostId, host);
    host.conn.start();
  }

  /**
   * The page came back to the front or the network returned: each connection is checked, and each live host read at
   * once (bot list, and the open chat of the host shown). Several events at once read once: a read still out is not
   * asked again.
   */
  resume(away = false): void {
    const gone = away || (this.hiddenAt !== null && this.now() - this.hiddenAt >= AWAY_MS);
    this.hiddenAt = null;
    this.marks.retry();
    for (const host of this.hosts.values()) {
      host.conn.resume(gone);
      this.syncHost(host, true);
      this.wake(host.pairing.hostId);
    }
    this.syncWatch();
  }

  /** The browser says the network is gone. */
  netDown(): void {
    for (const host of this.hosts.values()) host.conn.netDown?.();
  }

  /** The page went to the background: no catch-up reads until it is back (`resume`). */
  pause(): void {
    this.touching = false; // a touch the page never heard end (it went away mid-touch) is over
    this.hiddenAt ??= this.now();
    this.keepLast();
    for (const hostId of [...this.syncTimers.keys()]) this.disarmSync(hostId);
    this.disarmChat();
    this.syncWatch();
    // Nothing is sent to a page nobody sees: back, it says what it holds and gets what differs.
    for (const host of this.hosts.values()) { host.follows.stop("list"); host.follows.stop("chat"); }
    void this.deps.offline?.flush();
  }

  /** What was kept of each host, shown until it is read: never over anything a host has said since the page opened. */
  private async showKept(): Promise<void> {
    if (!this.deps.offline) return;
    let kept: Map<string, Stored>;
    try { kept = await this.deps.offline.load([...this.hosts.values()].map((host) => host.pairing)); } catch { return; }
    for (const [hostId, stored] of kept) {
      const host = this.hosts.get(hostId);
      if (!host || host.state === "revoked" || host.pairing.deviceId !== stored.device) continue;
      if (stored.list && host.listAt === undefined) {
        const bots = stored.list.bots as unknown as Array<RemoteBot & Same>;
        const waiting = stored.list.waiting as unknown as Array<RemoteWaiting & Same>;
        this.entries.set(hostId, new Map<string, unknown>([...bots, ...waiting].filter((item) => item.h).map((item) => [item.h, item])));
        // Nothing of it is shown as going on now.
        host.bots = bots.map((bot) => ({ ...bot, working: false, doing: null, job: null, workers: [] }));
        host.waiting = waiting;
        host.cut = stored.list.cut;
        host.listAt = stored.list.at;
        host.loaded = host.stored = true;
      }
      for (const { botId, at, chat } of stored.chats) {
        const key = `${hostId}/${botId}`;
        if (this.chats.has(key) || (host.listed && !host.listed.has(botId))) continue;
        this.keepChat(key, chat as unknown as RemoteChat);
        this.stored.add(key);
        this.readAt.set(key, at);
      }
    }
    if (this.botId && !this.chat) this.chat = this.chats.get(`${this.hostId}/${this.botId}`) ?? null;
    this.render();
  }

  /** The dot and the words for a host's connection follow it at once when live, else only after `NOTE_MS`. */
  private noteState(host: HostState): void {
    if (host.note) clearTimeout(host.note);
    host.note = null;
    if (host.state === "live" || host.state === "revoked") { host.shown = host.state; return; }
    host.note = setTimeout(() => {
      host.note = null;
      host.shown = host.state;
      if (this.hosts.get(host.pairing.hostId) === host) this.render();
    }, NOTE_MS);
  }

  /** Tells each host which chat is on screen (its running reply then comes as it is written). */
  private syncWatch(): void {
    for (const host of this.hosts.values()) {
      const shown = this.visible() && this.current === host;
      host.conn.watch?.(shown ? this.botId : null);
    }
  }

  /** A watched chat's reply grew: that line alone is changed, and drawn with the next frame. */
  private onLive(host: HostState, live: { botId: string; messageId: string; at: number; text: string }): void {
    const key = `${host.pairing.hostId}/${live.botId}`;
    // The reply is coming as running text: nothing to read sooner for.
    if (this.awaited?.key === key) this.awaited = null;
    const chat = this.chats.get(key);
    if (this.hosts.get(host.pairing.hostId) !== host || !chat) return;
    let line = chat.lines.find((item) => item.id === live.messageId);
    if (!line && live.at === 0) {
      line = { id: live.messageId, role: "bot", text: "", time: "", state: "streaming", cut: false };
      chat.lines.push(line);
    }
    // Something in between was missed: read the chat.
    if (!line || live.at > line.text.length) { if (this.showing(host, live.botId)) void this.readChat(); return; }
    line.text = line.text.slice(0, live.at) + live.text;
    line.state = "streaming";
    delete line.h; // no longer what the host hashed
    if (this.showing(host, live.botId)) this.paint();
  }

  /** The open chat's lines drawn again, at most once a frame. */
  private paint(): void {
    if (this.paintQueued) return;
    this.paintQueued = true;
    const frame = this.deps.frame ?? ((run: () => void) => { requestAnimationFrame(() => run()); });
    frame(() => { this.paintQueued = false; this.renderChat(this.current); });
  }

  private toLatest(): void {
    this.seek = null;
    if (this.past?.end) { this.past.end = null; this.renderChat(this.current); }
    this.el.main.scrollTop = this.el.main.scrollHeight;
    this.hadAll();
    this.syncJump();
  }

  // ----------------------------------------------------------------------------------------------
  // Older lines (history.ts): read a page at a time as the start of what is drawn comes near, and put in only while the
  // chat is at rest, with the first line in view held where it is (a scroll set under a finger or a fling jumps on iOS).

  /** The open chat's older lines, made when first needed. */
  private pastOf(key: string): Past {
    if (this.past?.key !== key) this.past = new Past(key);
    return this.past;
  }

  /** The chat at rest: nothing moving it, no finger on it. */
  private atRest(): Promise<void> {
    return this.rolling || this.touching ? new Promise((resolve) => this.resting.push(resolve)) : Promise.resolve();
  }

  private rest(): void {
    if (this.rolling || this.touching) return;
    for (const run of this.resting.splice(0)) run();
    this.edges();
  }

  /** Brings in what is near an end of what is drawn: held lines at once (at rest), older ones from the host. */
  private edges(): void {
    const host = this.current, botId = this.botId, chat = this.chat;
    if (this.seek || !host || !botId || chat?.botId !== botId || this.widgets.open || this.settings.open || this.botPage.open) return;
    const past = this.pastOf(`${host.pairing.hostId}/${botId}`);
    const main = this.el.main;
    const all = this.chatLines(chat, host);
    const still = !this.rolling && !this.touching;
    if (past.end && main.scrollHeight - main.scrollTop - main.clientHeight < NEAR_EDGE) {
      if (still && past.shift(all, 1)) this.renderChat(host);
      return;
    }
    if (main.scrollTop >= NEAR_EDGE) return;
    if (past.window(all).start > 0) {
      if (still && past.shift(all, -1)) this.renderChat(host);
    } else void this.loadOlder(host, past);
  }

  private async loadOlder(host: HostState, past: Past, limit = PAGE): Promise<void> {
    const botId = this.botId!, chat = this.chat;
    if (!chat || past.loading || past.failed || past.full || host.state !== "live" || !host.conn.history || this.kept() || this.partial.has(past.key) || !past.more(chat)) return;
    const cursor = past.cursor(chat);
    if (cursor === undefined) return;
    past.loading = true;
    this.renderChat(host);
    const answer = await host.conn.call<{ lines: RemoteLine[]; more: boolean }>("chat.older", { botId, before: cursor, limit });
    const open = () => this.past === past && this.showing(host, botId);
    if (answer.ok && open()) await this.atRest();
    past.loading = false;
    if (!open()) return;
    // The line it went back from is gone (the chat was cleared or edited): start over from the newest.
    if (!answer.ok && answer.error.code === "not_found" && past.lines.length) past.reset();
    else if (!answer.ok) past.failed = true;
    else if (this.chat) past.add(this.chat, cursor, answer.result);
    this.renderChat(host);
    // Still not far enough above the lines in view (a page of short lines): the next one.
    if (answer.ok) queueMicrotask(() => this.edges());
  }

  // ----------------------------------------------------------------------------------------------
  // Searching the chats (`chat.search`): the list's field, a short pause after the last keystroke; an answer to words
  // no longer asked for is dropped. A found line further back is read back to as older lines are.

  private searchSoon(): void {
    if (this.searchComposing) return;
    const host = this.current, query = this.query.trim();
    if (!host || query.length < SEARCH_CHARS || !host.conn.search) { clearTimeout(this.searchTimer); this.found = null; return; }
    // The same words (a space typed after them): what is waiting or found stands.
    if (this.found?.query === query && this.found.hostId === host.pairing.hostId && this.found.state !== "failed") return;
    clearTimeout(this.searchTimer);
    const want = { hostId: host.pairing.hostId, query, state: "wait" as const, hits: [], more: false };
    this.found = want;
    this.searchTimer = setTimeout(() => { void this.searchChats(); }, SEARCH_PAUSE_MS);
  }

  private async searchChats(): Promise<void> {
    const want = this.found, host = this.current;
    if (!want || !host || host.pairing.hostId !== want.hostId) return;
    const answer = await host.conn.call<{ hits: RemoteHit[]; more: boolean; superseded?: true }>("chat.search", { query: want.query });
    if (this.found !== want) return;
    if (answer.ok && !answer.result.superseded) Object.assign(want, { state: "done", hits: answer.result.hits, more: answer.result.more });
    else want.state = "failed";
    this.render();
  }

  /** The message results under the bots the words name: none where the host does not search. */
  private foundRows(host: HostState): Node[] {
    if (host.state !== "live" || !host.conn.search) return [];
    // The computer was changed, or came back, under the words.
    if (this.found?.hostId !== host.pairing.hostId) this.searchSoon();
    const found = this.found;
    if (!found || found.hostId !== host.pairing.hostId) return [];
    if (found.state === "wait") return [h("p", { class: "found-state", role: "status", "aria-label": T.searching }, spinner())];
    if (found.state === "failed") {
      return [h("p", { class: "found-state" }, h("button", { class: "older-retry", title: T.retry, "aria-label": `${T.searchFailed} ${T.retry}`, onclick: () => { this.searchSoon(); this.render(); } }, svg(ICON.again, T.retry), h("span", {}, T.searchFailed)))];
    }
    if (!found.hits.length) return [];
    const now = this.now();
    const rows = found.hits.map((hit) => {
      const bot = host.bots.find((item) => item.id === hit.botId);
      // `data-key`: a row kept in place keeps its tap.
      return h("button", { class: "hit", "data-key": `${host.pairing.hostId}/${hit.botId}/${hit.id}`, onclick: () => this.openHit(host, hit) },
        h("span", { class: "avatar" }, face(bot?.avatar ?? "", { color: bot?.color ?? null, asleep: true })),
        h("span", { class: "bot-name" }, bot?.name ?? hit.botId), h("span", { class: "bot-time" }, rowTime(hit.time, now, zh)),
        h("span", { class: "hit-text" }, untagged(hit.before), h("mark", {}, hit.match), untagged(hit.after)));
    });
    return [h("div", { class: "bot-group hits", "data-wrap": "hits" }, h("div", { class: "sec", title: T.messages }, svg(ICON.message, T.messages)), ...rows,
      found.more ? h("p", { class: "more" }, T.moreHits) : null)];
  }

  private openHit(host: HostState, hit: RemoteHit): void {
    this.openChat(hit.botId);
    this.seek = { botId: hit.botId, id: hit.id, busy: false };
    // Read back from a fresh read, not from the lines last seen.
    if (host.state === "live") this.chat = null;
    this.render();
  }

  /** Reads older pages until the found line is held, then shows it. Redrawing calls it again while it has to wait. */
  private async seekLine(host: HostState): Promise<void> {
    const seek = this.seek;
    if (!seek || seek.busy || this.botId !== seek.botId || this.chat?.botId !== seek.botId) return;
    const key = `${host.pairing.hostId}/${seek.botId}`;
    if (this.partial.has(key)) return;
    seek.busy = true;
    const open = () => this.seek === seek && this.showing(host, seek.botId);
    let stalls = 0;
    for (let page = 0; page < SEEK_PAGES && open() && this.chat; page++) {
      const past = this.pastOf(key);
      const all = this.chatLines(this.chat, host);
      const at = all.findIndex((line) => line.id === seek.id);
      if (at >= 0) {
        past.end = at + DRAWN / 2 < all.length ? all[at + DRAWN / 2]!.id : null;
        this.renderChat(host);
        const target = [...this.el.lines.querySelectorAll<HTMLElement>("[data-line]")].find((el) => el.dataset.line === seek.id);
        this.seek = null;
        if (target) { this.stepped = seek.id; this.reveal(target); }
        this.syncJump();
        return;
      }
      // Another read of older lines is out: its redraw comes back here.
      if (past.loading) { seek.busy = false; return; }
      if (!past.more(this.chat) || past.full || past.failed || !host.conn.history) break;
      const held = past.lines.length;
      await this.loadOlder(host, past, SEEK_PAGE);
      stalls = past.lines.length === held ? stalls + 1 : 0;
      if (stalls > 2) break;
    }
    if (!open()) return;
    this.seek = null;
    this.say(T.seekFailed, host.pairing.hostId);
    this.render();
  }

  /** The line after an older one, which `render.get` and `file.read` name to find it (nothing for a newest line). */
  private beforeOf(hostId: string, botId: string, messageId: string): { before?: string } {
    const past = this.past, chat = this.chat;
    if (!past?.lines.length || past.key !== `${hostId}/${botId}` || chat?.botId !== botId) return {};
    const all = past.all(chat);
    const at = all.findIndex((line) => line.id === messageId);
    const next = at < 0 ? undefined : all[at + 1];
    return next && past.lines.some((line) => line.id === messageId) ? { before: next.id } : {};
  }

  /** What is above the first line drawn: nothing at the chat's start; else a loading mark, or why there is no more. */
  private olderRow(chat: RemoteChat, host: HostState, drawnFrom: number): { sig: string; make: () => HTMLElement } | null {
    const past = this.past?.key === `${host.pairing.hostId}/${chat.botId}` ? this.past : null;
    const more = past ? past.more(chat) : chat.more;
    if (!more && drawnFrom === 0) return null;
    const note = (sig: string, words: string) => ({ sig, make: () => h("p", { class: "more" }, words) });
    if (drawnFrom === 0) {
      if (host.state === "live" ? !host.conn.history : false) return note("computer", T.more);
      if (past?.full) return note("full", T.more);
      if (host.state === "offline") return note("offline", T.olderOffline);
      if (past?.failed) return { sig: "failed", make: () => h("p", { class: "older" }, h("button", { class: "older-retry", title: T.retry, "aria-label": `${T.olderFailed} ${T.retry}`, onclick: () => { past.failed = false; void this.loadOlder(host, past); } }, svg(ICON.again, T.retry), h("span", {}, T.olderFailed))) };
    }
    const loading = past?.loading === true && drawnFrom === 0;
    return { sig: loading ? "loading" : "waiting", make: () => h("p", { class: "older", role: "status", ...(loading ? { "aria-label": T.olderLoading } : {}) }, loading ? spinner() : null) };
  }

  // ----------------------------------------------------------------------------------------------
  // Copy and quote (actions.ts): a tap on a message shows its buttons; a selection in a reply shows one in the composer.

  private tapped(event: Event): void {
    const target = event.target as Element;
    const chip = target.closest(".paste-chip");
    if (chip) { this.openSentPaste(chip); return; }
    const button = target.closest("button.act");
    if (button) {
      const code = button.closest(".code-wrap")?.querySelector("pre");
      if (button.getAttribute("data-act") === "code") { if (code) void copy(code.textContent ?? "", button); return; }
      const id = button.closest<HTMLElement>("[data-line]")?.dataset.line;
      const host = this.current;
      const line = host && this.chat ? this.chatLines(this.chat, host).find((item) => item.id === id) : undefined;
      if (!line) return;
      // A paste is copied with the words it went with, without the tag it travelled in.
      const words = line.role === "bot" ? spoken(line.text) : line.role === "user" ? Object.values(sentPaste(line)).filter(Boolean).join("\n\n") : line.text;
      // A long message comes cut: what is copied says so.
      if (button.getAttribute("data-act") === "copy") void copy(line.cut ? `${words}\n${T.cut}` : words, button);
      else { this.acted = null; this.quoteInto(words); this.renderChat(host); }
      return;
    }
    // Anything that does something of its own keeps its tap, and a tap that ends a selection shows nothing.
    if (target.closest("a, button, input, textarea, summary, label, pre, table, .log, .render-card, .file-pic, .file-place, .ic, .approval, .shots")) return;
    if (target.ownerDocument.getSelection?.()?.isCollapsed === false) return;
    const line = target.closest<HTMLElement>(".line.role-bot[data-line], .line.role-user[data-line]");
    if (!line) return;
    this.acted = this.acted === line.dataset.line ? null : line.dataset.line!;
    this.renderChat(this.current);
    const row = this.el.lines.querySelector(".line-actions");
    if (row) {
      const over = row.getBoundingClientRect().bottom - this.clearBottom();
      if (over > 0) this.el.main.scrollTop += over;
    }
  }

  /** A tap on the chip of a sent or waiting message: its paste in the window, to read and copy. */
  private openSentPaste(chip: Element): void {
    const host = this.current;
    const botId = this.botId;
    if (!host || !botId) return;
    const out = chip.closest<HTMLElement>("[data-out]")?.dataset.out;
    const id = chip.closest<HTMLElement>("[data-line]")?.dataset.line;
    const chat = this.chat?.botId === botId ? this.chat : null;
    const line = out === undefined && chat ? this.chatLines(chat, host).find((item) => item.id === id) : undefined;
    const mine = out === undefined ? undefined : this.outgoing(host.pairing.hostId, botId, chat).find((item) => item.key === out);
    const pasted = line ? sentPaste(line).pasted : mine ? splitPasted(mine.text).pasted : null;
    if (pasted === null) return;
    this.pasteSheet.show({ chat: `${host.pairing.hostId}/${botId}`, read: () => pasted, ...(line?.cut ? { cut: T.cut } : {}) });
  }

  private quoteSelected(): void {
    if (!this.selected) return;
    this.quoteInto(this.selected);
    this.el.lines.ownerDocument.getSelection?.()?.removeAllRanges();
  }

  private quoteInto(words: string): void {
    const composer = this.composer;
    if (!composer?.live || !words.trim()) return;
    if (composer.composing) { this.stillComposing(composer); return; }
    const next = quoteAppend(composer.el.value, quoteOf(words));
    this.composerResize(() => { composer.el.value = next; this.fit(composer.el); this.renderPaste(); });
    this.saveDraft(composer);
    composer.el.focus();
    composer.el.setSelectionRange(next.length, next.length);
    composer.el.scrollTop = composer.el.scrollHeight;
  }

  /** The pill's words: the running reply's steps, else the bot's workers, opened or closed where they are in the chat. */
  private openWork(): void {
    const host = this.current, chat = this.chat, botId = this.botId;
    if (!host?.work || !botId || chat?.botId !== botId) return;
    const running = chat.running;
    if (running) {
      if (this.past?.end) { this.past.end = null; this.renderChat(host); }
      const log = this.logs.find(host.pairing.hostId, botId, running.replyId);
      if (!log) return;
      log.toggle();
      if (log.open) this.reveal(log.el);
    } else {
      const key = `${host.pairing.hostId}/${botId}/crew`;
      const open = !this.folds.get(key);
      this.folds.set(key, open);
      if (this.past?.end) this.past.end = null;
      this.drawn.delete("\u0000foot");
      this.renderChat(host);
      const fold = this.el.lines.querySelector<HTMLElement>(".crew");
      if (open && fold) this.reveal(fold);
    }
    this.syncWork(chat, host.bots.find((item) => item.id === botId), host);
  }

  /** A reply's list of steps, above its words. */
  private replyLog(host: HostState, botId: string, line: RemoteLine): HTMLElement | null {
    const running = this.chat?.running?.replyId === line.id ? this.chat.running : null;
    if (!host.work || line.role !== "bot" || (!line.work && !running)) return null;
    const spec: LogSpec = { hostId: host.pairing.hostId, botId, messageId: line.id, running: running !== null,
      label: running ? running.steps.at(-1) ?? T.steps : T.worked(line.work!) };
    return this.logs.of(spec).el;
  }

  /**
   * The workers listed under the chat: the running ones, and an ended one whose list the user has open in front of them
   * (until they close it, or the workers part). Any other ended one is left out, and its list closed.
   */
  private crewOf(host: HostState, bot: RemoteBot): RemoteWorker[] {
    const reading = this.folds.get(`${host.pairing.hostId}/${bot.id}/crew`) === true;
    return bot.workers.filter((worker) => {
      if (worker.status === "running" || worker.held !== undefined) return true;
      const log = this.logs.find(host.pairing.hostId, bot.id, `w:${worker.id}`);
      if (reading && log?.open) return true;
      log?.toggle(false);
      return false;
    }).sort((a, b) => b.startedAt - a.startedAt);
  }

  /** Those workers: each opens to its steps and its report. Closed, the head line carries the first known progress. */
  private crewFold(host: HostState, bot: RemoteBot, workers: RemoteWorker[], progress?: RemoteChat["progress"]): Node[] {
    const running = runningOf(bot).length;
    const held = workers.filter((worker) => worker.status !== "running" && worker.held !== undefined).length;
    const ended = workers.length > running + held;
    // An ended one's last numbers say nothing of it now.
    const known = (worker: RemoteWorker) => worker.status === "running" || worker.held !== undefined ? progress?.find((item) => item.id === worker.id) : undefined;
    const rows = workers.map((worker) => {
      const waits = worker.status !== "running" && worker.held !== undefined;
      const at = known(worker);
      return this.logs.of({ hostId: host.pairing.hostId, botId: bot.id, workerId: worker.id, label: worker.title, running: worker.status === "running",
        progress: at, ...(waits && !at ? { note: worker.held } : {}),
        icon: waits ? h("span", { title: T.waitingWord }, svg(ICON.clock, T.waitingWord)) : worker.status === "running" ? h("span", { class: "log-mark running", "aria-hidden": "true" }) : svg(worker.status === "completed" ? ICON.check : ICON.cross, worker.status),
        after: h("span", { class: "log-meta" }, engineIcon(worker.engine), h("span", { class: "elapsed" }, this.elapsed((waits ? this.now() : worker.endedAt ?? this.now()) - worker.startedAt))),
        ...(worker.status === "running" || waits ? {} : { closed: () => this.render() }) }).el;
    });
    const first = workers.find((worker) => worker.status === "running" && known(worker)) ?? workers.find((worker) => known(worker));
    const bar = first ? progressBar(known(first)!, first.id, first.title, true, "crew-bar",
      ...(first.status === "running" ? [] : [h("span", { title: T.waitingWord }, svg(ICON.clock, T.waitingWord))])) : null;
    const words = running && held ? T.mixed(running, held) : running ? T.crew(running) : held ? T.held(held) : T.workers;
    const fold = this.fold(`${host.pairing.hostId}/${bot.id}/crew`, false, [svg(ICON.right, T.workers), h("span", { class: "fold-label" }, words), ...(bar ? [bar] : [])], rows, "crew");
    // Closing the part lets an ended one go, too.
    if (ended) fold.querySelector("summary")!.addEventListener("click", () => queueMicrotask(() => this.render()));
    return [fold];
  }

  private hadAll(): void {
    for (const line of this.chat?.lines ?? []) this.had.add(line.id);
  }

  /** The jump button shows while a chat is read further back; it is marked when something new came meanwhile. */
  private syncJump(news = false): void {
    const jump = this.el.jump;
    const seeking = this.seek !== null && this.seek.botId === this.botId;
    const away = this.botId !== null && !this.nearBottom();
    jump.hidden = !away && !seeking;
    jump.classList.toggle("seeking", seeking);
    if (!away) { this.hadAll(); jump.classList.remove("new"); }
    else if (news) jump.classList.add("new");
    const count = away ? (this.chat?.lines ?? []).filter((line) => line.role !== "user" && !this.had.has(line.id)).length : 0;
    const badge = jump.querySelector<HTMLElement>(".jump-count")!;
    badge.hidden = count === 0;
    const words = count > 99 ? "99+" : String(count);
    if (badge.textContent !== words) badge.textContent = words;
    jump.setAttribute("aria-label", seeking ? T.seeking : count ? `${T.latest} ${count}` : T.latest);
    this.syncRead();
  }

  /**
   * Tells the host the open chat was read, when it has an unread count and its newest line was seen: the chat shown,
   * the page in front, the host live and able to take it, the chat's lines from the host (not a kept copy), and either
   * its end reached or the newest line there since the chat was opened (wherever it is scrolled: opening it is reading
   * what waited, as on the computer). The count goes at once and comes back if the host refuses.
   */
  private syncRead(): void {
    const host = this.current, botId = this.botId;
    if (!host || !botId || host.state !== "live" || !host.conn.reads || host.stored || !this.visible() || this.files.open || this.settings.open || this.botPage.open || this.widgets.open) return;
    const key = `${host.pairing.hostId}/${botId}`;
    const last = this.chat?.botId === botId ? this.chat.lines.at(-1) : undefined;
    const newest = last?.id;
    if (newest === undefined || this.shownChat !== key || this.stored.has(key) || !(this.nearBottom() || this.marks.atOpening(key, asOpened(last)!))) return;
    const next = this.marks.seen(key, newest, host.listAsked);
    if (next === "read") void this.readChat();
    if (next !== "send") return;
    this.marks.sending(key);
    queueMicrotask(() => this.render());
    void host.conn.call("chat.markRead", { botId, through: newest }).then((answer) => {
      this.marks.answered(key, answer.ok, newest, this.now());
      this.render();
    });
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
    if (host.follows.on("list")) host.follows.ask("list");
    else if (!this.lists.get(hostId)?.running) this.refreshList(host);
    if (!chatToo || this.current !== host || !this.botId) return;
    if (host.follows.on("chat", this.botId)) host.follows.ask("chat");
    else if (!this.reads.get(`${hostId}/${this.botId}`)?.running) this.refreshChat();
  }

  /** The list is brought up to date: nothing to do while it is followed, else what differs from the list held, or a read. */
  private refreshList(host: HostState): void {
    if (host.follows.on("list")) return;
    // Never the list kept from before, which is shown with nothing going on.
    if (!host.loaded || host.stored || !this.visible() || !host.follows.follow("list", "", undefined, { bots: host.bots, waiting: host.waiting } as Lists)) void this.loadHost(host);
  }

  /** The open chat, likewise. */
  private refreshChat(): void {
    const host = this.current, botId = this.botId;
    if (!host || !botId || host.follows.on("chat", botId)) return;
    if (!this.followChat(host, botId)) void this.readChat();
  }

  private followChat(host: HostState, botId: string): boolean {
    const key = `${host.pairing.hostId}/${botId}`;
    const chat = this.chats.get(key);
    // A short first read is read on; a jump to a question has its own read.
    if (!chat || this.partial.has(key) || this.focus || !this.visible() || host.state !== "live") return false;
    return host.follows.follow("chat", botId, FOLLOW_LINES, { lines: chat.lines.slice(-FOLLOW_LINES) } as Lists);
  }

  private onPush(host: HostState, frame: PushFrame): void {
    const hostId = host.pairing.hostId;
    if (this.hosts.get(hostId) !== host || (host.state as ConnState) === "revoked") return;
    const pushed = host.follows.take(frame);
    if (!pushed) return;
    const { part, botId } = pushed;
    const key = `${hostId}/${botId}`;
    if (pushed.kind === "resync") {
      if (part === "list") void this.loadHost(host);
      else if (this.showing(host, botId)) void this.readChat();
      return;
    }
    if (part === "list") {
      if (pushed.kind === "same") host.listAt = this.now();
      else {
        const list = pushed.value as unknown as { bots: RemoteBot[]; waiting: RemoteWaiting[]; cut?: boolean; peek?: boolean };
        this.applyList(host, list, new Map([...list.bots, ...list.waiting].map((item) => [(item as unknown as Same).h!, item])), this.now());
      }
      this.armSync(host);
      return;
    }
    host.applying = (host.applying ?? Promise.resolve()).then(async () => {
      if (this.hosts.get(hostId) !== host || !host.follows.on("chat", botId)) return;
      if (pushed.kind === "changed") await this.applyChat(host, botId, pushed.value as unknown as RemoteChat, ++this.readSeq, this.now(), "push");
      else this.readAt.set(key, this.now());
      if (this.showing(host, botId)) this.armChat(host, botId, true);
    }).catch(() => { host.follows.stop("chat"); });
  }

  /** Bubbles of messages taken whose line the chat now shows. */
  /** The sent bubbles of messages taken before read `seq` was asked go; each has taken its line first. */
  private dropRead(hostId: string, botId: string, seq: number): void {
    this.outgoing(hostId, botId, this.chats.get(`${hostId}/${botId}`) ?? null);
    this.echoes = this.echoes.filter((echo) => !(echo.state === "sent" && echo.hostId === hostId && echo.botId === botId && echo.after < seq));
  }

  private pruneEchoes(hostId: string, botId: string): void {
    const kept = new Set(this.outgoing(hostId, botId, this.chats.get(`${hostId}/${botId}`) ?? null).map((mine) => mine.key));
    this.echoes = this.echoes.filter((echo) => !(echo.state === "sent" && echo.hostId === hostId && echo.botId === botId && !kept.has(echo.key)));
  }

  /** How long until the next catch-up: the sync time after a success, a doubling retry (up to it) after failures. */
  private syncDelay(fails: number, full = this.deps.syncMs ?? SYNC_MS): number {
    return fails > 0 ? Math.min(full, SYNC_RETRY_MS * 2 ** Math.min(fails - 1, 10)) : full;
  }

  /** How often a bot list is read: sooner while it is on screen (a wide window always shows it). */
  private listEvery(): number {
    return this.botId === null || this.wide() ? this.deps.listSyncMs ?? this.deps.syncMs ?? LIST_SYNC_MS : this.deps.syncMs ?? SYNC_MS;
  }

  /**
   * (Re)starts a host's bot list timer, only while the page is visible and the host live: from now, or (`since`) from the
   * last successful read.
   */
  private armSync(host: HostState, since = false): void {
    const hostId = host.pairing.hostId;
    if (this.hosts.get(hostId) !== host) return;
    this.disarmSync(hostId);
    if (host.state !== "live" || !this.visible()) return;
    const fails = this.lists.get(hostId)?.fails ?? 0;
    let delay = host.follows.on("list") ? this.deps.checkMs ?? CHECK_MS : this.syncDelay(fails, this.listEvery());
    if (since && !fails && host.listAt !== undefined) delay = Math.max(0, host.listAt + delay - this.now());
    this.syncTimers.set(hostId, setTimeout(() => {
      this.syncTimers.delete(hostId);
      this.syncHost(host, false);
    }, delay));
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
      if (!this.showing(host, botId) || host.state !== "live" || !this.visible()) return;
      if (host.follows.on("chat", botId)) { host.follows.ask("chat"); this.armChat(host, botId, true); }
      else if (!this.reads.get(key)?.running) void this.readChat();
    }, host.follows.on("chat", botId) ? this.deps.checkMs ?? CHECK_MS : this.syncDelay(fails));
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

  /** A reload now would lose something: a pairing under way or words held in memory only (update.ts). */
  get unsaved(): boolean { return this.files.open || this.pairBusy || this.pairLink !== null || this.pairPaste.value.trim() !== "" || [...this.ownWords.values()].some((words) => words.some((word) => word?.trim())) || !!this.composer?.restores.length
    || this.pictures.unsaved || this.deps.store.unsaved; }

  get current(): HostState | null { return this.hostId ? this.hosts.get(this.hostId) ?? null : null; }

  private say(text: string, hostId: string | null): void { this.notice = { text, hostId }; }

  private onChanged(host: HostState, bots: string[] | null): void {
    // Catch up by reading (after a reconnect `bots` is null): never by replaying anything. The bot list carries the
    // waiting questions and progress, so it is read on every change, the open chat when it is among the changed.
    this.refreshList(host);
    this.botPage.hostChanged(host.pairing.hostId);
    if (bots === null) void this.checkReceipts(host, false);
    if (host.pairing.hostId === this.hostId && this.botId && (bots === null || bots.includes(this.botId))) {
      this.refreshChat();
      if (this.widgets.of(host.pairing.hostId, this.botId)) this.widgets.changed();
    }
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
        const held = this.entries.get(hostId) ?? new Map<string, unknown>();
        const asked = this.now();
        const f = this.visible() ? host.follows.next("list") : undefined;
        const list = await host.conn.call<{ bots: Array<RemoteBot & Same>; waiting: Array<RemoteWaiting & Same>; cut?: boolean; peek?: boolean }>("bots.list", (host.conn.features ?? 0) >= 1 ? { have: [...held.keys()], ...(f ? { follow: f } : {}) } : {});
        ok = list.ok;
        if (list.ok && this.hosts.get(hostId) === host) {
          const next = new Map<string, unknown>();
          const bots = filled<RemoteBot>(list.result.bots, held, next);
          const waiting = filled<RemoteWaiting>(list.result.waiting, held, next);
          if (!bots || !waiting) { this.entries.delete(hostId); state.again = true; continue; }
          if (f) host.follows.adopt("list", f, "", undefined, { bots, waiting } as Lists);
          this.applyList(host, { bots, waiting, cut: list.result.cut, peek: list.result.peek }, next, asked);
          // Hidden while it was read: nothing was followed yet to end then.
          if (f && !this.visible()) host.follows.stop("list");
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

  /** A bot list as the computer has it now, read or pushed, taken into the page. */
  private applyList(host: HostState, list: { bots: RemoteBot[]; waiting: RemoteWaiting[]; cut?: boolean; peek?: boolean }, held: Map<string, unknown>, asked: number): void {
    const hostId = host.pairing.hostId;
    const { bots, waiting } = list;
    this.entries.set(hostId, held);
    host.listAt = this.now();
    host.listAsked = asked;
    this.marks.listed(hostId, bots, asked);
    host.bots = bots;
    host.waiting = waiting;
    host.cut = list.cut === true;
    host.peek = list.peek === true;
    host.loaded = true;
    host.stored = false;
    host.listed = host.cut ? undefined : new Set(bots.map((bot) => bot.id));
    this.dropUnseen(hostId, host.listed);
    this.deps.offline?.list(host.pairing, bots, waiting, host.cut, asked);
    // A sent decision is said on its card while the question still waits; once it is gone, so is the note.
    const open = new Set(host.waiting.map((item) => `${hostId}/${item.botId}/${item.messageId}`));
    for (const key of [...this.sent.keys()]) if (key.startsWith(`${hostId}/`) && !open.has(key)) this.sent.delete(key);
    // An address naming a bot this computer does not list for this device: the list.
    if (this.restoring?.startsWith(`${hostId}/`) && host.listed) {
      if (host.listed.has(this.restoring.slice(hostId.length + 1))) this.restoring = null;
      else this.giveUpRestore();
    }
    // A followed chat is current by construction: an unread count the list gives for it needs no read before marking.
    if (this.current === host && this.botId && host.follows.on("chat", this.botId)) this.marks.chatRead(`${hostId}/${this.botId}`, this.now());
    this.render();
    this.preloadSoon();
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
        if (!state.urgent) await this.readGap(state, key);
        // Notices that came in while waiting are all answered by this read.
        state.urgent = false;
        state.again = false;
        if (!this.showing(host, botId)) break;
        state.at = this.now();
        // Looking for a waiting question: as many lines as the host gives. A chat never seen is asked in two steps (the
        // newest first), and one seen only for what changed.
        const deltas = (host.conn.features ?? 0) >= 1;
        const held = new Map<string, unknown>();
        for (const line of deltas ? this.chats.get(key)?.lines ?? [] : []) if (line.h) held.set(line.h, line);
        const short = deltas && !this.chats.has(key) && (!this.focus || this.rowFocus);
        const seq = ++this.readSeq;
        const limit = short ? FIRST_LINES : this.focus && !this.rowFocus ? 80 : FOLLOW_LINES;
        // A short first read is read on, and that one follows.
        const f = short || !this.visible() ? undefined : host.follows.next("chat");
        const read: CallResult<RemoteChat> = await host.conn.call<RemoteChat>("chat.read", { botId, limit, ...(deltas ? { have: [...held.keys()] } : {}), ...(f ? { follow: f } : {}) });
        const fresh = read.ok && read.result.botId === botId;
        if (this.restoring === key && this.showing(host, botId)) {
          if (!read.ok && read.error.code === "not_found") { this.giveUpRestore(); break; }
          if (fresh) this.restoring = null;
        }
        if (read.ok && fresh && this.hosts.get(host.pairing.hostId) === host && host.state !== "revoked" && (!host.listed || host.listed.has(botId))) {
          const lines = filled<RemoteLine>(read.result.lines as Array<RemoteLine & Same>, held);
          if (!lines) { this.chats.delete(key); state.again = true; continue; }
          if (f) host.follows.adopt("chat", f, botId, limit, { lines } as Lists);
          if (short) this.partial.add(key); else this.partial.delete(key);
          if (!await this.applyChat(host, botId, { ...read.result, lines }, seq, state.at, "read")) break;
          if (short) { state.again = true; state.urgent = true; }
        }
        // The computer follows one chat: not one left, or a page hidden, while it was read.
        if (f && host.follows.chat() !== null && (!this.visible() || !this.showing(host, host.follows.chat()!))) host.follows.stop("chat");
        // This chat's own deadline moves only with its own reads, and only while it is still shown (a left chat's late
        // answer sets nothing).
        if (this.showing(host, botId)) this.armChat(host, botId, fresh);
      } while (state.again && this.showing(host, botId));
    } finally {
      state.running = false;
    }
  }

  /**
   * A chat as the computer has it now, read (`seq`: the read's number) or pushed, taken into the page. False: the
   * computer went while older lines were read back.
   */
  private async applyChat(host: HostState, botId: string, result: RemoteChat, seq: number, asked: number, by: "read" | "push"): Promise<boolean> {
    const key = `${host.pairing.hostId}/${botId}`;
    const prev = this.chats.get(key);
    const next = this.merged(prev, result);
    if (this.showing(host, botId)) {
      const past = this.pastOf(key);
      const back = !this.nearBottom();
      // Lines came in faster than they were read (the page was away): read back to what is held.
      if (!past.slide(prev, next, back)) {
        await past.bridge(prev, next, async (before) => {
          const older = await host.conn.call<{ lines: RemoteLine[]; more: boolean }>("chat.older", { botId, before, limit: PAGE });
          return older.ok ? older.result : null;
        });
        // The computer may have been removed or the device revoked while it was read back.
        if (this.hosts.get(host.pairing.hostId) !== host || (host.state as ConnState) === "revoked") return false;
      }
    }
    this.keepChat(key, next);
    this.chatAsked.set(key, asked);
    this.readAt.set(key, this.now());
    this.marks.chatRead(key, asked);
    this.marks.fresh(key, seq, asOpened(this.chats.get(key)!.lines.at(-1)));
    if (this.awaited?.key === key && replied(this.chats.get(key)!, this.awaited.reply)) this.awaited = null;
    this.stored.delete(key);
    this.deps.offline?.chat(host.pairing, this.chats.get(key)!, asked);
    // A message taken before this read was asked has its line in it now; a push says only by the line itself.
    if (by === "read") this.dropRead(host.pairing.hostId, botId, seq);
    else this.pruneEchoes(host.pairing.hostId, botId);
    if (this.showing(host, botId)) {
      this.chat = this.chats.get(key)!;
      this.render();
    }
    return true;
  }

  // ----------------------------------------------------------------------------------------------
  // Reading ahead: with the list read and nothing else out, the chats waiting for the user and then the unread ones are
  // read, one at a time, so a tap on one shows it at once. `peek` follows nothing on the computer; nothing is marked read.

  private preloadSoon(): void {
    if (this.preloadTimer || this.preloading) return;
    this.preloadTimer = setTimeout(() => { this.preloadTimer = null; void this.preloadNext(); }, this.deps.preloadDelayMs ?? PRELOAD_DELAY_MS);
  }

  /** The chats worth reading ahead, with what the list says of each. */
  private preloadWanted(host: HostState): Array<{ botId: string; sig: string }> {
    const fresh = this.fresh(host);
    const ranked = host.bots.map((bot) => {
      const asks = (bot.approvals ?? 0) + fresh.filter((item) => item.botId === bot.id).length;
      const unread = this.marks.count(`${host.pairing.hostId}/${bot.id}`, bot.unread, host.listAsked);
      return { botId: bot.id, asks, unread, sig: `${bot.lastAt}/${unread}/${asks}` };
    }).filter((item) => item.asks > 0 || item.unread > 0);
    return ranked.sort((a, b) => Number(b.asks > 0) - Number(a.asks > 0)).slice(0, PRELOADS);
  }

  private async preloadNext(): Promise<void> {
    const host = this.current;
    if (!host || host.state !== "live" || !host.peek || host.stored || !this.visible()) return;
    const hostId = host.pairing.hostId;
    // What the user asked for goes first.
    if (this.lists.get(hostId)?.running || [...this.reads.values()].some((state) => state.running)) { this.preloadSoon(); return; }
    const next = this.preloadWanted(host).find((item) => {
      const last = this.preloaded.get(`${hostId}/${item.botId}`);
      return item.botId !== this.botId && (!last || (last.sig !== item.sig && this.now() - last.at >= PRELOAD_GAP_MS));
    });
    if (!next) return;
    const { botId, sig } = next;
    const key = `${hostId}/${botId}`;
    this.preloading = true;
    const prev = this.chats.get(key);
    const held = new Map<string, unknown>();
    for (const line of prev?.lines ?? []) if (line.h) held.set(line.h, line);
    const seq = ++this.readSeq;
    const asked = this.now();
    this.preloaded.set(key, { sig, at: asked });
    let read: CallResult<RemoteChat>;
    try {
      // A chat never read: the newest screenful, so little is on the line ahead of a tap.
      read = await host.conn.call<RemoteChat>("chat.read", { botId, limit: prev ? 60 : FIRST_LINES, have: [...held.keys()], peek: true });
    } finally {
      this.preloading = false;
    }
    if (!read.ok) { this.preloaded.set(key, { sig: "", at: asked }); return; }
    const lines = filled<RemoteLine>(read.result.lines as Array<RemoteLine & Same>, held);
    // Gone, revoked or out of scope meanwhile, or read for real since it was asked: the answer is dropped.
    if (lines && read.result.botId === botId && this.hosts.get(hostId) === host && (host.state as ConnState) !== "revoked"
      && (!host.listed || host.listed.has(botId)) && !((this.readAt.get(key) ?? 0) > asked)) {
      if (!prev) this.partial.add(key); else this.partial.delete(key);
      this.keepChat(key, this.merged(prev, { ...read.result, lines }));
      this.readAt.set(key, this.now());
      this.stored.delete(key);
      this.dropRead(hostId, botId, seq);
      // Tapped while it was on its way.
      if (this.showing(host, botId) && !this.chat) { this.chat = this.chats.get(key)!; this.render(); }
    } else this.preloaded.set(key, { sig: "", at: asked });
    this.preloadSoon();
  }

  private keepChat(key: string, chat: RemoteChat): void {
    this.chats.delete(key);
    this.chats.set(key, chat);
    while (this.chats.size > CHATS) this.chats.delete(this.chats.keys().next().value!);
  }

  /** A read that was asked before the latest running text must not take words off the screen. */
  private merged(old: RemoteChat | undefined, next: RemoteChat): RemoteChat {
    for (const line of next.lines) {
      if (line.state !== "streaming") continue;
      const seen = old?.lines.find((item) => item.id === line.id);
      if (seen && seen.text.length > line.text.length && seen.text.startsWith(line.text)) { line.text = seen.text; delete line.h; }
    }
    return next;
  }

  /** Bots no longer in this device's scope: their chats leave the page (offline.ts drops the kept copies). */
  private dropUnseen(hostId: string, listed: ReadonlySet<string> | undefined): void {
    if (!listed) return;
    for (const key of [...this.chats.keys()]) {
      if (!key.startsWith(`${hostId}/`) || listed.has(key.slice(hostId.length + 1))) continue;
      this.chats.delete(key);
      this.preloaded.delete(key);
      this.stored.delete(key);
      this.readAt.delete(key);
      if (key === `${this.hostId}/${this.botId}`) this.chat = null;
    }
  }

  private forgetChats(hostId: string): void {
    this.botPage.forget(hostId);
    for (const key of [...this.chats.keys()]) if (key.startsWith(`${hostId}/`)) this.chats.delete(key);
    for (const key of [...this.stored]) if (key.startsWith(`${hostId}/`)) this.stored.delete(key);
    for (const key of [...this.preloaded.keys()]) if (key.startsWith(`${hostId}/`)) this.preloaded.delete(key);
    this.entries.delete(hostId);
    // The one on screen too (opened by itself, or left open): read again, never the old pairing's copy.
    if (this.hostId === hostId) this.chat = null;
    this.echoes = this.echoes.filter((echo) => echo.hostId !== hostId);
  }

  /** Waits out the rest of the least gap between two reads of one chat (cut short by `wake`). */
  private readGap(state: ReadState, key: string): Promise<void> {
    const usual = this.deps.readGapMs ?? 1_000;
    const soon = this.awaited?.key === key && this.now() < this.awaited.until;
    const wait = state.at + (soon ? Math.min(usual, REPLY_GAP_MS) : usual) - this.now();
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
    for (const host of this.hosts.values()) {
      const followed = host.follows.chat();
      if (followed !== null && `${host.pairing.hostId}/${followed}` !== open) host.follows.stop("chat");
    }
    if (this.chatSync && this.chatSync.key !== open) this.disarmChat();
    for (const [key, state] of this.reads) {
      if (key === open) continue;
      state.again = false;
      state.wake?.();
      if (!state.running) this.reads.delete(key);
    }
  }

  /** The open bot's pinned widgets, over its chat; system back closes them first. */
  private openWidgets(): void {
    if (!this.hostId || !this.botId || this.widgets.open) return;
    // A wide screen keeps the header over the bot's settings: its button closes those first (one level of back at a time).
    if (this.botPage.open) { this.botPage.back(); return; }
    this.composer?.el.blur();
    this.history.overlayOpened(() => { this.widgets.hide(); this.render(); });
    this.widgets.show(this.hostId, this.botId);
    this.render();
  }

  private closeWidgets(): void {
    // The bot's settings are over the widgets (and the chat): they go first, being the top level of back.
    this.botPage.dismiss();
    if (!this.widgets.open) return;
    this.dropWidgets();
    this.render();
  }

  private dropWidgets(): void {
    if (!this.widgets.open) return;
    this.widgets.hide();
    this.history.overlayClosed();
  }

  selectHost(hostId: string): void {
    this.menuOpen = false;
    this.settings.dismiss();
    this.botPage.dismiss();
    if (this.hostId === hostId) { this.render(); return; }
    this.hostId = hostId;
    this.history.closed();
    this.dropWidgets();
    this.botId = null;
    this.chat = null;
    this.focus = null;
    this.restoring = null;
    this.leaveReads();
    this.render();
    this.syncWatch();
    this.keepLast();
    const host = this.current;
    if (host && !host.loaded) void this.loadHost(host);
    else if (host) this.preloadSoon();
  }

  openChat(botId: string, focus: string | null = null, row = false, restore = false): void {
    if (!restore) this.restoring = null;
    // From the list of a phone only: a chat changed for another, or opened as the page starts, is just there.
    if (!restore && this.botId === null && !this.wide()) this.slideIn();
    this.seek = null;
    this.settings.dismiss();
    this.botPage.dismiss();
    this.dropWidgets();
    if (this.botId === null && !this.wide()) this.listAt = this.el.main.scrollTop;
    if (this.botId !== botId) { this.shownChat = null; this.had.clear(); this.past = null; this.logs.clear(); this.acted = null; }
    if (!this.wide()) this.history.opened();
    this.botId = botId;
    this.marks.retry(`${this.hostId}/${botId}`);
    this.marks.opened(`${this.hostId}/${botId}`, this.readSeq);
    // The lines last seen show at once; a jump to a question not among them waits for a fresh read, unless the host is
    // not live: no read will bring it, so what was seen shows.
    const seen = this.hostId ? this.chats.get(`${this.hostId}/${botId}`) : undefined;
    const host = this.current;
    const down = host !== null && host.state !== "live";
    // A row's tap opens at the newest line: nothing to wait for.
    const has = !focus || row || (!!seen && (down ? this.chatLines(seen, host) : seen.lines).some((line) => line.id === focus));
    this.focus = down && !has ? null : focus;
    this.rowFocus = row;
    this.chat = seen && (has || down) ? seen : null;
    if (seen && this.current) this.deps.offline?.viewed(this.current.pairing, botId, this.now());
    this.leaveReads();
    this.render();
    this.syncWatch();
    this.keepLast();
    this.focusComposer();
    if (host && !this.wide()) this.armSync(host, true);
    // Restored before any connection: its read goes once the host is live, knowing what that host takes.
    if (restore && host?.state !== "live") return;
    // A chat held whole is followed: only what differs comes.
    if (!restore && !focus && seen && host && this.followChat(host, botId)) this.armChat(host, botId, true);
    else void this.read(true);
  }

  private slideIn(): void {
    this.stack.classList.add("sliding");
    setTimeout(() => this.stack.classList.remove("sliding"), SLIDE_MS);
  }

  /** The chat on screen, remembered with the time (none: the list is shown, and opens next time); a revoked host's not. */
  private keepLast(): void {
    this.deps.store.setLastChat(this.hostId && this.botId && this.current?.state !== "revoked" ? { hostId: this.hostId, botId: this.botId, at: this.now() } : null);
  }

  /** The chat opened from the address or from last time is not there (any more): the list. */
  private giveUpRestore(): void {
    this.restoring = null;
    this.closeChat();
  }

  /** Back to the bot list (phone). */
  closeChat(): void {
    this.seek = null;
    this.botPage.dismiss();
    this.history.closed();
    this.dropWidgets();
    this.botId = null;
    this.chat = null;
    this.focus = null;
    this.shownChat = null;
    this.past = null; this.logs.clear();
    this.acted = null;
    this.restoring = null;
    this.leaveReads();
    this.render();
    if (!this.wide()) this.el.main.scrollTop = this.listAt;
    this.syncWatch();
    this.keepLast();
    // The list is on screen again: it is read at its own, shorter time, at once if that has passed.
    const host = this.current;
    if (host) this.armSync(host, true);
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
    this.el.composerBox.insertBefore(next.el, this.tray.plus.nextSibling);
    this.fit(next.el);
  }

  private makeComposer(hostId: string, botId: string): Composer {
    const el = h("textarea", { class: "composer-input", rows: "1", placeholder: T.placeholder, "aria-label": T.placeholder });
    el.value = this.deps.store.draft(hostId, botId);
    const composer: Composer = { el, hostId, botId, live: true, composing: false, restores: [], paste: this.deps.store.paste(hostId, botId) };
    // Events of a retired composer (a late input, compositionend or shortcut after another chat was opened) do nothing.
    const mine = (event: Event): boolean => composer.live && this.composer === composer && event.currentTarget === el && this.hosts.has(hostId);
    el.addEventListener("input", (event) => { if (!mine(event)) return; this.composerResize(() => { this.fit(el); this.renderPaste(); }); this.saveDraft(composer); });
    el.addEventListener("paste", (event) => {
      if (!mine(event)) return;
      const files = (this.hosts.get(hostId)?.features ?? 0) >= FEATURE_PICTURES ? pastedPictures(event) : [];
      if (files.length) {
        event.preventDefault();
        void this.addPictures(composer, files);
        return;
      }
      // The line breaks the box itself would have made of it.
      const words = ((event as ClipboardEvent).clipboardData?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n");
      if (!longPaste(words)) return;
      event.preventDefault();
      // Another one joins the first: one chip a chat, as on the computer.
      this.setPaste(composer, composer.paste === null ? words : `${composer.paste}\n${words}`);
    });
    el.addEventListener("compositionstart", (event) => { if (mine(event)) composer.composing = true; });
    el.addEventListener("compositionend", (event) => {
      if (!mine(event)) return;
      composer.composing = false;
      this.flushRestores(composer);
      if (this.notice?.text === T.finishIme) { this.notice = null; this.renderNotice(); }
    });
    el.addEventListener("keydown", (event) => {
      if (!mine(event) || event.key !== "Enter") return;
      // `keyCode` 229: Safari ends the composition before the Enter that picked the characters.
      const composing = event.isComposing || composer.composing || event.keyCode === 229;
      if (!(event.metaKey || event.ctrlKey)) {
        // Plain Enter sends on a second computer only (Shift+Enter breaks the line); while composing it is the IME's.
        if (composing || event.shiftKey || event.altKey || !this.desktop()) return;
      } else if (composing) { this.stillComposing(composer); return; }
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

  /** The composer's paste, kept as it changes (not with every key, as the words are). */
  private setPaste(composer: Composer, pasted: string | null): void {
    if (!composer.live || !this.hosts.has(composer.hostId)) return;
    composer.paste = pasted;
    this.deps.store.setPaste(composer.hostId, composer.botId, pasted);
    this.composerResize(() => this.renderPaste());
  }

  /** Why this message cannot go to this computer as it is ("": it can). */
  private overLimit(host: HostState | undefined, text: string): string {
    const most = host?.longSend ? MAX_SEND_CHARS : SHORT_SEND_CHARS;
    if (text.length > most) return PASTE_WORDS.tooLong(text.length, most) + (most < MAX_SEND_CHARS && text.length <= MAX_SEND_CHARS ? PASTE_WORDS.updateFor(MAX_SEND_CHARS) : "");
    // Only very long words can be too many bytes: what is short is not measured at every key.
    return text.length > SHORT_SEND_CHARS && sendBytes(text) > MAX_SEND_BYTES ? PASTE_WORDS.tooBig : "";
  }

  /** The open composer's chip, and that the words and the paste together are too long to go. */
  private renderPaste(): void {
    const composer = this.composer;
    const pasted = composer?.paste ?? null;
    const over = composer ? this.overLimit(this.hosts.get(composer.hostId), withPasted(composer.el.value.trim(), pasted)) : "";
    const sig = `${composer?.hostId}/${composer?.botId}/${pasted?.length ?? -1}/${over}`;
    if (sig === this.pasteDrawn && pasted === this.pasteShown) return;
    this.pasteDrawn = sig;
    this.pasteShown = pasted;
    this.pasteRow.hidden = pasted === null && !over;
    this.pasteRow.replaceChildren(
      ...(composer && pasted !== null ? [pasteTag(pasted, () => this.openPaste(composer), () => { this.setPaste(composer, null); composer.el.focus(); })] : []),
      ...(over ? [h("div", { class: "paste-over", role: "status" }, over)] : []));
  }

  private openPaste(composer: Composer): void {
    if (!composer.live || this.composer !== composer) return;
    this.pasteSheet.show({
      chat: `${composer.hostId}/${composer.botId}`,
      read: () => this.composer === composer ? composer.paste : null,
      expand: () => this.expandPaste(composer),
    });
  }

  /** The paste put back into the box at the caret; the chip goes. */
  private expandPaste(composer: Composer): void {
    const pasted = composer.paste;
    if (!composer.live || this.composer !== composer || pasted === null) return;
    if (composer.composing) { this.stillComposing(composer); return; }
    const { el } = composer;
    const start = el.selectionStart, end = el.selectionEnd;
    const caret = start + pasted.length;
    this.composerResize(() => { el.value = `${el.value.slice(0, start)}${pasted}${el.value.slice(end)}`; this.fit(el); });
    // The words first: between the two writes the paste is kept twice rather than not at all.
    this.saveDraft(composer);
    this.setPaste(composer, null);
    el.focus();
    el.setSelectionRange(caret, caret);
  }

  async sendMessage(): Promise<void> {
    const composer = this.composer;
    if (!composer?.live) return;
    const host = this.hosts.get(composer.hostId);
    const botId = composer.botId;
    if (!host) return;
    if (composer.composing) { this.stillComposing(composer); return; }
    const words = composer.el.value.trim();
    // As the computer sends it: the words, then the paste in its tag.
    const text = withPasted(words, composer.paste);
    const hostKey = host.pairing.hostId;
    // Still being made small: it would be left behind.
    if (this.pictures.busy(hostKey, botId)) return;
    const tray = this.trayOf(hostKey, botId);
    // A change of its visual replies on the way goes first (graphic.ts); what is here now goes once it is answered.
    if (this.visual.busy(composer.hostId, botId)) {
      this.waitingSend = { composer, text: composer.el.value, paste: composer.paste, pictures: tray.map((record) => record.id).join() };
      return;
    }
    this.waitingSend = null;
    // A computer that says it takes no pictures: the words go, the pictures stay in the tray.
    const refused = host.state === "live" && host.features < FEATURE_PICTURES;
    // No more than one message carries: a cancelled message's pictures may have come back onto a full tray.
    const pictures = refused ? [] : tray.slice(0, MAX_PICTURES).map((record) => ({ id: record.id, name: record.name }));
    if (refused && tray.length) { this.say(T.noPictures, hostKey); this.renderNotice(); }
    if (!text && !pictures.length) return;
    // Over what one message may be: said, and everything stays where it is.
    const over = this.overLimit(host, text);
    if (over) { this.say(over, hostKey); this.renderNotice(); return; }
    // The draft makes room for the message's record; a record this browser will not keep leaves everything as it was.
    const box = composer.el.value, pasted = composer.paste;
    this.deps.store.setDraft(hostKey, botId, "");
    this.deps.store.setPaste(hostKey, botId, null);
    const kept = this.enqueue(host, botId, text, pictures, this.engines.value(hostKey, botId), () => {
      composer.el.value = "";
      this.fit(composer.el);
      this.setPaste(composer, null);
      // Refused words sent again from the draft: their bubble goes, so its button cannot send them a second time.
      const going = new Set(pictures.map((picture) => picture.id));
      this.echoes = this.echoes.filter((echo) => !(echo.state === "failed" && echo.hostId === hostKey && echo.botId === botId
        && (echo.pictures ? echo.pictures.some((picture) => going.has(picture.id)) : holds(text, echo.text))));
    });
    if (!kept) { this.deps.store.setDraft(hostKey, botId, box); this.deps.store.setPaste(hostKey, botId, pasted); return; }
    this.toLatest();
  }

  /** The Send that waited for a visual replies change: once, and only if its chat is still open with the same content. */
  private sendWaiting(): void {
    const waiting = this.waitingSend;
    if (!waiting) return;
    const { composer } = waiting;
    const { hostId, botId } = composer;
    if (this.visual.busy(hostId, botId)) return;
    this.waitingSend = null;
    if (!composer.live || this.composer !== composer || composer.el.value !== waiting.text || composer.paste !== waiting.paste) return;
    if (this.trayOf(hostId, botId).map((record) => record.id).join() !== waiting.pictures) return;
    void this.sendMessage();
  }

  /**
   * A new message: kept at once, then `taken` (its words leave where they were), shown and sent after the ones before
   * it. False: this browser would not keep it, which is said, and nothing was done.
   */
  private enqueue(host: HostState, botId: string, text: string, pictures: PictureRefs, to: RemoteEngine | undefined, taken: () => void): boolean {
    const key = actionKey();
    const hostId = host.pairing.hostId;
    const last = this.deps.store.unconfirmed().at(-1)?.at ?? 0;
    this.before.set(key, new Set((this.chats.get(`${hostId}/${botId}`)?.lines ?? []).filter((line) => line.role === "user").map((line) => line.id)));
    try {
      this.deps.store.addUnconfirmed({ key, hostId, botId, op: "chat.send", text, at: Math.max(this.now(), last + 1), queued: true, ...(pictures.length ? { pictures } : {}), ...(to ? { to } : {}) });
    } catch {
      this.before.delete(key);
      this.say(T.noRoom, hostId);
      this.renderNotice();
      return false;
    }
    taken();
    this.render();
    this.toLatest();
    void this.pump(host, botId);
    this.pictures.wake(hostId);
    return true;
  }

  /** A chat's pictures no message holds yet (a refused or cancelled message's come back here). */
  private trayOf(hostId: string, botId: string) {
    const held = new Set(this.deps.store.unconfirmed().flatMap((item) => (item.pictures ?? []).map((picture) => picture.id)));
    return this.pictures.of(hostId, botId).filter((record) => !held.has(record.id));
  }

  private async addPictures(composer: Composer, files: File[]): Promise<void> {
    if (!composer.live) return;
    const { hostId, botId } = composer;
    const room = MAX_PICTURES - this.trayOf(hostId, botId).length - this.pictures.busy(hostId, botId);
    if (files.length > room) { this.say(T.tooMany, hostId); this.renderNotice(); }
    const refused = await this.pictures.add(hostId, botId, files, room);
    if (refused.length) { this.say(refused[0] === "too_large" ? T.tooLarge : T.unreadable, hostId); this.renderNotice(); }
  }

  /** A picture changed: drawn once per frame. */
  private paintPictures(): void {
    if (this.pictureQueued) return;
    this.pictureQueued = true;
    const frame = this.deps.frame ?? ((run: () => void) => { if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => run()); else queueMicrotask(run); });
    frame(() => { this.pictureQueued = false; this.render(); });
  }

  private renderTray(host: HostState | null): void {
    const botId = this.botId;
    if (!host || !botId) { this.tray.show("", [], false); return; }
    const hostId = host.pairing.hostId;
    const items: Shot[] = this.trayOf(hostId, botId).map((record) => this.shotOf({ id: record.id, name: record.name }, host, true));
    for (let i = 0; i < this.pictures.busy(hostId, botId); i++) items.push({ key: `preparing-${i}`, name: "", preparing: true });
    this.tray.show(`${hostId}/${botId}`, items, host.features >= FEATURE_PICTURES);
    this.el.composerBox.classList.toggle("preparing", this.pictures.busy(hostId, botId) > 0);
  }

  /** How a not yet taken picture shows: its thumbnail, how far it is, and why it stopped. */
  private shotOf(picture: PictureRefs[number], host: HostState, removable: boolean): Shot {
    const record = this.pictures.get(picture.id);
    const state = this.pictures.state(picture.id);
    const percent = record && state.received ? Math.min(100, Math.floor(state.received / record.size * 20) * 5) : 0;
    return {
      key: picture.id, name: picture.name, thumb: record?.thumb ?? this.pictures.thumbOf(picture.name),
      progress: record && host.state === "live" && host.features >= FEATURE_PICTURES ? percent : undefined,
      done: state.done,
      ...(state.error ? { error: errorText(state.error), retry: { label: T.retryPicture, run: () => this.pictures.retry([picture.id]) } } : {}),
      ...(removable ? { remove: { label: T.removePicture, run: () => this.pictures.remove(picture.id) } } : {}),
    };
  }

  /**
   * Whether a message may go: its pictures are all on the host. `gone`: one is no longer on this device, so the message
   * was given back (never sent short of a picture). `wait`: it keeps its place until they are up.
   */
  private async picturesFor(host: HostState, item: Unconfirmed): Promise<"go" | "wait" | "gone"> {
    if (!item.pictures?.length) return "go";
    await this.pictures.ready;
    // Another tab may have added these since this page read them.
    await this.pictures.reread(item.pictures.map((picture) => picture.id));
    // Taken or settled elsewhere during the read.
    if (!this.deps.store.unconfirmed().some((other) => other.key === item.key)) return "gone";
    if (item.pictures.some((picture) => !this.pictures.get(picture.id))) {
      const hostId = host.pairing.hostId;
      if (await this.deps.store.settle(item.key, (taken) => this.restore(taken))) {
        this.echoes.push({ key: item.key, hostId, botId: item.botId, text: item.text, pictures: item.pictures, state: "failed", after: 0, error: T.pictureGone });
        this.say(T.pictureGone, hostId);
      }
      this.render();
      return "gone";
    }
    return host.features >= FEATURE_PICTURES && item.pictures.every((picture) => this.pictures.state(picture.id).done) ? "go" : "wait";
  }

  /**
   * A waiting message whose pictures cannot go now (one failed, or the computer takes none): it keeps its place in the
   * chat with the reason and a way to take it back, and does not hold up the messages written after it.
   */
  private stuck(host: HostState, item: Unconfirmed): boolean {
    // Sent without its engine it would go to another one: it waits (and can be taken back). A computer that takes only
    // short messages would refuse a long one: it waits too.
    if ((item.to && !host.conn.answerWith) || this.overLimit(host, item.text)) return true;
    if (!item.pictures?.length) return false;
    return host.features < FEATURE_PICTURES || item.pictures.some((picture) => this.pictures.state(picture.id).error);
  }

  /** A message's `chat.send`. */
  private sendCall(host: HostState, item: Unconfirmed): Promise<CallResult<Receipt>> {
    const uploads = item.pictures?.map((picture) => ({ uploadId: picture.id, name: picture.name }));
    return host.conn.call<Receipt>("chat.send", { botId: item.botId, text: item.text, key: item.key, ...(uploads ? { uploads } : {}), ...(item.to ? { to: item.to } : {}) });
  }

  /** The connection is back (or the page is): every chat with a message waiting goes on, without its backoff. */
  private wake(hostId: string): void {
    this.held.clear();
    for (const [key, retry] of this.retries) {
      if (!key.startsWith(`${hostId}/`)) continue;
      if (retry.timer) clearTimeout(retry.timer);
      this.retries.delete(key);
    }
    // After the state change that called this has been drawn.
    queueMicrotask(() => {
      const host = this.hosts.get(hostId);
      if (!host) return;
      for (const item of this.deps.store.unconfirmed()) if (item.hostId === hostId && item.op === "chat.send") void this.pump(host, item.botId);
      this.pictures.wake(hostId);
      void this.pumpStops(host);
    });
  }

  /** Try this chat's messages again later: 1 s, doubling to 16 s. */
  private later(host: HostState, botId: string): void {
    const key = `${host.pairing.hostId}/${botId}`;
    const retry = this.retries.get(key) ?? { timer: null, fails: 0 };
    this.retries.set(key, retry);
    if (retry.timer) return;
    retry.timer = setTimeout(() => {
      retry.timer = null;
      this.held.clear();
      void this.pump(host, botId);
    }, Math.min(SEND_MAX_MS, SEND_RETRY_MS * 2 ** retry.fails++));
  }

  /**
   * Sends a chat's waiting messages, oldest first, one at a time. One that went out and was not answered is asked
   * about first, and only if the host never had it is it sent again, under the same key.
   */
  private async pump(host: HostState, botId: string): Promise<void> {
    const hostId = host.pairing.hostId;
    const chatKey = `${hostId}/${botId}`;
    if (this.pumping.has(chatKey)) return;
    this.pumping.add(chatKey);
    const store = this.deps.store;
    try {
      while (this.hosts.get(hostId) === host && host.state === "live" && !this.retries.get(chatKey)?.timer) {
        const item = store.unconfirmed().find((x) => x.hostId === hostId && x.botId === botId && x.op === "chat.send" && !this.held.has(x.key)
          && !(x.unknown && this.now() - x.at > SEND_AGE_MS) && !(x.queued && this.stuck(host, x)));
        if (!item || this.inFlight.has(item.key)) return;
        if (!item.queued) {
          const answer = await host.conn.call<Receipt>("receipt", { key: item.key });
          if (!answer.ok) { this.later(host, botId); return; }
          const state = answer.result.state;
          if (state === "pending") {
            // Still pending after a day (an outcome that may never come): the user decides, and the ones after it go.
            if (this.now() - item.at > SEND_AGE_MS) { await store.markUnknown(item.key); this.render(); }
            else { this.held.add(item.key); this.later(host, botId); }
            continue;
          }
          if (state !== "unknown") { await this.settleAction(host, item.key, answer); continue; }
          // The host never had it: sent again, unless it is too old to be sure it was not forgotten.
          if (this.now() - item.at > SEND_AGE_MS) { await store.markUnknown(item.key); this.render(); continue; }
          // The computer now takes less than this: waiting again (`stuck`).
          if (this.overLimit(host, item.text)) { await store.markQueued(item.key); this.render(); continue; }
        }
        const pictures = await this.picturesFor(host, item);
        if (pictures === "gone") continue;
        if (pictures === "wait") {
          // The host never had it, so it shows as waiting (and can be taken back). `pictures` calls this again.
          if (!item.queued) { await store.markQueued(item.key); this.render(); }
          this.pictures.wake(hostId);
          return;
        }
        if (host.state !== "live" || !await store.markSent(item.key)) continue;
        await this.run(host, item.key, () => this.sendCall(host, item));
        const left = store.unconfirmed().find((x) => x.key === item.key);
        if (!left) this.retries.delete(chatKey);
        // Still here (not answered, or not sent): later, never in a tight loop.
        else { this.later(host, botId); return; }
      }
    } finally {
      this.pumping.delete(chatKey);
    }
  }

  /** A refused message's bubble: sent again as a new message (the words put back in the draft are taken out). */
  private retryFailed(echo: Echo): void {
    const host = this.hosts.get(echo.hostId);
    if (!host) return;
    const open = this.composer?.live && this.composer.hostId === echo.hostId && this.composer.botId === echo.botId ? this.composer : null;
    const draft = open ? open.el.value : this.deps.store.draft(echo.hostId, echo.botId);
    const pasted = open ? open.paste : this.deps.store.paste(echo.hostId, echo.botId);
    const sent = splitPasted(echo.text);
    const rest = sent.text ? without(draft, sent.text) : draft;
    const left = sent.pasted === null || pasted === null ? pasted : without(pasted, sent.pasted) || null;
    const takeOut = (): void => {
      this.echoes = this.echoes.filter((other) => other !== echo);
      const held = open?.restores.indexOf(echo.text) ?? -1;
      if (held >= 0) open!.restores.splice(held, 1);
      this.deps.store.setDraft(echo.hostId, echo.botId, rest);
      if (open) { open.el.value = rest; this.fit(open.el); this.setPaste(open, left); }
      else this.deps.store.setPaste(echo.hostId, echo.botId, left);
    };
    const free = new Set(this.trayOf(echo.hostId, echo.botId).map((record) => record.id));
    const pictures = (echo.pictures ?? []).filter((picture) => free.has(picture.id));
    if (!echo.text && !pictures.length) { takeOut(); this.render(); return; }
    this.pictures.retry(pictures.map((picture) => picture.id));
    // Refused because its engine is off: the one shown now, or none (the computer's pick) when that is still it.
    const shown = this.engines.value(echo.hostId, echo.botId);
    const to = echo.error !== T.engineOff ? echo.to : shown !== echo.to ? shown : undefined;
    // As a send: the draft makes room, and comes back when the message cannot be kept.
    this.deps.store.setDraft(echo.hostId, echo.botId, rest);
    this.deps.store.setPaste(echo.hostId, echo.botId, left);
    if (this.enqueue(host, echo.botId, echo.text, pictures, to, takeOut)) return;
    this.deps.store.setDraft(echo.hostId, echo.botId, draft);
    this.deps.store.setPaste(echo.hostId, echo.botId, pasted);
  }

  /** A message not yet sent is taken back into the draft. */
  private async cancel(item: Unconfirmed): Promise<void> {
    if (this.inFlight.has(item.key)) return;
    // Only while it still waits: another tab may have sent it since this bubble was drawn.
    await this.deps.store.settle(item.key, (taken) => this.restore(taken), (stored) => stored.queued === true);
    this.render();
  }

  /** Runs an action's call, marked in flight meanwhile, and settles it by its answer (true: done). */
  private async run(host: HostState, key: string, call: () => Promise<CallResult<Receipt>>): Promise<boolean> {
    this.inFlight.add(key);
    try { return await this.settleAction(host, key, await call()); } finally { this.inFlight.delete(key); }
  }

  async choose(line: RemoteLine, index: number): Promise<void> {
    const host = this.current;
    if (host && this.botId && !this.kept()) await this.decide(host, this.botId, line.id, line.text, "chat.choose", { index });
  }

  /** A card's Send: each question's pick, or the user's own words for it (when the host takes words). */
  async answer(line: RemoteLine): Promise<void> {
    const host = this.current;
    const botId = this.botId;
    if (!host || !botId || this.kept()) return;
    const key = this.lineKey(line.id);
    const count = line.choices ? 1 : line.questions?.length ?? 0;
    const words = Array.from({ length: count }, (_, i) => host.features >= 2 ? this.ownWords.get(key)?.[i]?.trim() ?? "" : "");
    const picks = Array.from({ length: count }, (_, i) => words[i] ? -1 : this.picks.get(key)?.[i] ?? -1);
    if (!count || picks.some((pick, i) => pick < 0 && !words[i])) return;
    if (line.choices) {
      if (words[0]) await this.decide(host, botId, line.id, line.text, "chat.answer", { text: words[0] });
      else await this.decide(host, botId, line.id, line.text, "chat.choose", { index: picks[0]! });
    } else await this.decide(host, botId, line.id, line.text, "chat.answer", { picks: picks.map((pick, i) => words[i] ? { other: words[i]! } : pick) });
  }

  /** Words in a card's own-words field: they take the place of that question's pick. */
  private typedAnswer(lineKey: string, question: number, count: number, value: string): void {
    const words = this.ownWords.get(lineKey) ?? Array<string>(count).fill("");
    words[question] = value;
    this.ownWords.set(lineKey, words);
    const picks = this.picks.get(lineKey);
    if (picks && value.trim()) picks[question] = -1;
    this.render();
  }

  /** Words typed for a question that was answered elsewhere first go into the open chat's draft, once. */
  private handBackWords(host: HostState | null): void {
    const chat = host && this.chat?.botId === this.botId && !this.kept() ? this.chat : null;
    if (!host || !chat) return;
    const prefix = `${host.pairing.hostId}/${chat.botId}/`;
    for (const [key, words] of this.ownWords) {
      if (!key.startsWith(prefix)) continue;
      const lineId = key.slice(prefix.length);
      const line = chat.lines.find((item) => item.id === lineId);
      const over = line ? line.answerable !== true : !host.waiting.some((item) => item.botId === chat.botId && item.messageId === lineId);
      // A call of this device's still out, or unconfirmed: not known yet.
      if (!over || this.deciding.has(key) || this.unanswered(host, lineId)) continue;
      this.ownWords.delete(key);
      const text = words.map((word) => word?.trim()).filter(Boolean).join("\n");
      if (text && !this.sent.has(key)) this.wordsBack(text);
    }
  }

  /** Keeps the field being typed in, and its card's Send, above the composer and the keyboard. */
  private revealField(): void {
    const field = this.el.lines.ownerDocument.activeElement;
    if (!(field instanceof HTMLInputElement) || !field.classList.contains("other-input")) return;
    const foot = field.closest(".ic")?.querySelector<HTMLElement>(".ask-foot");
    if (!foot) return;
    const main = this.el.main;
    const over = foot.getBoundingClientRect().bottom - this.clearBottom();
    if (over > 0) main.scrollTop += over;
  }

  /**
   * The lowest a line brought into view may end: above the composer, and above the work pill and the jump button when
   * either shows (they lie over the chat, remote.css).
   */
  private clearBottom(): number {
    const main = this.el.main;
    const top = this.composer?.el.closest<HTMLElement>(".composer")?.getBoundingClientRect().top ?? main.getBoundingClientRect().bottom;
    return top - (!this.work.el.hidden || !this.visual.el.hidden || !this.nearBottom() ? UNDER_PILL : CLEAR);
  }

  /** The open chat's current questions, in order: what the head's pill counts and steps through. */
  private openQuestions(host: HostState): string[] {
    const chat = this.chat?.botId === this.botId ? this.chat : null;
    if (!chat) return [];
    const earlier = this.earlierLines(host);
    const listed = new Set(this.fresh(host).filter((item) => item.botId === chat.botId).map((item) => item.messageId));
    return this.chatLines(chat, host).filter((line) => !earlier.has(line.id) && !this.sent.has(this.lineKey(line.id))
      && ((line.answerable === true && !!(line.choices || line.questions || line.approval)) || line.approvalCut === true
        || (line.elsewhere === true && !line.approval && listed.has(line.id)))).map((line) => line.id);
  }

  private nextQuestion(host: HostState): void {
    const open = this.openQuestions(host);
    if (!open.length) return;
    const next = open[(open.indexOf(this.stepped ?? "") + 1) % open.length]!;
    this.stepped = next;
    const find = () => [...this.el.lines.querySelectorAll<HTMLElement>("[data-line]")].find((el) => el.dataset.line === next);
    if (!find() && this.past?.end) { this.past.end = null; this.renderChat(host); }
    const target = find();
    if (target) this.reveal(target);
  }

  /** A question's line brought into view and marked: its question and options seen, not only the top of a long message. */
  private reveal(target: HTMLElement): void {
    for (const el of this.el.lines.querySelectorAll(".flash")) el.classList.remove("flash");
    target.scrollIntoView?.({ block: "center" });
    target.classList.add("flash");
    const main = this.el.main;
    const top = main.getBoundingClientRect().top;
    const bottom = this.clearBottom();
    const line = target.getBoundingClientRect();
    // It fits: centring alone can still leave its end under the composer.
    if (line.height <= bottom - top) { if (line.bottom > bottom) main.scrollTop += line.bottom - bottom; return; }
    // Taller than the view: its end (the question's last words and the card), or the card's top when the card is taller.
    const card = target.querySelector(".ic")?.getBoundingClientRect();
    main.scrollTop += card && card.height > bottom - top ? card.top - top : line.bottom - bottom;
  }

  private async decide(host: HostState, botId: string, messageId: string, text: string, op: "chat.choose" | "chat.answer" | "approval.answer", args: { index: number; action?: string; hash?: string } | { text: string } | { picks: Array<number | { other: string }> }): Promise<boolean> {
    if (host.state !== "live") { this.say(op === "approval.answer" ? T.approvalOffline : T.offlineDraft, host.pairing.hostId); this.render(); return false; }
    const lineKey = `${host.pairing.hostId}/${botId}/${messageId}`;
    // One decision per line from this tab (a double tap does nothing), and none while one is unconfirmed.
    if (this.deciding.has(lineKey) || this.deps.store.unconfirmed().some((x) => x.hostId === host.pairing.hostId && x.botId === botId && x.messageId === messageId)) return false;
    this.deciding.add(lineKey);
    const key = actionKey();
    this.deps.store.addUnconfirmed({ key, hostId: host.pairing.hostId, botId, op, text: text.slice(0, 80), at: this.now(), messageId });
    this.render();
    try {
      const done = await this.run(host, key, () => host.conn.call<Receipt>(op, { botId, messageId, key, ...args }));
      // Words are no button: the card shows none picked.
      // Taken: the words went; refused or not known, they stay (or go back to the draft once the question is over).
      if (done) this.ownWords.delete(lineKey);
      if (done && this.hosts.get(host.pairing.hostId) === host) this.sent.set(lineKey, "picks" in args ? args.picks.map((pick) => typeof pick === "number" ? pick : -1) : "index" in args ? [args.index] : [-1]);
      return done;
    } finally {
      this.deciding.delete(lineKey);
      this.picks.delete(lineKey);
      this.render();
    }
  }

  /** A tap on a tool approval card's button: sent now or not at all, with the hash of the card as shown. */
  private async approve(botId: string, line: RemoteLine, index: number): Promise<void> {
    const host = this.current;
    const card = line.approval;
    if (!host || !card || this.botId !== botId || this.kept()) return;
    await this.decide(host, botId, line.id, card.command, "approval.answer", { index, action: card.buttons[index]!.action, hash: card.hash });
  }

  /** The open chat is the kept copy, not read since the page opened. */
  private kept(): boolean { return this.stored.has(`${this.hostId}/${this.botId}`); }

  /** A tap on an option: picked (for its question), nothing sent; Send sends the picks. */
  private pick(lineKey: string, question: number, option: number, count: number): void {
    const picks = this.picks.get(lineKey) ?? Array.from({ length: count }, () => -1);
    picks[question] = option;
    this.picks.set(lineKey, picks);
    this.render();
  }

  /** A line's key in this page: host, bot and message (picks and decisions never mix across hosts or bots). */
  private lineKey(messageId: string): string { return `${this.hostId ?? ""}/${this.botId ?? ""}/${messageId}`; }

  /** A message too old to be sent again by itself, sent again under its own key on the user's tap. */
  async resendSame(host: HostState, item: Unconfirmed): Promise<void> {
    if (item.op !== "chat.send" || host.state !== "live" || this.inFlight.has(item.key)) return;
    const over = this.overLimit(host, item.text);
    if (over) { this.say(over, host.pairing.hostId); this.renderNotice(); return; }
    if (item.pictures?.length) {
      // The computer may have dropped the pictures since (a day): up again, then the same key.
      await this.deps.store.requeue(item.key);
      this.pictures.retry(item.pictures.map((picture) => picture.id));
      this.render();
      await this.pump(host, item.botId);
      return;
    }
    await this.run(host, item.key, () => this.sendCall(host, item));
  }

  /** Stops tracking an unconfirmed action (nothing is sent; its words are not put back). */
  async forget(item: Unconfirmed): Promise<void> {
    if (this.inFlight.has(item.key)) return;
    await this.deps.store.settle(item.key);
    this.say(T.forgotten, item.hostId);
    this.render();
  }

  /** The stop of a turn not finished with yet, if any. */
  private stopOf(hostId: string, botId: string, turnId: string): Unconfirmed | undefined {
    return this.deps.store.unconfirmed().find((x) => x.op === "turn.stop" && x.hostId === hostId && x.botId === botId && x.turnId === turnId);
  }

  /** Stops the reply on screen: that turn only, now or once connected. */
  async stop(): Promise<void> {
    const host = this.current;
    const botId = this.botId;
    const turnId = this.chat?.botId === botId ? this.chat?.running?.turnId : undefined;
    if (!host || !botId || !turnId || host.features < 2 || this.stopOf(host.pairing.hostId, botId, turnId)) return;
    this.deps.store.addUnconfirmed({ key: actionKey(), hostId: host.pairing.hostId, botId, op: "turn.stop", text: "", turnId, at: this.now(), queued: true });
    this.render();
    await this.pumpStops(host);
  }

  /**
   * Sends this host's waiting stops. One that went out unanswered is asked about, and sent again under its key if the
   * host never had it: it names its turn, so it can never stop a later reply.
   */
  private async pumpStops(host: HostState): Promise<void> {
    const hostId = host.pairing.hostId;
    if (this.stopPumps.has(hostId)) return;
    this.stopPumps.add(hostId);
    const store = this.deps.store;
    let again = false;
    try {
      for (const item of store.unconfirmed().filter((x) => x.hostId === hostId && x.op === "turn.stop")) {
        if (this.now() - item.at > SEND_AGE_MS) { if (await store.settle(item.key)) this.say(T.stopExpired, hostId); continue; }
        if (this.hosts.get(hostId) !== host || host.state !== "live") break;
        if (!item.queued) {
          const answer = await host.conn.call<Receipt>("receipt", { key: item.key });
          if (!answer.ok || answer.result.state === "pending") { again = true; continue; }
          if (answer.result.state !== "unknown") { await this.settleAction(host, item.key, answer); continue; }
        }
        if (host.state !== "live" || !await store.markSent(item.key)) continue;
        await this.run(host, item.key, () => host.conn.call<Receipt>("turn.stop", { botId: item.botId, turnId: item.turnId, key: item.key }));
        if (store.unconfirmed().some((x) => x.key === item.key)) again = true;
      }
    } finally {
      this.stopPumps.delete(hostId);
    }
    if (again && !this.stopRetries.has(hostId)) {
      this.stopRetries.set(hostId, setTimeout(() => { this.stopRetries.delete(hostId); if (this.hosts.get(hostId) === host) void this.pumpStops(host); }, SEND_RETRY_MS * 2));
    }
    this.render();
  }

  /** A stop's answer: taken, or the reply had finished (said quietly), or refused; else it is still on its way. */
  private async settleStop(host: HostState, item: Unconfirmed, result: CallResult<Receipt>): Promise<boolean> {
    const store = this.deps.store;
    const hostId = host.pairing.hostId;
    const error = result.ok ? result.result.state === "failed" ? result.result.error : undefined : result.error;
    let done = false;
    if (result.ok && result.result.state === "done") {
      this.stopped.add(`${hostId}/${item.botId}/${item.turnId}`);
      done = await store.settle(item.key);
    } else if (!result.ok && result.error.code === "offline") await store.markQueued(item.key);
    else if (error && !(!result.ok && ["unconfirmed", "timeout", "busy"].includes(error.code))) {
      if (await store.settle(item.key)) this.say(error.code === "finished" ? T.alreadyDone : `${T.failed}: ${errorText(error)}`, hostId);
    }
    this.render();
    this.refreshList(host);
    if (hostId === this.hostId) this.refreshChat();
    return done;
  }

  private async settleAction(host: HostState, key: string, result: CallResult<Receipt>): Promise<boolean> {
    const store = this.deps.store;
    const hostId = host.pairing.hostId;
    const item = store.unconfirmed().find((x) => x.key === key);
    if (item?.op === "turn.stop") return this.settleStop(host, item, result);
    const message = item?.op === "chat.send" ? item : null;
    const done = result.ok && result.result.state === "done";
    const failed = async (error: { code: string; message: string } | undefined, words: string) => {
      if (!await store.settle(key, (taken) => this.restore(taken))) return;
      if (message) this.echoes.push({ key, hostId, botId: message.botId, text: message.text, ...(message.pictures ? { pictures: message.pictures } : {}), ...(message.to ? { to: message.to } : {}), state: "failed", after: 0, error: errorText(error) });
      this.say(words, hostId);
    };
    const lost = message?.pictures && (result.ok ? result.result.error : result.error)?.code === "upload_missing";
    const reuploads = (this.reuploads.get(key) ?? 0) + 1;
    if (lost && reuploads <= REUPLOADS) {
      // Swept or gone on the computer: nothing was sent, so they are uploaded again and the message goes then.
      this.reuploads.set(key, reuploads);
      await store.markQueued(key);
      this.pictures.retry(message.pictures!.map((picture) => picture.id));
    } else if (result.ok) {
      const receipt = result.result;
      if (receipt.state === "done") {
        this.decided(item);
        // Off this device first: a page closed in between asks for the receipt again, and finds nothing left over.
        if (message?.pictures) this.pictures.sent(message.pictures.map((picture) => picture.id));
        if (await store.settle(key) && message) this.echoes.push({ key, hostId, botId: message.botId, text: message.text, ...(message.pictures ? { pictures: message.pictures } : {}), ...(message.to ? { to: message.to } : {}), state: "sent", after: this.readSeq });
      } else if (receipt.state === "failed") await failed(receipt.error, `${T.failed}: ${errorText(receipt.error)}`);
      else if (receipt.state === "unknown" && !message) await store.markUnknown(key);
      else if (receipt.state === "pending" && message) this.held.add(key);
      // pending: kept, its receipt is checked later.
    } else if (result.error.code === "unconfirmed" || result.error.code === "timeout" || result.error.code === "busy") {
      // `busy`: the host turned the call away before its gateway, but the same key may be out from another tab: kept
      // unconfirmed and checked by receipt, never taken as "not sent".
      if (!message) this.say(T.unconfirmed, hostId);
    } else if (result.error.code === "offline" && message) {
      await store.markQueued(key); // not sent at all: it waits for the connection
    } else {
      // A definite refusal, or not sent at all (offline before sending): nothing happened; a message's words go back.
      await failed(result.error, result.error.code === "offline" ? (item?.op === "approval.answer" ? T.approvalOffline : T.offlineDraft) : errorText(result.error));
    }
    if (message && result.ok) {
      const receipt = result.result as { state: string; messageId?: string };
      if (receipt.state === "done" && receipt.messageId) this.awaited = { key: `${hostId}/${message.botId}`, reply: receipt.messageId, until: this.now() + REPLY_WAIT_MS };
    }
    if (message) this.pruneEchoes(hostId, message.botId);
    this.render();
    // The answer may have changed the chat, its waiting questions and progress; what is followed comes by itself.
    this.refreshList(host);
    if (hostId === this.hostId) {
      if (message && !host.follows.on("chat", message.botId)) void this.read(true);
      else this.refreshChat();
    }
    return done;
  }

  /**
   * A message that did not go: its words back into its own chat's draft (that chat's composer when it is open), never
   * another chat's; a host removed from this device meanwhile gets nothing back.
   */
  private restore(item: Unconfirmed): void {
    if (item.op !== "chat.send" || !item.text || !this.hosts.has(item.hostId)) return;
    const composer = this.composer;
    const open = composer?.live && composer.hostId === item.hostId && composer.botId === item.botId ? composer : null;
    // The open chat's draft is the composer (it may be newer than the stored one).
    const draft = open ? open.el.value : this.deps.store.draft(item.hostId, item.botId);
    const pasted = open ? open.paste : this.deps.store.paste(item.hostId, item.botId);
    const sent = splitPasted(item.text);
    // Already back (another tab of a browser without Web Locks settled the same action too): not a second copy.
    const there = (now: string, was: string): boolean => was === "" || now === was || now.startsWith(`${was}\n`);
    if ((there(draft, sent.text) && there(pasted ?? "", sent.pasted ?? "")) || open?.restores.includes(item.text)) return;
    if (open?.composing) { open.restores.push(item.text); return; }
    // The paste first: it has its own record, and a chip again.
    if (sent.pasted !== null) {
      const joined = there(pasted ?? "", sent.pasted) ? pasted : pasted === null ? sent.pasted : `${sent.pasted}\n${pasted}`;
      if (open) this.setPaste(open, joined);
      else this.deps.store.setPaste(item.hostId, item.botId, joined);
    }
    if (there(draft, sent.text)) return;
    const text = draft ? `${sent.text}\n${draft}` : sent.text;
    this.deps.store.setDraft(item.hostId, item.botId, text);
    if (open) { open.el.value = text; this.fit(open.el); this.composerResize(() => this.renderPaste()); }
  }

  /** Words that came back while the user was composing, put in front once the composition ended (or the chat left). */
  private flushRestores(composer: Composer): void {
    if (!composer.restores.length) return;
    const back = composer.restores.splice(0).map(splitPasted);
    const words = back.map((item) => item.text).filter(Boolean).join("\n");
    const pasted = back.map((item) => item.pasted).filter((item): item is string => item !== null);
    if (words) composer.el.value = composer.el.value ? `${words}\n${composer.el.value}` : words;
    this.fit(composer.el);
    this.saveDraft(composer);
    if (pasted.length) this.setPaste(composer, [...pasted, ...(composer.paste === null ? [] : [composer.paste])].join("\n"));
  }

  /**
   * After a reconnect (or on the check button): asks the host what became of each unconfirmed action of this host, one
   * check at a time, skipping actions whose call is still out from this tab. Never sends an action again. `unknown`
   * keeps the action unconfirmed (it may still be on its way).
   */
  async checkReceipts(host: HostState, asked = true): Promise<void> {
    const hostId = host.pairing.hostId;
    // Messages have their own way there (`pump`); a tap on Check tries them at once.
    if (asked) this.wake(hostId);
    if (this.checking.has(hostId)) return;
    this.checking.add(hostId);
    let unknown = false;
    try {
      for (const item of this.deps.store.unconfirmed().filter((x) => x.hostId === hostId && x.op !== "chat.send" && x.op !== "turn.stop" && !this.inFlight.has(x.key))) {
        const answer = await host.conn.call<Receipt>("receipt", { key: item.key });
        if (!answer.ok || this.inFlight.has(item.key)) continue;
        const state = answer.result.state;
        const error = answer.result.error;
        if (state === "done") { this.decided(item); await this.deps.store.settle(item.key); }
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
      const replaced = this.hosts.get(pairing.hostId)?.pairing;
      if (replaced && replaced.deviceId !== pairing.deviceId) { void this.deps.offline?.purge(replaced, "removed"); this.forgetChats(pairing.hostId); }
      this.deps.store.savePairing(pairing);
      this.pairLink = null;
      this.pairPaste.value = "";
      this.adding = false;
      this.menuOpen = false;
      this.addHost(pairing);
      // A chat of another computer is not this one's.
      if (this.hostId !== pairing.hostId && this.botId !== null) { this.history.closed(); this.botId = null; this.chat = null; this.focus = null; this.shownChat = null; this.past = null; this.logs.clear(); }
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
    const gone = this.hosts.get(hostId)?.pairing;
    if (gone) void this.deps.offline?.purge(gone, "removed");
    this.hosts.get(hostId)?.conn.stop();
    this.disarmSync(hostId);
    this.hosts.delete(hostId);
    this.lists.delete(hostId);
    this.forgetChats(hostId);
    this.deps.store.removePairing(hostId);
    for (const map of [this.ownWords, this.picks]) for (const key of [...map.keys()]) if (key.startsWith(`${hostId}/`)) map.delete(key);
    this.pictures.removeHost(hostId);
    this.files.forget(hostId);
    if (this.notice?.hostId === hostId) this.notice = null;
    if (this.hostId === hostId) {
      this.hostId = this.hosts.keys().next().value ?? null;
      if (this.botId !== null) this.history.closed();
      this.botId = null; this.chat = null; this.focus = null; this.shownChat = null; this.past = null; this.logs.clear();
    }
    this.leaveReads();
    this.render();
  }

  // ----------------------------------------------------------------------------------------------
  // Rendering: in place. The open chat's composer, the pairing and search fields and the panes stay; only the visible
  // pane is redrawn.

  /** Something in the chat grew (a chart, a picture): a chat at its end stays there, unless a finger is on it. */
  private keepEnd(resize: () => void): void {
    const main = this.el.main;
    const pin = this.botId !== null && this.nearBottom() && !this.touching;
    // Read further up, what grows above the lines in view must not push them: a browser with scroll anchoring holds them
    // itself; one without (iOS Safari) is held here.
    const anchored = typeof CSS !== "undefined" && CSS.supports?.("overflow-anchor", "auto");
    const keepPlace = !pin && !anchored && !this.touching && this.botId !== null ? this.placeHeld() : null;
    resize();
    if (pin) main.scrollTop = main.scrollHeight;
    else keepPlace?.();
  }

  /**
   * The composer's own change of height (its words, its pictures): a chat at its end stays there. Only a change moves
   * it, so a redraw leaves a chat the finger put just above its end where it is.
   */
  private composerResize(change: () => void): void {
    const pin = this.botId !== null && this.nearBottom() && !this.touching;
    // Nothing to hold in place: the box is not measured (each measure lays the page out).
    if (!pin) { change(); return; }
    const height = this.el.composerBox.offsetHeight;
    change();
    if (this.el.composerBox.offsetHeight !== height) this.el.main.scrollTop = this.el.main.scrollHeight;
  }

  /** A second computer's width: the bot list stays left of the chat. */
  private wide(): boolean { return typeof window !== "undefined" && window.matchMedia?.(WIDE).matches === true; }

  render(): void {
    const host = this.current;
    this.syncComposer();
    const chatOpen = host !== null && this.botId !== null;
    // The widgets are of the chat that is open: they go when it does.
    if (this.widgets.open && !(chatOpen && host.state !== "revoked" && this.widgets.of(host.pairing.hostId, this.botId!))) this.dropWidgets();
    // Not `classList`: `kb` is the viewport's.
    this.el.app.className = `app${chatOpen ? " chat-open" : ""}${this.widgets.open ? " widgets-open" : ""}${this.el.app.classList.contains("kb") ? " kb" : ""}`;
    this.handBackWords(chatOpen ? host : null);
    this.files.show(chatOpen && host.state !== "revoked" ? { hostId: host.pairing.hostId, botId: this.botId! } : null);
    this.renderStrip(host, chatOpen);
    // Pictures make the composer taller: a chat at its end stays there.
    this.composerResize(() => { this.renderTray(chatOpen ? host : null); this.renderPaste(); });
    sync(this.el.header, chatOpen && host ? this.chatHeader(host) : this.hostHeader(host));
    this.renderMenu();
    this.placeBots(host);
    // Before the pairing card and the notice, which move into the settings page while it is open.
    this.settings.render();
    this.botPage.render();
    this.renderPair();
    this.renderNotice();
    const bar = this.unconfirmedBar(host);
    sync(this.el.unconfirmed, bar ? [bar] : []);
    sync(this.el.empty, !this.hosts.size ? [h("p", { class: "empty" }, T.noHosts)] : []);
    this.renderChat(host);
    this.widgets.update();
    // A sheet left over from another chat goes with it.
    if (this.allowSheet.open && !this.allowSheet.of(this.hostId, this.botId)) this.allowSheet.close();
    this.allowSheet.update();
    this.pasteSheet.update(chatOpen && host.state !== "revoked" ? `${host.pairing.hostId}/${this.botId}` : "");
    this.syncJump();
    const address = chatOpen ? chatAddress(host.pairing.hostId, this.botId!) : "";
    if (address !== this.addressed) { this.addressed = address; this.deps.address?.write(address); }
  }

  /** A host not connected, or content kept from before: what shows stays readable, with how old it is. */
  private renderStrip(host: HostState | null, chatOpen: boolean): void {
    const down = host !== null && (host.shown === "connecting" || host.shown === "offline") && host.loaded;
    const kept = host !== null && host.state !== "revoked" && (chatOpen ? this.kept() : host.stored === true);
    const at = down || kept ? chatOpen ? this.readAt.get(`${host!.pairing.hostId}/${this.botId}`) : host!.listAt : undefined;
    const when = at === undefined ? "" : rowTime(new Date(at).toISOString(), this.now(), zh);
    const words = host?.state === "live" ? `${T.stale} · ${when}` : T.reconnecting(when);
    sync(this.el.strip, down || kept ? [h("div", { class: `strip${kept ? " kept" : ""}`, role: "status" }, svg(host!.state === "live" ? ICON.clock : ICON.noNet, host!.state === "live" ? T.stale : T.offline), h("span", {}, words))] : []);
  }

  /** Words typed for a question answered elsewhere first: into the open chat's draft. */
  private wordsBack(words: string): void {
    if (!this.hostId || !this.botId) return;
    this.restore({ key: "", hostId: this.hostId, botId: this.botId, op: "chat.send", text: words, at: this.now() });
    this.say(T.alreadyAnswered, this.hostId);
  }

  /** A decision the host took: the words typed for it are not handed back. */
  private decided(item: Unconfirmed | undefined): void {
    if (item?.messageId) this.ownWords.delete(`${item.hostId}/${item.botId}/${item.messageId}`);
  }

  /** The work pill: the reply under way (with stop), else the bot's running workers. */
  private syncWork(chat: RemoteChat | null, bot: RemoteBot | undefined, host: HostState): void {
    const running = chat?.running;
    const workers = bot ? runningOf(bot) : [];
    let work: Work | null = null;
    if (running) {
      const key = `${host.pairing.hostId}/${chat.botId}/${running.turnId}`;
      let since = running.since ? Date.parse(running.since) : NaN;
      if (Number.isNaN(since)) {
        since = this.seenAt.get(key) ?? this.now();
        this.seenAt.set(key, since);
      }
      const item = this.stopOf(host.pairing.hostId, chat.botId, running.turnId);
      work = { text: running.steps.at(-1) ?? T.writing, since,
        writing: !chat.lines.some((line) => line.id === running.replyId && line.text),
        stop: host.features < 2 ? null : item ? (item.queued && host.state !== "live" ? "queued" : "stopping") : this.stopped.has(key) ? "stopping" : "ready",
        open: host.work && host.state === "live" ? this.logs.find(host.pairing.hostId, chat.botId, running.replyId)?.open === true : null };
    } else if (workers.length) {
      work = { text: workers.length > 1 ? T.runningPill(workers.length) : workers[0]!.step ?? workers[0]!.title, since: Math.min(...workers.map((worker) => worker.startedAt)), stop: null, writing: false, open: host.work && host.state === "live" && this.botId ? this.folds.get(`${host.pairing.hostId}/${this.botId}/crew`) === true : null };
    }
    this.work.show(work, this.visible());
    this.el.pane.classList.toggle("with-work", work !== null);
  }

  /**
   * The visual replies button: only with an agent that can change them (`ready`'s `graphic`); of a kept list or with the
   * computer away it shows but cannot be tapped.
   */
  private syncVisual(bot: RemoteBot | undefined, host: HostState): void {
    const offered = host.state !== "revoked" && (host.state !== "live" || host.conn.graphic === true);
    this.visual.show(bot?.graphic && offered && this.botId ? {
      hostId: host.pairing.hostId, botId: this.botId, graphic: bot.graphic,
      live: host.state === "live" && !host.stored, listAsked: host.listAsked ?? 0,
    } : null);
    if (this.settings.open || this.botPage.open || this.widgets.open || this.files.open) this.visual.close();
    this.el.pane.classList.toggle("with-graphic", !this.visual.el.hidden);
  }

  /**
   * The engine button: only for a bot with a choice, and only with an agent that takes it (`ready`'s `answerWith`); with
   * the computer away, or of a kept chat, it shows the engine but cannot be tapped.
   */
  private syncEngine(chat: RemoteChat | null, host: HostState): void {
    const offered = host.state !== "revoked" && (host.state !== "live" || host.conn.answerWith === true);
    const key = `${host.pairing.hostId}/${this.botId}`;
    this.engines.show(chat?.answer && offered && this.botId ? {
      hostId: host.pairing.hostId, botId: this.botId, answer: chat.answer,
      live: host.state === "live" && !this.stored.has(key), chatAsked: this.chatAsked.get(key) ?? 0,
    } : null);
    if (this.settings.open || this.botPage.open || this.widgets.open || this.files.open) this.engines.close();
  }

  /** The notice, when it is the page's or the current host's. */
  private renderNotice(): void {
    const notice = this.notice && (this.notice.hostId === null || this.notice.hostId === this.hostId) ? this.notice : null;
    const nodes = () => notice ? [h("div", { class: "notice", role: "status", onclick: () => { this.notice = null; this.render(); } }, notice.text)] : [];
    sync(this.el.notice, this.settings.open ? [] : nodes());
    sync(this.settings.notice, this.settings.open ? nodes() : []);
  }

  /**
   * The pairing card: an opened link's host or no host paired yet (in the page), else adding a host (in the host menu;
   * in the page if the menu was closed meanwhile, as after a failed pairing).
   */
  private renderPair(): void {
    const { card, title, button } = this.pairCard;
    // On the settings page only when asked for there.
    if (this.settings.open ? !this.adding : !this.pairLink && this.hosts.size && !this.adding) { card.remove(); return; }
    title.textContent = this.pairLink ? `${T.pairTitle}: ${this.pairLink.hostName}` : T.pairNew;
    this.pairPaste.hidden = this.pairLink !== null;
    button.disabled = this.pairBusy;
    button.textContent = this.pairBusy ? T.pairing : T.pairBtn;
    const where = this.settings.open ? this.settings.pair : !this.pairLink && this.hosts.size && this.menuOpen ? this.el.menuPair : this.el.pair;
    if (card.parentElement !== where) where.replaceChildren(card);
  }

  /** The one host button: the shown host's name and state; its menu holds the rest. */
  private hostChip(host: HostState | null): HTMLElement {
    // The other hosts' questions, which no row on screen shows.
    const others = [...this.hosts.values()].reduce((sum, item) => sum + (item === host ? 0 : this.counted(item).length), 0);
    return h("button", { class: `host-chip${this.menuOpen ? " open" : ""}`, title: T.hosts, "aria-haspopup": "menu", "aria-expanded": String(this.menuOpen),
      onclick: () => { this.menuOpen = !this.menuOpen; if (!this.menuOpen) this.adding = false; this.render(); } },
    h("span", { class: "host-name" }, host ? host.pairing.hostName : "Botling"), host ? this.dot(host.shown) : null,
    others ? h("span", { class: "badge waiting", title: T.otherHosts(others), "aria-label": T.otherHosts(others) }, String(others)) : null, svg(ICON.down, T.hosts));
  }

  private hostHeader(host: HostState | null): Node[] {
    return [this.hostChip(host), h("span", { class: "spacer" })];
  }

  /** An open chat's head: back, the bot (its face, name and state; a tap goes back too) and its waiting pill. */
  private chatHeader(host: HostState): Node[] {
    const bot = host.bots.find((item) => item.id === this.botId);
    const running = bot ? runningOf(bot).length : 0;
    const asks = this.openQuestions(host).length;
    const nodes: Array<Node | null> = [
      this.wide() ? this.hostChip(host) : null,
      h("button", { class: "back", title: T.back, "aria-label": T.back, onclick: () => this.closeChat() }, svg(ICON.back, T.back)),
      // The name opens the bot's settings where the computer offers them (remembered while it is away); else it goes back.
      h("button", { class: `chat-who${host.prefs ? " to-settings" : ""}`, title: host.prefs ? BOT_WORDS.title : T.back,
        onclick: () => {
          // The page's own settings are over the chat (wide screens keep the header): nothing is opened under them.
          if (this.settings.open) return;
          if (host.prefs && this.botId) this.botPage.show({ hostId: host.pairing.hostId, botId: this.botId }, bot?.name ?? this.botId);
          else if (!this.wide()) this.closeChat();
        } },
        h("span", { class: "avatar" }, face(bot?.avatar ?? "", { color: bot?.color ?? null, asleep: !(bot?.working || running) })),
        h("span", { class: "chat-title" }, h("span", { class: "bot-name" }, bot?.name ?? this.botId ?? ""), h("span", { class: "chat-sub" }, host.pairing.hostName)),
        // One dot for the state: the connection's when it is down, else working or idle; its words for a screen reader.
        h("span", { class: "chat-state", title: host.shown !== "live" ? T[host.shown] : bot?.working ? T.writing : running ? T.runningPill(running) : T.live },
          h("span", { class: `dot ${host.shown !== "live" ? host.shown : bot?.working || running ? "working" : "live"}` }),
          h("span", { class: "sr" }, host.shown !== "live" ? T[host.shown] : bot?.working ? T.writing : running ? T.runningPill(running) : T.live)),
        host.prefs ? svg(GEAR, BOT_WORDS.title) : svg(ICON.down, T.back)),
      h("span", { class: "spacer" }),
      asks ? h("button", { class: `pill wait${bot?.ask ? " approval" : ""}`, title: T.waitingPill, "aria-label": `${T.waitingPill} ${asks}`, onclick: () => { this.closeWidgets(); this.nextQuestion(host); } },
        svg(ICON.choices, T.waitingPill), String(asks)) : null,
      this.nextBotButton(host),
      this.widgetsButton(host),
    ];
    return nodes.filter((node): node is Node => node !== null);
  }

  /**
   * To the next bot that waits for an answer (a current question or a tool approval in its chat, so not an item from its
   * memory file alone): the next one below the open one as the list shows them, around to the top; none while no other bot
   * waits, or while the list is only the one kept from before.
   */
  private nextBotButton(host: HostState): HTMLElement | null {
    if (host.stored) return null;
    const asked = new Set(this.fresh(host).filter((item) => item.messageId !== null).map((item) => item.botId));
    const order = this.listOrder(host);
    const at = order.findIndex((bot) => bot.id === this.botId);
    const waiting = [...order.slice(at + 1), ...order.slice(0, Math.max(0, at))]
      .filter((bot) => bot.id !== this.botId && (asked.has(bot.id) || (bot.approvals ?? 0) > 0));
    const next = waiting[0];
    if (!next) return null;
    const words = `${T.nextBot} ${next.name} (${waiting.length})`;
    // `data-next`: the header keeps a button that looks the same, and its tap with it.
    return h("button", { class: "next-bot", "data-next": `${host.pairing.hostId}/${next.id}`, title: words, "aria-label": words, onclick: () => this.openBot(host, next.id) }, svg(ICON.next, words));
  }

  /** The head's last button: this bot's pinned widgets and back. None for a bot without one, or an older host. */
  private widgetsButton(host: HostState): HTMLElement | null {
    if (this.widgets.open) {
      return h("button", { class: "widgets-btn on", title: WIDGET_WORDS.chat, "aria-label": WIDGET_WORDS.chat, "aria-pressed": "true", onclick: () => this.closeWidgets() }, svg(CHAT_ICON, WIDGET_WORDS.chat));
    }
    const summary = this.chat?.botId === this.botId ? this.chat?.widgets : undefined;
    if (!summary || (host.state === "live" && !host.conn.widgets)) return null;
    const tone = summary.tone ?? "";
    return h("button", { class: `widgets-btn ${tone}`, title: WIDGET_WORDS.title, "aria-label": WIDGET_WORDS.title, "aria-pressed": "false", onclick: () => this.openWidgets() },
      svg(WIDGETS_ICON, WIDGET_WORDS.title), tone ? h("span", { class: "widgets-dot" }) : null);
  }

  /** The host menu: every host (state, bots, waiting count, removal), then adding one by a pasted link. */
  private renderMenu(): void {
    this.el.menu.hidden = !this.menuOpen;
    this.el.dim.hidden = !this.menuOpen;
    const rows: Node[] = [...this.hosts.values()].map((host) => {
      const id = host.pairing.hostId;
      const state = T[host.shown];
      return h("div", { class: `host${id === this.hostId ? " on" : ""}`, role: "menuitem", "data-key": id },
        h("button", { class: "host-pick", title: state, onclick: () => { this.adding = false; this.selectHost(id); } },
          this.dot(host.shown),
          h("span", { class: "host-text" }, h("span", { class: "host-label" }, host.pairing.hostName), h("span", { class: `host-sub ${host.shown}` }, T.hostSub(state, host.bots.length))),
          this.counted(host).length ? h("span", { class: "badge waiting" }, String(this.counted(host).length)) : null),
        h("button", { class: "host-remove", title: T.removeHost, "aria-label": `${T.removeHost} ${host.pairing.hostName}`, onclick: () => this.askRemoveHost(id) }, svg(ICON.remove, T.removeHost)));
    });
    if (rows.length) rows.push(h("div", { class: "msep" }));
    rows.push(h("button", { class: `host-add${this.adding ? " on" : ""}`, title: T.addHost, "aria-label": T.addHost, "aria-expanded": String(this.adding),
      onclick: () => { this.adding = !this.adding; if (this.adding) this.menuOpen = true; this.render(); } },
    svg(ICON.add, T.addHost), h("span", {}, T.addHost)));
    sync(this.el.menuHosts, rows);
    sync(this.el.menuFoot, [h("div", { class: "msep" }), h("button", { class: "menu-settings", role: "menuitem", onclick: () => { this.menuOpen = false; this.adding = false; this.render(); this.settings.show(); } },
      svg(GEAR, SETTINGS_WORDS.title), h("span", {}, SETTINGS_WORDS.title))]);
  }

  /**
   * The search field and the bot list, moved (never rebuilt) where they show: a phone's home, the side on a wide window.
   */
  private placeBots(host: HostState | null): void {
    const wide = this.wide();
    const list = host ? [this.searchBox, this.botRows] : [];
    const listed = wide || !this.botId;
    setChildren(this.el.pick, !host || this.botId ? [] : wide ? [this.pickHint] : list);
    setChildren(this.el.side, wide ? list : []);
    if (this.searchInput.value !== this.query) this.searchInput.value = this.query;
    this.searchInput.placeholder = host ? host.conn.search ? T.searchAll : T.searchBots(host.bots.length) : T.search;
    sync(this.botRows, host && listed ? this.botGroups(host) : []);
  }

  /** A fold's state: what the user last chose, else its default. Toggled by its summary. */
  private fold(key: string, open: boolean, summary: Node[], rows: Node[], cls: string): HTMLDetailsElement {
    const details = h("details", { class: cls, "data-key": key }, h("summary", { onclick: () => { this.folds.set(key, !details.open); } }, ...summary), ...rows);
    details.open = this.folds.get(key) ?? open;
    return details;
  }

  /** A bot's sub bots and theirs (none from a host that does not say the Idle group: its rows are all listed). */
  private subBots(host: HostState, botId: string, depth = 0): RemoteBot[] {
    if (depth > 8 || !grouped(host)) return [];
    return host.bots.filter((bot) => bot.parent === botId && bot.id !== botId).flatMap((sub) => [sub, ...this.subBots(host, sub.id, depth + 1)]);
  }

  /** The orange number: this bot's current questions and tool approvals, its sub bots' included (as the desktop counts). */
  private needs(host: HostState, bot: RemoteBot): number {
    const fresh = this.fresh(host);
    return [bot, ...this.subBots(host, bot.id)].reduce((sum, one) => sum + (one.approvals ?? 0) + fresh.filter((item) => item.botId === one.id).length, 0);
  }

  /** The question a tap on the bot's row goes to: a current one of its own, one answerable here first. */
  private askedOf(host: HostState, botId: string): RemoteWaiting | undefined {
    const own = this.fresh(host).filter((item) => item.botId === botId);
    return own.find((item) => item.answerable && item.messageId !== null) ?? own.find((item) => item.messageId !== null) ?? own[0];
  }

  private openBot(host: HostState, botId: string): void {
    // A tool approval first: the bot is held at it. Only a question among the newest lines moves the chat from its end;
    // an older one is reached from the pill at the top of the chat.
    this.openChat(botId, host.bots.find((bot) => bot.id === botId)?.ask?.messageId ?? this.askedOf(host, botId)?.messageId ?? null, true);
  }

  /** The list's groups, each in the order shown. */
  private listGroups(host: HostState): { top: RemoteBot[]; pinned: RemoteBot[]; others: RemoteBot[]; idle: RemoteBot[]; isSub(bot: RemoteBot): boolean } {
    const modern = grouped(host);
    const ids = new Set(host.bots.map((bot) => bot.id));
    // A sub bot whose parent this device does not see has no row to be under.
    const isSub = (bot: RemoteBot) => modern && bot.parent !== null && ids.has(bot.parent);
    let rest = host.bots.filter((bot) => !isSub(bot));
    const take = (test: (bot: RemoteBot) => boolean): RemoteBot[] => {
      const out = rest.filter(test);
      rest = rest.filter((bot) => !out.includes(bot));
      return out;
    };
    const ranked = (a: RemoteBot, b: RemoteBot) => (a.rank ?? 0) - (b.rank ?? 0);
    const time = (bot: RemoteBot) => { const at = bot.lastAt ? Date.parse(bot.lastAt) : NaN; return Number.isNaN(at) ? -Number.MAX_VALUE : at; };
    const top = [...take((bot) => bot.role === "main"), ...take((bot) => bot.maintainer === true)];
    let idle = modern ? take((bot) => bot.idle === true).sort(ranked) : [];
    const pinned = take((bot) => bot.pinned === true).sort(ranked);
    let others: RemoteBot[];
    if (modern) others = take(() => true).sort((a, b) => time(b) - time(a));
    else {
      const asks = (bot: RemoteBot) => Number(this.fresh(host).some((item) => item.botId === bot.id));
      others = take((bot) => asks(bot) > 0 || bot.working || runningOf(bot).length > 0).sort((a, b) => asks(b) - asks(a) || time(b) - time(a));
      idle = rest;
    }
    return { top, pinned, others, idle, isSub };
  }

  /** Every bot as the list has them from the top down, a sub bot after its parent. */
  private listOrder(host: HostState): RemoteBot[] {
    const { top, pinned, others, idle } = this.listGroups(host);
    return [...top, ...pinned, ...others, ...idle].flatMap((bot) => [bot, ...this.subBots(host, bot.id)]);
  }

  /**
   * The desktop's left column (renderer/rail-idle.ts): Main bot and Maintainer, Pinned in the order pinned, the rest
   * newest first, then the folded Idle row with the bots the user sent there; a sub bot is under its parent's row. An
   * older host says no Idle group: bots with questions or work follow Pinned and the rest are Idle. A search is one
   * list over every bot (sub bots and idle ones too), by name or waiting question.
   */
  private botGroups(host: HostState): Node[] {
    const hostId = host.pairing.hostId;
    const modern = grouped(host);
    const row = (bot: RemoteBot) => this.botRow(host, bot);
    const { top, pinned, others, idle, isSub } = this.listGroups(host);
    const query = this.query.trim().toLowerCase();
    if (query) {
      const matches = (bot: RemoteBot) => bot.name.toLowerCase().includes(query)
        || host.waiting.some((item) => item.botId === bot.id && (item.question ?? item.text).toLowerCase().includes(query));
      const found = [...top, ...pinned, ...others, ...idle, ...host.bots.filter(isSub)].filter(matches);
      const messages = this.foundRows(host);
      const named = found.length ? [h("div", { class: "bot-group found", "data-wrap": "found" }, ...found.map(row))] : [];
      return named.length || messages.length ? [...named, ...messages] : [h("p", { class: "empty" }, T.pickBot)];
    }
    const nodes: Node[] = [];
    if (top.length) nodes.push(h("div", { class: "bot-group top", "data-wrap": "top" }, ...top.map(row)));
    if (pinned.length) nodes.push(h("div", { class: "bot-group pinned", "data-wrap": "pinned" }, h("div", { class: "sec" }, T.pinned), ...pinned.map(row)));
    if (others.length) nodes.push(h("div", { class: "bot-group rest", "data-wrap": "rest" }, nodes.length ? h("div", { class: "div" }) : null, ...others.map(row)));
    if (idle.length) {
      const needs = idle.reduce((sum, bot) => sum + this.needs(host, bot), 0);
      // Folded unless the user opens it. An older host's Idle is only a guess from activity: left open, as it was.
      nodes.push(this.fold(`${hostId}/idle`, !modern, [h("span", { class: "fold-label" }, T.idleFold), h("span", { class: "fold-count" }, T.botCount(idle.length)), h("span", { class: "spacer" }),
        ...(needs ? [h("span", { class: "badge waiting" }, String(needs))] : []), svg(ICON.right, T.idleFold)], idle.map(row), "idle bot-group"));
    }
    if (host.cut) nodes.push(h("p", { class: "more list-cut" }, T.listCut));
    return nodes;
  }

  /**
   * A bot's row: face (eyes open at work), name, marks, what waits on you, and the count of its running workers (or of
   * sub bots that need a look), which unfolds them.
   */
  private botRow(host: HostState, bot: RemoteBot): HTMLElement {
    const key = `${host.pairing.hostId}/${bot.id}`;
    const running = runningOf(bot);
    const subs = this.subBots(host, bot.id);
    const busy = subs.filter((sub) => sub.working || runningOf(sub).length > 0 || this.needs(host, sub) > 0);
    const count = running.length || busy.length;
    const open = count > 0 && this.showWorkers.has(key);
    const now = this.now();
    const needs = this.needs(host, bot);
    const unread = this.marks.count(key, bot.unread, host.listAsked);
    const own = this.fresh(host).filter((item) => item.botId === bot.id).length;
    const family = new Set([bot.id, ...subs.map((sub) => sub.id)]);
    const theirs = host.waiting.filter((item) => family.has(item.botId));
    const here = (item: RemoteWaiting) => item.answerable && item.messageId !== null;
    const computer = [bot, ...subs].some((one) => (one.approvals ?? 0) > (one.ask?.here ?? 0)) || theirs.some((item) => !here(item));
    const earlier = theirs.some((item) => here(item) && isEarlier(item, now));
    const label = running.length ? T.runningPill(running.length) : T.subBots(busy.length);
    const mark = (icon: string, words: string, cls: string) => h("span", { class: `mark ${cls}`, role: "img", title: words, "aria-label": words }, svg(icon, words));
    const unfolded: Node[] = !open ? [] : [
      ...subs.map((sub) => this.subBotRow(host, sub)),
      ...running.map((worker) => h("div", { class: "sub" }, spinner(),
        h("span", { class: "sub-text" }, h("span", { class: "sub-title" }, worker.title),
          worker.waiting ? h("span", { class: "sub-step waiting" }, `${T.waitingOn}${worker.waiting}`) : worker.step ? h("span", { class: "sub-step" }, worker.step) : null),
        engineIcon(worker.engine), h("span", { class: "sub-time" }, this.elapsed(now - worker.startedAt)))),
    ];
    return h("div", { class: "bot-row", "data-bot": bot.id, "data-key": key },
      h("div", { class: "bot-line" },
        h("button", { class: `bot${bot.id === this.botId ? " on" : ""}`, onclick: () => this.openBot(host, bot.id) },
          h("span", { class: "avatar" }, face(bot.avatar, { color: bot.color ?? null, asleep: !(bot.working || running.length) })),
          h("span", { class: "bot-text" },
            h("span", { class: "bot-top" }, h("span", { class: "bot-name" }, bot.name), h("span", { class: "bot-time" }, rowTime(bot.lastAt, now, zh))),
            this.preview(host, bot, own)),
          computer ? mark(ICON.lock, T.onComputer, "computer") : null,
          earlier ? mark(ICON.clock, T.earlier, "earlier") : null,
          needs ? h("span", { class: "badge waiting" }, String(needs)) : unread ? h("span", { class: "badge" }, String(unread)) : null),
        count ? h("button", { class: `mini${open ? " on" : ""}`, title: label, "aria-label": label, "aria-expanded": String(open),
          onclick: () => { if (this.showWorkers.has(key)) this.showWorkers.delete(key); else this.showWorkers.add(key); this.render(); } },
        String(count), svg(open ? ICON.down : ICON.right, T.workers)) : null),
      ...unfolded);
  }

  /** A sub bot under its parent's unfolded row: its face, name and what waits on you; a tap opens its chat. */
  private subBotRow(host: HostState, sub: RemoteBot): HTMLElement {
    const needs = this.needs(host, sub);
    const running = runningOf(sub).length;
    return h("button", { class: `sub sub-bot${sub.id === this.botId ? " on" : ""}`, "data-bot": sub.id, onclick: () => this.openBot(host, sub.id) },
      h("span", { class: "avatar" }, face(sub.avatar, { color: sub.color ?? null, asleep: !(sub.working || running) })),
      h("span", { class: "sub-text" }, h("span", { class: "sub-title" }, sub.name), sub.doing ? h("span", { class: "sub-step" }, sub.doing) : null),
      needs ? h("span", { class: "badge waiting" }, String(needs)) : sub.working || running ? h("span", { class: "dot working" }) : null);
  }

  /** A row's second line: the waiting question, else what it is doing, else what stopped it or its last sentence. */
  private preview(host: HostState, bot: RemoteBot, waiting: number): HTMLElement {
    if (bot.ask) return h("span", { class: "preview ask-line approval" }, svg(ICON.choices, T.waitingPill), h("span", { class: "preview-text" }, h("code", {}, ...visible(bot.ask.tool)), " ", ...visible(bot.ask.text.replace(/\s+/g, " "))));
    const asked = waiting ? this.fresh(host).find((item) => item.botId === bot.id) : undefined;
    if (asked) return h("span", { class: "preview ask-line" }, svg(ICON.choices, T.waitingPill), h("span", { class: "preview-text" }, ...inline(plain(asked.question ?? asked.text), false)));
    const running = runningOf(bot);
    if (bot.working || running.length) {
      const doing = bot.doing ?? running[0]?.title ?? T.writing;
      return h("span", { class: "preview doing-line" }, h("span", { class: "dot working" }), h("span", { class: "preview-text" }, ...inline(plain(doing), false)),
        running.length ? h("span", { class: "preview-count" }, `· ${running.length} worker`) : null);
    }
    if (bot.problem) return h("span", { class: "preview problem-line" }, svg(ICON.alert, T.failed), h("span", { class: "preview-text" }, bot.problem));
    return h("span", { class: "preview" }, h("span", { class: "preview-text" }, ...inline(plain(bot.last ?? ""), false)));
  }

  private renderChat(host: HostState | null): void {
    const pane = this.el.pane;
    pane.classList.toggle("no-bot", !host || !this.botId);
    if (!host || !this.botId) {
      this.el.lines.replaceChildren();
      this.drawn.clear();
      this.el.jump.hidden = true;
      this.shownChat = null;
      this.work.show(null, false);
      this.visual.show(null);
      this.engines.show(null);
      pane.classList.remove("with-graphic");
      return;
    }
    const bot = host.bots.find((item) => item.id === this.botId);
    this.el.composerBox.classList.toggle("offline", host.state !== "live");
    const chat = this.chat?.botId === this.botId ? this.chat : null;
    const scroller = this.el.main;
    const chatKey = `${host.pairing.hostId}/${this.botId}`;
    const past = this.past?.key === chatKey ? this.past : null;
    // A read that failed is tried again once the host is back.
    if (past && host.state !== "live") past.failed = false;
    if (this.shownChat !== chatKey) this.drawn.clear();
    const first = chat !== null && this.shownChat !== chatKey;
    // Before anything is measured: it keeps room under the last line.
    const worked = pane.classList.contains("with-work");
    const roomed = pane.classList.contains("with-graphic");
    this.syncWork(chat, bot, host);
    this.syncVisual(bot, host);
    this.syncEngine(chat, host);
    // At its end (and no finger on it): new lines pull the chat along. Otherwise the first line in view is remembered, to
    // keep it there after the redraw.
    const pin = first || (this.nearBottom() && !this.touching);
    const keepPlace = pin ? null : this.placeHeld();
    // At its end again: of much read back, the oldest go.
    if (pin && !first && !this.seek) past?.trim();
    const before = [...this.el.lines.children];
    this.drawLines(chat, bot, host);
    if (!chat) return;
    if (this.seek && host.state === "live") queueMicrotask(() => { void this.seekLine(host); });
    // The running reply's head says its newest step without the line being drawn again.
    const log = chat.running && host.work ? this.logs.find(host.pairing.hostId, chat.botId, chat.running.replyId) : undefined;
    log?.update({ ...log.spec, label: chat.running!.steps.at(-1) ?? T.steps });
    // A running worker's time moves on without its fold being drawn again.
    for (const worker of bot ? runningOf(bot) : []) {
      const time = this.logs.find(host.pairing.hostId, bot!.id, `w:${worker.id}`)?.el.querySelector(".log-head .elapsed");
      const words = this.elapsed(this.now() - worker.startedAt);
      if (time && time.textContent !== words) time.textContent = words;
    }
    this.logs.settle();
    const after = this.el.lines.children;
    const changed = before.length !== after.length || before.some((el, index) => after[index] !== el);
    this.shownChat = chatKey;
    // A chat that does not fill the screen cannot be scrolled: what is older is read without one.
    if (chat.more && scroller.clientHeight > 0 && scroller.scrollHeight <= scroller.clientHeight) queueMicrotask(() => this.edges());
    // Files of lines no longer drawn are let go (held again when their line is drawn).
    if (past?.lines.length) this.files.prune(new Set([...this.el.lines.querySelectorAll<HTMLElement>("[data-line]")].map((el) => el.dataset.line!)));
    const lineEl = (id: string) => [...this.el.lines.querySelectorAll<HTMLElement>("[data-line]")].find((el) => el.dataset.line === id);
    if (this.focus && this.rowFocus) {
      const id = this.focus;
      this.focus = null;
      const target = chat.lines.slice(-NEWEST).some((line) => line.id === id) ? lineEl(id) : undefined;
      if (target) { this.stepped = id; this.reveal(target); return; }
    }
    if (this.focus) {
      const target = lineEl(this.focus);
      this.focus = null;
      if (target) { this.stepped = target.dataset.line!; this.reveal(target); return; }
      // Not among the lines shown: said plainly, and the chat is at its newest line (not left wherever it was).
      this.say(T.olderTarget, host.pairing.hostId);
      this.renderNotice();
      scroller.scrollTop = scroller.scrollHeight;
      return;
    }
    // The scroll is set only when something moved: a redraw with nothing new leaves a drag or a fling alone (a slow drag up
    // from the end was pulled back on every redraw while still within NEAR_BOTTOM, and iOS stops a drag at any set).
    const newest = chat.lines.at(-1);
    const news = `${chat.lines.length}/${newest?.id ?? ""}/${newest?.text.length ?? 0}`;
    const grew = this.news !== news;
    this.news = news;
    // The work pill's room under the last line counts too: a chat at its end goes on to the new end.
    if (pin) { if (first || changed || grew || worked !== pane.classList.contains("with-work") || roomed !== pane.classList.contains("with-graphic")) scroller.scrollTop = scroller.scrollHeight; this.hadAll(); this.syncJump(); return; }
    // The place first: before it, content gone from above can look like the end of the chat.
    keepPlace?.();
    this.syncJump(grew);
  }

  /** Holds the first line in view where it is: the answer puts the chat back after what is above it changed height. */
  private placeHeld(): (() => void) | null {
    const scroller = this.el.main;
    const top = scroller.getBoundingClientRect().top;
    // A question from further back stands above the lines read: older ones come in below it, so it is no anchor.
    const read = this.chat && this.past ? new Set(this.past.all(this.chat).map((line) => line.id)) : null;
    const el = [...this.el.lines.querySelectorAll<HTMLElement>("[data-line]")].find((one) => one.getBoundingClientRect().bottom > top && (!read || read.has(one.dataset.line!)));
    if (!el) return null;
    const id = el.dataset.line!, offset = el.getBoundingClientRect().top - top;
    return () => {
      const kept = [...this.el.lines.querySelectorAll<HTMLElement>("[data-line]")].find((one) => one.dataset.line === id);
      const by = kept ? kept.getBoundingClientRect().top - top - offset : 0;
      if (by) scroller.scrollTop += by;
    };
  }

  /**
   * The chat's lines, then the messages still on their way. A line is touched only when what it shows changed, and one
   * whose words or state alone changed is changed in place (dom.ts `morph`), so a selection, an open fold and a chart's
   * frame stay.
   */
  private drawLines(chat: RemoteChat | null, bot: RemoteBot | undefined, host: HostState): void {
    const used = new Set<string>();
    const kept = (id: string, sig: string, rest: string, make: (shown: ReadonlySet<string>) => HTMLElement): HTMLElement => {
      used.add(id);
      const hit = this.drawn.get(id);
      if (hit && hit.sig === sig) return hit.el;
      if (hit && hit.rest === rest) {
        morph(hit.el, make(new Set([...hit.el.querySelectorAll<HTMLElement>("[data-render]")].map((el) => el.dataset.render!))));
        this.drawn.set(id, { sig, rest, el: hit.el });
        return hit.el;
      }
      const el = make(new Set());
      this.drawn.set(id, { sig, rest, el });
      return el;
    };
    const nodes: HTMLElement[] = [];
    const all = chat ? this.chatLines(chat, host) : [];
    const past = chat && this.past?.key === `${host.pairing.hostId}/${chat.botId}` ? this.past : null;
    const { start, end } = past ? past.window(all) : { start: 0, end: all.length };
    const older = chat ? this.olderRow(chat, host, start) : null;
    if (older) nodes.push(kept("\u0000more", older.sig, older.sig, older.make));
    if (!chat) {
      const words = host.state === "live" || host.state === "connecting" ? T.loading : T.offlineEmpty;
      nodes.push(kept("\u0000none", words, "", () => h("p", { class: "empty loading" }, words)));
    }
    for (const line of all.slice(start, end)) {
      const key = this.lineKey(line.id);
      const { h: _hash, text, state, cut, ...others } = line;
      const away = !!line.renders?.length && this.kept() && host.state !== "live";
      const approval = others.approval ? [host.state === "live", this.kept(), this.unanswered(host, line.id)] : null;
      const over = this.over(line, host, bot);
      const rest = JSON.stringify([over, others, this.deciding.has(key), this.picks.get(key) ?? null, this.sent.get(key) ?? null, this.kept() && !!(others.choices || others.questions), away, approval,
        others.choices || others.questions ? [this.ownWords.get(key) ?? null, host.features >= 2] : null, this.files.sig(host.pairing.hostId), host.work === true, chat!.running?.replyId === line.id]);
      const card = line.choices || line.questions;
      // A question card is always changed in place (its field keeps the focus and an IME composition): only its shape, not
      // its state, asks for a new one.
      const shape = card ? JSON.stringify(["card", line.choices?.length, line.questions?.map((item) => item.options.length), line.renders?.length, line.cards?.length, away, over]) : rest;
      nodes.push(kept(line.id, `${rest}\u0000${state}${cut}\u0000${text}`, shape, (shown) => this.lineView(line, bot, shown, away, over)));
    }
    // What is on its way and what is under the chat follow its newest line: not drawn while that is not.
    for (const mine of end === all.length ? this.outgoing(host.pairing.hostId, this.botId!, chat) : []) {
      // Its buttons depend on the connection too. Built anew on a change, never morphed: a button kept in place would keep
      // the listener of the state before (a failed message's "Send again" would still cancel).
      const pictures = mine.pictures?.map((picture) => { const { thumb: _thumb, remove: _remove, retry: _retry, ...seen } = this.shotOf(picture, host, false); return seen; });
      const sig = `${mine.state}/${mine.busy}/${host.state === "live"}/${host.features}/${host.longSend}/${JSON.stringify(pictures ?? null)}/${mine.text}`;
      nodes.push(kept(`\u0000out/${mine.key}`, sig, sig, () => this.outgoingView(mine, host)));
    }
    const foot = end === all.length ? this.chatFoot(chat, bot, host) : null;
    if (foot) {
      const el = kept("\u0000foot", foot.sig, foot.sig, () => h("div", { class: "chat-foot" }, ...foot.nodes()));
      for (const bar of el.querySelectorAll<HTMLElement>("[data-progress]")) {
        const at = chat?.progress?.find((item) => item.id === bar.dataset.progress);
        if (at) fillProgress(bar, at);
      }
      nodes.push(el);
    }
    for (const id of [...this.drawn.keys()]) if (!used.has(id)) this.drawn.delete(id);
    // Only what changed is moved: a line left in place keeps its chart frames loaded (a frame moved loads again).
    const list = this.el.lines;
    const keep = new Set<Node>(nodes);
    for (const child of [...list.children]) if (!keep.has(child)) child.remove();
    let at = list.firstElementChild;
    for (const node of nodes) {
      if (at === node) at = node.nextElementSibling;
      else list.insertBefore(node, at);
    }
    this.actionRow(all);
    // A card kept in place follows the chat's pins and the connection.
    this.chatCards.update();
    // A field kept in place shows the words held for it (a pick empties them), except while composing.
    for (const input of this.composingAnswer ? [] : list.querySelectorAll<HTMLInputElement>("input.other-input")) {
      const value = this.ownWords.get(input.getAttribute("data-key")!)?.[Number(input.getAttribute("data-question"))] ?? "";
      if (input.value !== value) input.value = value;
    }
  }

  /**
   * The tapped message's buttons, put on its element and taken off it: the line is not drawn again for them (its charts
   * would load again, its height jump and its sideways scroll be lost).
   */
  private actionRow(all: RemoteLine[]): void {
    for (const el of this.el.lines.querySelectorAll<HTMLElement>("[data-line]")) {
      const line = el.dataset.line === this.acted ? all.find((item) => item.id === this.acted) : undefined;
      const row = el.querySelector(":scope > .line-actions");
      if (!line || (line.role !== "bot" && line.role !== "user") || !line.text) row?.remove();
      else if (!row) el.append(h("div", { class: "line-actions" }, actionButton("copy", COPY), line.role === "bot" ? actionButton("quote", QUOTE) : null));
    }
  }

  /**
   * A line read further back still says it waits, and the host no longer has it waiting. An open approval comes with
   * every read; the waiting list names no sub bot's question.
   */
  private over(line: RemoteLine, host: HostState, bot: RemoteBot | undefined): boolean {
    if (line.elsewhere !== true || !host.loaded || host.stored || host.cut || this.kept() || this.chat?.lines.some((item) => item.id === line.id)) return false;
    if (line.approval || line.approvalCut) return true;
    return !!(line.choices || line.questions) && !!bot && !bot.parent && !host.waiting.some((item) => item.botId === bot.id && item.messageId === line.id);
  }

  /** A tap of this device's on a line of the open chat whose answer is not known. */
  private unanswered(host: HostState, messageId: string): boolean {
    return this.deps.store.unconfirmed().some((item) => item.hostId === host.pairing.hostId && item.botId === this.botId && item.messageId === messageId);
  }

  /**
   * The chat's lines. A waiting question of it that is further back than the newest read (asked long ago) can still be
   * answered here: on its line where the older lines read hold it, else as a line of its own before them.
   */
  private chatLines(chat: RemoteChat, host: HostState): RemoteLine[] {
    const past = this.past?.key === `${host.pairing.hostId}/${chat.botId}` ? this.past : null;
    const lines = past ? past.all(chat) : chat.lines;
    if (host.stored || this.kept()) return lines;
    const newest = new Set(chat.lines.map((line) => line.id));
    const beyond = new Map(host.waiting.filter((item) => item.botId === chat.botId && item.answerable && item.messageId !== null && (item.choices || item.questions)
      && !newest.has(item.messageId)).map((item) => [item.messageId!, item]));
    const asked = (item: RemoteWaiting) => ({ ...(item.choices ? { choices: item.choices, chosen: null } : {}), ...(item.questions ? { questions: item.questions, picked: null } : {}), answerable: true });
    const placed = lines.map((line): RemoteLine => {
      const item = beyond.get(line.id);
      if (!item) return line;
      beyond.delete(line.id);
      const { elsewhere: _readOnly, ...rest } = line;
      return { ...rest, ...asked(item) };
    });
    return [...[...beyond.values()].map((item): RemoteLine => ({ id: item.messageId!, role: "bot", text: item.question ?? item.text, time: item.at ?? "", state: "done", cut: false, ...asked(item) })), ...placed];
  }

  /**
   * Under a chat's lines: what stopped the bot, what waits for the computer (tool approvals, questions not answerable
   * here), and its workers at work. Null: none of it.
   */
  private chatFoot(chat: RemoteChat | null, bot: RemoteBot | undefined, host: HostState): { sig: string; nodes: () => Node[] } | null {
    const said = new Set((chat?.lines ?? []).filter((line) => line.elsewhere).map((line) => line.id));
    const away = host.waiting.filter((item) => item.botId === this.botId && !(item.answerable && item.messageId !== null) && !(item.messageId !== null && said.has(item.messageId)));
    // Those whose cards are in the chat are not said again below it.
    const earlier = this.earlierLines(host);
    const carded = (chat?.lines ?? []).filter((line) => ((line.approval && line.answerable) || line.approvalCut) && !earlier.has(line.id)).length;
    const approvals = Math.max(0, (bot?.approvals ?? 0) - carded);
    const problem = bot?.problem ?? null;
    const crew = host.work === true && bot ? this.crewOf(host, bot) : [];
    if (!away.length && !approvals && !problem && !crew.length) return null;
    const note = (words: Child[]) => h("div", { class: "problem" }, svg(ICON.lock, T.onComputer), h("span", {}, ...words));
    return {
      sig: JSON.stringify([away.map((item) => item.question ?? item.text), approvals, problem, crew.map((worker) => {
        // Which bars there are, not their numbers: those are written into the drawn ones (`fillProgress`).
        const at = chat?.progress?.find((item) => item.id === worker.id);
        return [worker.id, worker.status, worker.title, worker.endedAt, worker.held, at ? [at.label !== undefined] : null];
      })]),
      nodes: () => [
        ...(problem ? [note([problem])] : []),
        ...(approvals ? [note([`${approvals} ${T.approvals}`])] : []),
        ...away.map((item) => note([h("span", { class: "waiting-text" }, ...inline(plain(item.question ?? item.text), false)), h("span", { class: "waiting-where" }, T.onComputer)])),
        ...(bot && crew.length ? this.crewFold(host, bot, crew, chat?.progress) : []),
      ],
    };
  }

  /** This chat's messages not among its lines yet, oldest first. */
  private outgoing(hostId: string, botId: string, chat: RemoteChat | null): Outgoing[] {
    const items = this.deps.store.unconfirmed().filter((item) => item.hostId === hostId && item.botId === botId && item.op === "chat.send");
    const all: Outgoing[] = [
      ...this.echoes.filter((echo) => echo.hostId === hostId && echo.botId === botId).map((echo) => ({ key: echo.key, text: echo.text, pictures: echo.pictures, state: echo.state, busy: false, echo })),
      ...items.map((item) => ({
        key: item.key, text: item.text, pictures: item.pictures, item, busy: this.inFlight.has(item.key),
        state: item.queued ? "queued" as const : item.unknown ? "unknown" as const : this.inFlight.has(item.key) ? "sending" as const : "unconfirmed" as const,
      })),
    ];
    // A line that came in since a message was written, with its words, is that message: one line each, and it stays that
    // one's (a long line shows only its start, which a later message may begin with too).
    return all.filter((mine) => {
      const before = this.before.get(mine.key);
      // A message with pictures is told by their names (made on this device, so no older line has them).
      const stem = mine.pictures?.[0] ? stemOf(mine.pictures[0].name) : null;
      if ((!before && !stem) || mine.state === "failed" || mine.state === "queued") return true;
      const line = chat?.lines.find((item) => item.role === "user" && (this.claims.get(item.id) ?? mine.key) === mine.key
        && (stem ? item.attachments?.some((attachment) => stemOf(attachment.name) === stem) : says(item, mine.text) && !before!.has(item.id)));
      if (line) this.claims.set(line.id, mine.key);
      return !line;
    });
  }

  private outgoingView(mine: Outgoing, host: HostState): HTMLElement {
    const open = mine.state === "queued" || mine.state === "sending";
    const stuck = open && mine.pictures?.some((picture) => this.pictures.state(picture.id).error);
    const unsupported = open && mine.pictures && host.state === "live" && host.features < FEATURE_PICTURES;
    const sizes = mine.pictures?.map((picture) => ({ size: this.pictures.get(picture.id)?.size ?? 0, got: this.pictures.state(picture.id).received }));
    const total = sizes?.reduce((sum, item) => sum + item.size, 0) ?? 0;
    const uploading = mine.state === "queued" && host.state === "live" && total > 0 && mine.pictures!.some((picture) => !this.pictures.state(picture.id).done)
      ? T.uploading(Math.floor(sizes!.reduce((sum, item) => sum + item.got, 0) / total * 20) * 5) : null;
    const noEngine = mine.state === "queued" && !!mine.item?.to && host.state === "live" && !host.conn.answerWith;
    const tooLong = mine.state === "queued" && host.state === "live" && this.overLimit(host, mine.text) !== "";
    const held = noEngine ? T.noEngineChoice : tooLong ? PASTE_WORDS.longHeld(SHORT_SEND_CHARS) : stuck ? T.pictureFailed : unsupported ? T.noPictures : uploading;
    const words = held ?? { queued: T.queued, sending: T.sendingNote, sent: T.sendingNote, unconfirmed: T.unconfirmed, unknown: T.unknownReceipt, failed: `${T.failed}: ${mine.echo?.error ?? ""}` }[mine.state];
    const button = (label: string, icon: string, run: () => void, off = false) =>
      h("button", { class: "out-btn", title: label, "aria-label": label, disabled: off, onclick: run }, svg(icon, label));
    const item = mine.item;
    const live = host.state === "live";
    const actions: Child[] = [];
    if (stuck) actions.push(button(T.retryPicture, ICON.again, () => this.pictures.retry(mine.pictures!.map((picture) => picture.id))));
    if (mine.state === "queued") actions.push(button(T.cancel, ICON.cross, () => { void this.cancel(item!); }));
    if (mine.state === "failed") {
      actions.push(button(T.retry, ICON.again, () => this.retryFailed(mine.echo!)),
        button(T.dismiss, ICON.cross, () => { this.echoes = this.echoes.filter((echo) => echo !== mine.echo); this.render(); }));
    }
    if (mine.state === "unconfirmed") actions.push(button(T.check, ICON.again, () => { this.wake(host.pairing.hostId); }, !live));
    if (mine.state === "unknown") {
      actions.push(button(T.resendSame, ICON.again, () => { void this.resendSame(host, item!); }, !live || mine.busy),
        button(T.forget, ICON.cross, () => { void this.forget(item!); }, mine.busy));
    }
    const quiet = mine.state === "queued" || mine.state === "sending" || mine.state === "sent";
    const sent = splitPasted(mine.text);
    return h("div", { class: `line role-user ${mine.state === "sent" ? "sent-line" : "pending"} ${mine.state}`, "data-out": mine.key },
      h("div", { class: "bubble" },
        mine.pictures ? shots(mine.pictures.map((picture) => mine.state === "sent"
          ? { key: picture.id, name: picture.name, thumb: this.pictures.thumbOf(picture.name) }
          : this.shotOf(picture, host, false))) : null,
        sent.text ? h("div", { class: "text" }, ...typed(sent.text)) : null,
        sent.pasted !== null ? pasteChip(sent.pasted) : null),
      h("div", { class: "out-state", title: words }, svg(noEngine || tooLong || stuck || unsupported || mine.state === "failed" || mine.state === "unknown" ? ICON.alert : mine.state === "sent" ? ICON.check : ICON.clock, words),
        held ? h("span", {}, held) : mine.state === "queued" ? h("span", {}, T.sendWhenLive) : quiet ? null : h("span", {}, words), ...actions));
  }

  private dot(state: ConnState): HTMLElement { return h("span", { class: `dot ${state}`, title: T[state], "aria-label": T[state] }); }

  /**
   * The open chat's lines whose questions are earlier ones. The host lists only a bot's latest question, so for a line
   * it does not list, the same rule is read off the chat: a user line after it, or older than 7 days.
   */
  private earlierLines(host: HostState): Set<string> {
    const now = this.now();
    const listed = new Map(host.waiting.filter((item) => item.botId === this.botId).map((item) => [item.messageId, item]));
    const lines = this.chat?.botId === this.botId ? this.chatLines(this.chat, host) : [];
    const lastUser = lines.map((line) => line.role).lastIndexOf("user");
    return new Set(lines.filter((line, at) => {
      const item = listed.get(line.id);
      // An approval that expires is waited on until it does; only one that never does grows old.
      if ((line.approval || line.approvalCut) && !line.lasts) return false;
      return item ? isEarlier(item, now) : at < lastUser || now - Date.parse(line.time) > EARLIER_MS;
    }).map((line) => line.id));
  }

  /** A host's questions that are not earlier ones. */
  private fresh(host: HostState): RemoteWaiting[] {
    const now = this.now();
    return host.waiting.filter((item) => !isEarlier(item, now));
  }

  /** The current questions answerable here: what a host's badge counts. */
  private counted(host: HostState): RemoteWaiting[] {
    return this.fresh(host).filter((item) => item.answerable && item.messageId !== null);
  }

  /** An option: its number, label and detail, the recommended tag; picked (blue), the others faded once sent. */
  private choiceButton(choice: RemoteChoice, index: number, picked: boolean, settled: boolean, disabled: boolean, onPick: () => void): HTMLButtonElement {
    return h("button", { class: `choice${choice.recommended ? " recommended" : ""}${picked ? " picked" : ""}${settled && !picked ? " faded" : ""}`, disabled, "aria-pressed": String(picked), onclick: onPick },
      h("span", { class: "num" }, String(index + 1)),
      h("span", { class: "choice-text" }, h("span", { class: "label" }, choice.label), choice.detail ? h("span", { class: "detail" }, choice.detail) : null),
      choice.recommended ? h("span", { class: "tag" }, T.recommended) : null,
      picked ? svg(ICON.check, T.yourPick) : null);
  }

  private lineView(line: RemoteLine, bot: RemoteBot | undefined, shown: ReadonlySet<string>, away = false, over = false): HTMLElement {
    const streaming = line.state === "streaming" ? " streaming" : "";
    // A relay line (a worker's note, work handed over) is a faint frame, as on the desktop; a long worker note folds.
    const folded = line.role === "relay" ? this.foldedNote(line) : null;
    if (folded) return h("div", { class: `line role-relay folded${streaming}`, "data-line": line.id }, h("div", { class: "bubble" }, folded, line.cut ? h("div", { class: "cut" }, T.cut) : null));
    const hostId = this.hostId ?? "", botId = this.botId ?? "";
    const before = lastBefore(() => this.beforeOf(hostId, botId, line.id));
    if (line.renders?.length || line.cards?.length) before();
    const cardOf = (ref: RemoteCardRef) => this.chatCards.el({ hostId, botId, messageId: line.id, before }, ref, shown);
    const read = (id: string) => this.hosts.get(hostId)?.conn.call<RenderDoc>("render.get", { botId, id, ...before() }) ?? Promise.resolve({ ok: false as const, error: { code: "offline", message: "" } });
    const attached = line.attachments?.length
      ? shots(line.attachments.map((attachment, index) => ({ key: `${line.id}/${index}`, name: attachment.name.replace(/^\d{8}-\d{6}-/, ""), thumb: this.pictures.thumbOf(attachment.name) }))) : null;
    // A tool approval shown whole is its card alone (the line's text is what the card shows).
    const card = line.approval;
    // A message of the user's with a long paste: the words, and the chip in place of the tag.
    const sent = line.role === "user" ? sentPaste(line) : null;
    const pasted = sent?.pasted ?? null;
    const words = card ? [] : this.cards.lineBody(pasted === null ? line : { ...line, text: sent!.text }, `${hostId}/${botId}`, read, shown, away, cardOf);
    if (line.role === "bot") { this.files.decorate(words, hostId, botId, line.id); decorateCode(words); }
    const body: Child[] = card ? [attached] : [attached, ...words, pasted === null ? null : pasteChip(pasted), line.cut ? h("div", { class: "cut" }, T.cut) : null];
    const host = this.current;
    if (card && host) {
      body.push(approvalView(card, {
        zh, bot: bot?.name ?? "", open: line.answerable === true, live: host.state === "live" && !this.kept(),
        ...(line.elsewhere ? { elsewhere: T.answerElsewhere } : {}), over,
        busy: this.deciding.has(this.lineKey(line.id)), unconfirmed: this.unanswered(host, line.id),
        sent: this.sent.get(this.lineKey(line.id))?.[0] ?? null, chosen: line.chosen ?? null, closed: line.closed ?? null,
        pick: (index) => { void this.approve(botId, line, index); },
      }));
    } else if (line.approvalCut) body.push(h("div", { class: "elsewhere" }, over ? T.over : approvalNotShown(zh)));
    // A question the list no longer names may only be covered by a newer one, so it is not said to be over. One answered
    // from here shows that alone.
    else if (line.elsewhere && !this.sent.has(this.lineKey(line.id))) body.push(h("div", { class: "elsewhere" }, over ? T.earlierAnswer : T.answerElsewhere));
    if (line.choices || line.questions) body.push(this.choiceCard(line, bot, over));
    // The role is a `role-` class: a bare `bot` or `notice` is another part's class (the bot list row, the page notice).
    const cls = `line role-${line.role}${card ? " has-approval" : ""}${streaming}${line.renders?.length || line.cards?.length ? " has-renders" : ""}`;
    return h("div", { class: cls, "data-line": line.id }, host ? this.replyLog(host, botId, line) : null, h("div", { class: "bubble" }, ...body));
  }

  /**
   * A long worker note folded as the desktop folds it (Web/src/messages.ts workerReportPreview): its title, its first line
   * (at most 160 characters), and the whole note behind a toggle kept across redraws. Null: shown whole (short, a
   * question, or not a worker note).
   */
  private foldedNote(line: RemoteLine): HTMLElement | null {
    const header = /^(Note from worker "[^\n]*?"): /.exec(line.text);
    if (!header) return null;
    const words = line.text.slice(header[0].length).trim();
    const rows = words.split(/\r?\n/);
    if (words.length <= 240 && rows.length <= 3) return null;
    const preview = Array.from(rows[0]!).slice(0, 160).join("").trimEnd();
    const key = `note/${this.lineKey(line.id)}`;
    const full = h("div", { class: "relay-full" }, line.text);
    const label = h("span", {});
    const toggle = h("button", { class: "relay-toggle", onclick: () => { this.folds.set(key, !this.folds.get(key)); show(); } }, label, svg(ICON.down, T.showFull));
    const show = () => {
      const open = this.folds.get(key) === true;
      full.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      toggle.classList.toggle("open", open);
      label.textContent = open ? T.hideFull : T.showFull;
    };
    show();
    return h("div", { class: "relay-note" }, h("div", { class: "relay-title" }, header[1]!),
      h("div", { class: "relay-preview" }, preview + (preview.length < words.length ? "…" : "")), toggle, full);
  }

  /** A chat line's options (or question group), as the desktop's choice card: a tap picks, Send sends. */
  private choiceCard(line: RemoteLine, bot: RemoteBot | undefined, over = false): HTMLElement {
    const lineKey = this.lineKey(line.id);
    const busy = this.deciding.has(lineKey);
    const sent = this.sent.get(lineKey) ?? null;
    const open = line.answerable === true && sent === null;
    const answerable = open && !this.kept();
    const picks = sent ?? this.picks.get(lineKey) ?? [];
    const locked = !answerable || busy;
    const on = (qi: number, oi: number) => open || sent ? picks[qi] === oi : line.choices ? line.chosen === oi : line.picked?.[qi] === oi;
    const count = line.choices ? 1 : line.questions?.length ?? 0;
    // The user's own words, the last row under each question's options, where the host takes words.
    const takesWords = open && (this.current?.features ?? 0) >= 2;
    const held = (qi: number) => this.ownWords.get(lineKey)?.[qi] ?? "";
    const field = (qi: number): HTMLElement | null => {
      if (!takesWords) return null;
      const input = h("input", { class: "other-input", type: "text", placeholder: T.other, "aria-label": T.other, maxlength: String(OTHER_CHARS), autocomplete: "off", enterkeyhint: "send",
        "data-key": lineKey, "data-question": String(qi), disabled: !answerable });
      input.value = held(qi);
      input.addEventListener("input", () => this.typedAnswer(lineKey, qi, count, input.value));
      input.addEventListener("compositionstart", () => { this.composingAnswer = true; });
      input.addEventListener("compositionend", () => { this.composingAnswer = false; this.typedAnswer(lineKey, qi, count, input.value); });
      input.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.isComposing && !this.composingAnswer) { event.preventDefault(); void this.answer(line); } });
      input.addEventListener("focus", () => this.revealField());
      return h("label", { class: "other-field" }, svg(ICON.edit, T.other), input);
    };
    const pick = (qi: number, oi: number) => {
      const words = this.ownWords.get(lineKey);
      if (words) words[qi] = "";
      this.pick(lineKey, qi, oi, count);
    };
    // A question read only here (further back) that nobody answered is not shown as answered.
    const unanswered = !open && !sent && line.elsewhere === true;
    const settled = !open && !unanswered;
    const body: Child[] = [];
    if (line.choices) {
      body.push(h("div", { class: "choices" }, ...line.choices.map((choice, index) =>
        this.choiceButton(choice, index, on(0, index), settled, locked, () => pick(0, index)))), field(0));
    } else if (line.questions) {
      body.push(...line.questions.map((question, qi) => h("div", { class: "question" }, h("div", { class: "q md" }, ...markdown(question.question)),
        h("div", { class: "choices" }, ...question.options.map((option, oi) =>
          this.choiceButton(option, oi, on(qi, oi), settled, locked, () => pick(qi, oi)))), field(qi))));
    }
    const complete = count > 0 && Array.from({ length: count }, (_, i) => (picks[i] ?? -1) >= 0 || (takesWords && held(i).trim() !== "")).every(Boolean);
    if (sent) body.push(h("div", { class: "sent" }, svg(ICON.check, T.answered), T.sent(bot?.name ?? "")));
    else if (answerable) {
      const send = h("button", { class: "answer", disabled: busy || !complete, onclick: () => { void this.answer(line); } }, busy ? T.sending : T.send);
      // The keyboard stays up for the tap.
      send.addEventListener("pointerdown", (event) => event.preventDefault());
      body.push(h("div", { class: "ask-foot" }, h("span", { class: "spacer" }), send));
    } else if (!open && !line.elsewhere) body.push(h("div", { class: "answered" }, T.answered));
    return h("div", { class: `ic${open ? " open" : ""}` },
      h("div", { class: "ic-head" }, h("span", { class: "ico" }, svg(ICON.choices, T.yourPick)), h("span", {}, over && !sent ? T.earlierAsk : settled ? T.answered : T.yourPick),
        h("span", { class: "spacer" }), h("span", { class: "state" }, line.questions ? String(line.questions.length) : T.single)),
      h("div", { class: "ic-body" }, ...body));
  }

  /** Time so far: "12m", "1h 2m". */
  private elapsed(ms: number): string {
    const minutes = Math.max(0, Math.floor(ms / 60_000));
    return minutes < 60 ? T.minutes(minutes) : T.hours(Math.floor(minutes / 60), minutes % 60);
  }

  private unconfirmedBar(host: HostState | null): HTMLElement | null {
    if (!host) return null;
    const open = this.botId;
    // A stop shows on the work pill.
    const items = this.deps.store.unconfirmed().filter((item) => item.hostId === host.pairing.hostId && item.op !== "turn.stop" && !(item.op === "chat.send" && item.botId === open));
    if (!items.length) return null;
    const live = host.state === "live";
    return h("div", { class: "unconfirmed" }, ...items.map((item) => {
      const busy = this.inFlight.has(item.key);
      const sent = splitPasted(item.text);
      return h("div", { class: `unconfirmed-item${item.unknown ? " unknown" : ""}`, "data-key": item.key },
        h("span", {}, `${item.unknown ? T.unknownReceipt : item.queued ? T.queued : T.unconfirmed}: ${sent.text.slice(0, 60)}`,
          sent.pasted !== null ? h("span", { class: "unconfirmed-pictures" }, svg(PASTE_ICON, PASTE_WORDS.title), PASTE_WORDS.lines(countLines(sent.pasted))) : null,
          item.pictures ? h("span", { class: "unconfirmed-pictures" }, svg("M4 5h16v14H4zM4 16l5-5 5 5 2-2 4 4M15 9h.01", T.addPicture), String(item.pictures.length)) : null),
        h("button", { class: "check", disabled: !live || busy || this.checking.has(host.pairing.hostId), onclick: () => { void this.checkReceipts(host); } }, T.check),
        item.unknown && item.op === "chat.send" ? h("button", { class: "check", disabled: !live || busy, onclick: () => { void this.resendSame(host, item); } }, T.resendSame) : null,
        item.unknown ? h("button", { class: "check", disabled: busy, onclick: () => { void this.forget(item); } }, T.forget) : null);
    }));
  }
}

/** A host's answer with what the page holds put back where only its hash came (null: one is not held: read again). */
function filled<T>(items: Array<T & Same>, held: ReadonlyMap<string, unknown>, into?: Map<string, unknown>): T[] | null {
  const out: T[] = [];
  for (const item of items) {
    const whole = item.same ? held.get(item.h) as T | undefined : item;
    if (!whole) return null;
    if (item.h) into?.set(item.h, whole);
    out.push(whole);
  }
  return out;
}

/** Whether a line is these words (a long one comes with its start alone). */
const says = (line: RemoteLine, text: string): boolean => line.cut ? text.startsWith(line.text) : line.text === text;

/** A line of the user's: its words, and its long paste (also of one the computer cut short). */
function sentPaste(line: RemoteLine): { text: string; pasted: string | null } { return line.cut ? splitCutPasted(line.text) : splitPasted(line.text); }

/** A search excerpt without the tags a paste travels in. */
const untagged = (excerpt: string): string => excerpt.replace(/<\/?pasted-text>/g, "");

/** Whether what goes now has in it, as whole lines, the words and the paste of a message that was refused. */
function holds(now: string, was: string): boolean {
  const next = splitPasted(now), old = splitPasted(was);
  // Its chip expanded into the box: the paste goes as words, wherever the caret put it.
  if (old.pasted !== null && next.text.includes(old.pasted.trim())) return next.text.includes(old.text);
  const has = (all: string, part: string) => `\n${all}\n`.includes(`\n${part}\n`);
  return (old.text === "" || has(next.text, old.text)) && (old.pasted === null || (next.pasted !== null && has(next.pasted, old.pasted)));
}

/** A draft without these words, where they stand as whole lines (unchanged when they do not). */
function without(draft: string, words: string): string {
  const framed = `\n${draft}\n`;
  const at = framed.indexOf(`\n${words}\n`);
  return at < 0 ? draft : (framed.slice(0, at + 1) + framed.slice(at + words.length + 2)).slice(1, -1);
}

/** The host says the desktop's Idle group (a newer agent): the list follows the left column. */
function grouped(host: { bots: RemoteBot[] }): boolean { return host.bots.some((bot) => bot.idle !== undefined); }

/** A bot's running workers. */
/** Whether the chat shows the reply `replyId` finished. */
function replied(chat: RemoteChat, replyId: string): boolean {
  return chat.lines.some((line) => line.id === replyId && line.state !== "streaming");
}

function runningOf(bot: RemoteBot): RemoteWorker[] { return bot.workers.filter((worker) => worker.status === "running"); }

/** Puts these nodes in `parent` only when they are not already its children, in order (a field moved keeps nothing; one left keeps its focus). */
function setChildren(parent: Element, nodes: Node[]): void {
  const now = parent.childNodes;
  if (now.length === nodes.length && nodes.every((node, index) => now[index] === node)) return;
  parent.replaceChildren(...nodes);
}

const NS = "http://www.w3.org/2000/svg";

function svgNode(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS(NS, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  return el;
}

/** The desktop's running ring (a blue arc on a dim circle), turning. */
function spinner(): SVGSVGElement {
  const el = svgNode("svg", { viewBox: "0 0 16 16", class: "spin", "aria-hidden": "true" }) as SVGSVGElement;
  el.append(svgNode("circle", { class: "spin-track", cx: "8", cy: "8", r: "6", fill: "none", "stroke-width": "2" }),
    svgNode("path", { class: "spin-arc", d: "M8 2a6 6 0 0 1 6 6", fill: "none", "stroke-width": "2", "stroke-linecap": "round" }));
  return el;
}

/** A worker's engine mark in its colour, named in its tooltip; none for an engine the page does not know (or an older host). */
function engineIcon(engine: string | null | undefined): SVGSVGElement | null {
  const look = engine && Object.hasOwn(ENGINES, engine) ? ENGINES[engine]! : null;
  if (!engine || !look) return null;
  const el = svgNode("svg", { viewBox: "0 0 16 16", class: "eng", role: "img", "aria-label": look.name }) as SVGSVGElement;
  el.dataset.engine = engine;
  const title = svgNode("title", {});
  title.textContent = look.name;
  const line = { fill: "none", stroke: look.color, "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round" };
  el.append(title);
  if (look.circle) el.append(svgNode("circle", { cx: "8", cy: "8", r: "6.2", ...line }));
  el.append(svgNode("path", { d: look.d, ...line }));
  return el;
}
