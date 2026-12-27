import type { HtmlSplit } from "../../contract/html-render";
import type { SwitchTrace } from "../../../../Web/src/switch-perf";
import type { ChatDiagram } from "../../contract/chat-diagram";
// What the app page (the React shell) and its chat frame (the reused Web/src chat page) say to
// each other with postMessage. Both are the app's own code on distinct origins; each side still
// checks who sent a message (`event.source`) and its origin, so a card frame inside the chat frame
// cannot pass for either.
import type { ChatState, StatePatch } from "../../../../Web/src/types";
import type { Command } from "../../contract";
import type { WebPluginSpecView } from "../../contract";
import type { FrameExtras } from "../payload";

/** Botling Web (desktop/mobile/build.mjs defines it): the same shell and chat page, served by the
 * mobile bridge. The chat page then runs in a sandboxed frame without allow-same-origin, so it has an
 * opaque origin ("null"), no cookies and no storage: like the desktop's own origin, it shares nothing
 * with the shell but postMessage, and every receiver still checks `event.source`. */
declare const __BOTLING_WEB__: boolean | undefined;
export const WEB = typeof __BOTLING_WEB__ !== "undefined" && __BOTLING_WEB__ === true;
const served = WEB ? new URL(location.href).origin : "";
/** The app page's origin (the React shell, which has the bridge). */
export const APP_ORIGIN = WEB ? served : "app://botling";
/** The chat page's own origin (Phase 4a): it shares nothing with the app page but postMessage. */
export const CHAT_ORIGIN = WEB ? "null" : "botling-chat://chat";
/** The target origin the shell posts to the chat page with (an opaque origin can only be named "*"). */
export const CHAT_TARGET = WEB ? "*" : CHAT_ORIGIN;
/** The web page's base path (desktop/mobile/build.mjs: "/mobile/"; Botling 3's web-v3/build.mjs: "/v3/"). */
declare const __BOTLING_WEB_BASE__: string | undefined;
const WEB_BASE = typeof __BOTLING_WEB_BASE__ === "string" ? __BOTLING_WEB_BASE__ : "/mobile/";
export const CHAT_PAGE = WEB ? `${served}${WEB_BASE}chat.html` : `${CHAT_ORIGIN}/chat.html`;
/** The chat frame's sandbox on the web (none on the desktop, whose scheme already isolates it). */
export const CHAT_SANDBOX: string | undefined = WEB ? "allow-scripts" : undefined;
/** The chat frame's permissions policy (`allow`): fullscreen lets a video in a message use its fullscreen button. */
export const CHAT_FRAME_ALLOW = WEB ? "clipboard-write; fullscreen" : "fullscreen";

/** Frame → shell. */
export type FrameMessage =
  /** Something the chat page posted for "the app" (`Action` in Web/src/types.ts). */
  | { botling: "action"; reportPreview?: boolean; linkSource?: "user" | "component"; linkExternal?: boolean; linkMessageId?:string; linkPinId?:string; action: { type: string; [key: string]: unknown } }
  /** The Stop button the desktop adds to the input box. */
  | { botling: "stop" }
  /** Launch focus recovery belongs only to the composer until the user chooses another control. */
  | { botling: "composerIntent"; value: boolean; recoveryUntil: number; startedAt: number; traceId?: string }
  /** The native editor has applied state without replacing its EditorView. */
  | { botling: "hostObservation"; chatId: string | null; intentEpoch: number; revision: number }
  /** A component frame's page, to be served from botling-card://page/ (component-frames.ts). */
  | { botling: "page"; id: number; html: string }
  /** The page is up: what the row above the input box shows again (composer-bar.ts). */
  | { botling: "composerBarAsk" }
  /** What a `composerBar` view's frame posted (its window and opaque origin checked here); the shell answers it as a plugin frame's. */
  | { botling: "composerBarFrame"; frame: ComposerBarFrame; data: unknown }
  /** The floating chat's header (float-chrome.ts): a button pressed, or Esc folding it to the strip. */
  | { botling: "floatAct"; act: FloatAct }
  /** The header (move) or the corner grip (resize) dragged: how far from where the drag started, in this page's px. */
  | { botling: "floatDrag"; kind: "move" | "resize"; phase: "start" | "move" | "end"; dx: number; dy: number };

/** collapse: back to the strip; dock: beside the page; float: out of the dock again; reset: the default corner. */
export type FloatAct = "collapse" | "dock" | "float" | "reset";
/** The floating chat's header as the chat page draws it (null: not floating nor docked, no header). */
export interface FloatChromeSpec { name: string; status: string; tone: "idle" | "working" | "waiting"; face: string | null; docked: boolean }

/** The `composerBar` view's two frames: the one-line one in the row, and the card a click opens above it. */
export type ComposerBarFrame = "compact" | "expanded";
/** A `composerBar` view for the chat on screen: its pages (botling-card://page/…, made by the shell) and its width (px). */
export interface ComposerBarSpec { plugin: string; view: string; title: string; width: number; compact: string; expanded: string }

/** Shell → frame. */
export type ShellMessage =
  | { botling: "htmlRender"; id: string; html: string | null; split?: HtmlSplit }
  | { botling: "chatDiagram"; id: string; value: ChatDiagram | null }
  /** The `composerBar` view at the right end of the row above the input box (null: none). */
  | { botling: "composerBar"; bar: ComposerBarSpec | null }
  /** The floating chat's header and corner grip (float-chrome.ts; null: none). */
  | { botling: "floatChrome"; chrome: FloatChromeSpec | null }
  /** A reply or push for one of its frames, passed on to that frame as it is. */
  | { botling: "composerBarReply"; frame: ComposerBarFrame; data: unknown }
  | { botling: "composerModelsResult"; requestID: number; value?: unknown; error?: string }
  | { botling: "projectFilesResult"; requestID: number; value?: unknown; error?: string }
  /** `uncertain`: no answer came and the chat could not tell (the phone): shown as unconfirmed, never as not sent. */
  | { botling: "composerResult"; requestID: string; ok: boolean; error?: string; uncertain?: boolean }
  | { botling: "taskOutput"; botID: string; messageID: string; taskID: string; text: string; failed?: true }
  /**
   * The keys the chat page relays to the shell (Settings > Shortcuts): app shortcuts' (id to binding) and plugin
   * commands' in effect (command to binding).
   */
  | { botling: "shortcuts"; bindings: Record<string, string>; commands?: Record<string, string> }
  /** Run a plugin command a web part registered in the page (a key or menu in the app page asked for it). */
  | { botling: "runCommand"; id: string }
  | { botling: "state"; avatarSources?: string[]; state: ChatState; revision?: number; extras: FrameExtras; traceId?: string; switchTrace?: SwitchTrace }
  /** Sequenced delta against the last full snapshot or delta in this page. */
  | { botling: "stateDelta"; avatarSources?: string[]; botID: string; baseRevision: number; revision: number; patch: StatePatch; extras: FrameExtras; traceId?: string; switchTrace?: SwitchTrace }
  /** The composer's Both/Claude/Codex pick was saved (`ccb.answerWithSaved`). */
  | { botling: "answerWithSaved"; botID: string; requestID: number; chosen: string }
  /** A pick or typed answer on this card did not land: the page opens it again and gives the typed words back. */
  | { botling: "answerFailed"; botID: string; messageID: string; words: string[] }
  /** Where a component frame's page is served (null: refused). */
  | { botling: "page"; id: number; url: string | null }
  /** The component tokens plugins set (`contributes.componentTokens`), the whole set: every component frame takes them, live (Web/src/component-tokens.ts). */
  | { botling: "componentTokens"; tokens: Record<string, string> }
  /** Plugins' web parts to run in the page (`ccb.setPlugins`), the built-in ones (ccb-latex) among them. */
  | { botling: "plugins"; specs: WebPluginSpecView[] }
  /** A web part's `ccb.host.call` was answered (`ccb.hostReply`). */
  | { botling: "hostReply"; callID: number; ok: boolean; value: unknown }
  /** How a built-in plugin's `ccb.page.requestApproval` ended: the user pressed Allow (true), or not (`ccb.approvalReply`). */
  | { botling: "previewReply"; request: string }
  | { botling: "approvalReply"; requestId: number; allowed: boolean }
  /** What a plugin's program part pushed (`ui.emit`) to the right panel's page opened for it (`ccb.on`). */
  | { botling: "pluginEvent"; plugin: string; name: string; data: unknown }
  /** A component's `ccb.runDetail` answer (`ccb.detailReply`). */
  | { botling: "detailReply"; requestID: number; ok: boolean; value: string }
  /** The answer to the ticket pane's watch: the cards pinned now (`ccb.ticketCards`). */
  | { botling: "ticketCards"; botID: string; cards: import("../../contract/tickets").PaneCard[] }
  /** The answer to the right pane's rows (`ccb.waitRows`); null: they could not be read. */
  | { botling: "waitRows"; botID: string; rows: import("../../contract/waits").WaitRow[] | null }
  /** A press on the dimmed app around the floating worker window, at a fraction of this page's width and height: the worker row there is pressed. */
  | { botling: "pressRow"; x: number; y: number }
  /** The cursor back in the input box (after the left column's search; `ccb.focus`). */
  | { botling: "focus" }
  /** Go to line `messageID` of chat `botID` once it shows (a plugin's botling.openChat(botId, messageId)). */
  | { botling: "jumpTo"; botID: string; messageID: string }
  /** The floating report's "bring into chat" (TicketReport.tsx). */
  | { botling: "ticketAsk"; botID: string; ticket: string; words: string }
  /** A plugin frame's quote for chat `botID`'s input box (`ccb.quote`); answered with action `composerQuoteResult`. */
  | { botling: "composerQuote"; requestID: number; botID: string; text: string; focus: boolean }
  /** Ask the frame to recover only its own still-intended, recently lost composer. */
  | { botling: "recoverFocus"; traceId?: string }
