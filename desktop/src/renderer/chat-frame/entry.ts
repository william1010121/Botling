import { switchPerf } from "../../../../Web/src/switch-perf";
import { setMermaidRenderer } from "../../../../Web/src/markdown-cards";
import { drawDiagram, setDiagramRenderer } from "../../../../Web/src/report-block";
import { plotImage } from "../../../../Web/src/plotly-chart";
import { renderMermaidFlowchart } from "./mermaid-flowchart";
import { installHtmlRenderTransport } from "./html-render-transport";
import { createChatDiagramTransport } from "./diagram-transport";
// The chat frame (app://botling/chat.html): the Swift app's chat page from Web/src, unchanged,
// fed with state by the app page. On top of it the desktop adds what the page does not have yet:
// a Stop button in the input box. The core supplies the enabled plugins' web parts.
import "../theme";
import { unpackChatAvatars } from "../chat-avatar-wire";
import { observeTraceEditor } from "./input-trace-chat";
import { inputTrace } from "../input-trace";
import "./shim";
import "./component-frames";
import "./composer-bar";
import { installInputRecovery } from "./input-focus";
import "../../../../Web/src/main";
import { installEscapeStop } from "./escape-stop";
import { mountFloatChrome } from "./float-chrome";
import { t } from "../../../../Web/src/i18n";
import { EditorView } from "@codemirror/view";
import type { FrameExtras } from "../payload";
import { WEB } from "./protocol";
import { PASSIVE_CHAT_QUERY } from "../../editor-host-wire";
import { toShell, fromShell, onTransportDisconnect, nativeChat, installNativeShellCommands, setShortcutBindings } from "./transport";
import { setMediaSource } from "../../../../Web/src/markdown";
import { goneProbeURL, localMediaSource } from "../../contract/attachment-url";
import { installDeletedMedia, setGoneProbe } from "../../../../Web/src/media-gone";
import { applyPatch } from "../../../../Web/src/patch";
import { setComponentTokens } from "../../../../Web/src/component-tokens";
import type { ChatState } from "../../../../Web/src/types";
import { keepDraft, keptDrafts, keptDraftStore } from "./draft-keep";
import board from "../../../builtin-plugins/botling.board/package.json";

declare const __BOARD_SOURCE__: string;

if (!WEB) {
  setDiagramRenderer(createChatDiagramTransport(toShell, fromShell, onTransportDisconnect));
  setMermaidRenderer(async (source, preview) => {
    const diagram = await drawDiagram(source);
    if (diagram) {
      try {
        const image = plotImage(diagram.svg, diagram.ariaLabel);
        await image.decode();
        preview.append(image);
        return;
      } catch { /* The offline renderer can still draw the saved fence. */ }
    }
    await renderMermaidFlowchart(source, preview);
  });
}

installHtmlRenderTransport();
observeTraceEditor();
// Local media comes from the currently shown chat's authenticated origin.
let shownChat: string | undefined;
setMediaSource((url, line) => localMediaSource(shownChat, url, line));
// A local picture that fails to load asks the same origin whether its file was deleted (media-gone.ts).
setGoneProbe(goneProbeURL);
installDeletedMedia(document);
installNativeShellCommands((id) => window.ccb?.runLocalCommand?.(id) ?? false);
// Reload Chat Page or a restart: the drafts the page kept come back (the chat itself comes back from the core
// through the shell's next state). The one being typed is kept as the old document goes away, so the
// composer's half-second save delay cannot lose the last words.
if (nativeChat) {
  const store = keptDraftStore();
  const kept = keptDrafts(store);
  if (Object.keys(kept).length) window.ccb.setDrafts(kept);
  window.addEventListener("pagehide", () => {
    const chat = document.documentElement.dataset.chat, view = composerView();
    if (chat && view && !view.composing) keepDraft(store, chat, window.ccb.draftToKeep());
  });
}

let lastExtras: FrameExtras | null = null;
let decorateQueued = false;
/**
 * The page redraws rows by itself too (a plugin loading, the language changing): whenever its
 * list of rows changes, the states go back on.
 */
function watchRows() {
  const list = document.getElementById("messages");
  if (!list) return;
  new MutationObserver(() => {
    if (decorateQueued || !lastExtras) return;
    decorateQueued = true;
    queueMicrotask(() => { decorateQueued = false; if (lastExtras) decorate(lastExtras); });
  }).observe(list, { childList: true });
}
watchRows();

/** Puts each message's turn state on its row. */
function decorate(extras: FrameExtras) {
  lastExtras = extras;
  const list = document.getElementById("messages");
  if (!list) return;
  document.body.classList.toggle("botling-running", extras.running);
  for (const row of list.querySelectorAll<HTMLElement>(".row[data-id]")) {
    const state = extras.states[row.dataset.id!];
    if (state) row.dataset.state = state;
    else delete row.dataset.state;
  }
}

// ---------------------------------------------------------------------------------------------

onTransportDisconnect(() => window.ccb?.previewReply());
let stateRevision = 0;
let receivedRevision = 0;
let receivedState: ChatState | null = null;
let lastSwitch: string | undefined;
fromShell(message => {
  if (!message || typeof message !== "object") return;
  if (message.botling === "state" || message.botling === "stateDelta") {
    const unpacked = unpackChatAvatars(message);
    if (!unpacked) { toShell({ botling: "action", action: { type: "resync" } }); return; }
    const packet = unpacked;
    // Validate the base before touching the editor, local media source or card decorations.
    const state = packet.botling === "state" ? packet.state
      : receivedState?.botID === packet.botID && packet.baseRevision === receivedRevision
        ? applyPatch(receivedState, packet.patch) : null;
    if (!state) { toShell({ botling: "action", action: { type: "resync" } }); return; }
    receivedState = state;
    receivedRevision = packet.revision ?? 0;
    // Words typed before the first state (the first second after the window opens) would be replaced
    // by that chat's draft (empty) when the box switches to it: they are put back.
    inputTrace()?.mark("frame.state.receive", () => ({ traceId: packet.traceId, chat: state.botID,
      previousChat: document.documentElement.dataset.chat, ...inputTrace()!.snapshot() }));
    const early = !nativeChat && document.documentElement.dataset.chat === undefined ? typedSoFar() : null;
    inputTrace()?.mark("frame.early.snapshot", () => ({ early, ...inputTrace()!.snapshot() }));
    // The chat the page draws, before it draws it (its local pictures are asked for as this bot's).
    shownChat = state.botID;
    window.ccb.setState(state, packet.switchTrace);
    inputTrace()?.mark("frame.state.applied", () => inputTrace()!.snapshot());
    if (early) keepTyped(early);
    // Which chat the page shows (the input box keeps a draft per chat, so typing before the first
    // state would be replaced by that chat's draft); tests wait for it.
    document.documentElement.dataset.chat = state.botID;
    inputTrace()?.mark("frame.state.complete", () => inputTrace()!.snapshot());
    decorate(packet.extras);
    const trace = packet.switchTrace;
    if (trace) {
      lastSwitch = trace.id;
      requestAnimationFrame(() => {
        if (lastSwitch === trace.id && shownChat === state.botID) switchPerf("web.firstPaint", trace, state.botID);
      });
    }
    if (nativeChat) {
      // Initial focus is set in this root document before main reveals its native surface.
      if (stateRevision === 0) window.ccb.focus();
      toShell({ botling: "hostObservation", chatId: state.botID, intentEpoch: 0, revision: ++stateRevision });
    }
  } else if (message.botling === "shortcuts") {
    setShortcutBindings(message.bindings, message.commands);
  } else if (message.botling === "runCommand") {
    window.ccb.runCommand(message.id);
  } else if (message.botling === "answerWithSaved") {
    window.ccb.answerWithSaved({ botID: message.botID, requestID: message.requestID, chosen: message.chosen });
  } else if (message.botling === "answerFailed") {
    window.ccb.answerFailed({ botID: message.botID, messageID: message.messageID, words: message.words });
  } else if (message.botling === "componentTokens") {
    setComponentTokens(message.tokens);
  } else if (message.botling === "plugins") {
    void setPlugins(message.specs);
  } else if (message.botling === "pluginEvent") {
    window.ccb.pluginEvent(message.plugin, message.name, message.data);
  } else if (message.botling === "hostReply") {
    window.ccb.hostReply(message.callID, message.ok, message.value);
  } else if (message.botling === "previewReply") {
    window.ccb.previewReply(message.request);
  } else if (message.botling === "approvalReply") {
    window.ccb.approvalReply(message.requestId, message.allowed);
  } else if (message.botling === "recoverFocus") {
    inputTrace()?.mark("frame.recover.receive", () => ({ traceId: message.traceId, ...inputTrace()!.snapshot() }));
    takeFocusBack();
  } else if (message.botling === "focus") {
    window.ccb.focus();
  } else if (message.botling === "jumpTo") {
    window.ccb.jumpTo(message.botID, message.messageID);
  } else if (message.botling === "ticketAsk") {
    window.ccb.ticketAsk(message.botID, message.ticket, message.words);
  } else if (message.botling === "composerQuote") {
    // The Note's "ask about this block": after the chat's draft, the caret at the end (composer-quote.ts in the shell).
    let inserted = false;
    try { inserted = window.ccb.quote(message.botID, message.text, message.focus); } catch { /* answered as not inserted */ }
    toShell({ botling: "action", action: { type: "composerQuoteResult", requestID: message.requestID, inserted } });
  } else if (message.botling === "taskOutput") {
    if (document.documentElement.dataset.chat === message.botID) window.ccb.taskOutput(message.messageID, message.taskID, message.text, message.failed);
  } else if (message.botling === "ticketCards") {
    window.ccb.ticketCards(message.botID, message.cards);
  } else if (message.botling === "waitRows") {
    window.ccb.waitRows(message.botID, message.rows);
  } else if (message.botling === "pressRow") {
    const row = document.elementFromPoint(message.x, message.y)?.closest(".wait-ask") ? null
      : document.elementFromPoint(message.x, message.y)?.closest<HTMLElement>(".wait-row.opens");
    if (row) row.click();
    else toShell({ botling: "action", action: { type: "peekMissed" } });
  } else if (message.botling === "detailReply") {
    window.ccb.detailReply(message.requestID, message.ok, message.value);
  }
});

// ---------------------------------------------------------------------------------------------
// The input box before the first state (Web/src's Composer keeps drafts per chat only once it knows
// the chat; what was typed before is not anyone's draft yet).

function composerView(): EditorView | null {
  const dom = document.querySelector<HTMLElement>(".composer .cm-editor");
  return dom ? EditorView.findFromDOM(dom) : null;
}

function typedSoFar(): { text: string; cursor: number } | null {
  const view = composerView();
  const text = view?.state.doc.toString() ?? "";
  return view && text ? { text, cursor: view.state.selection.main.head } : null;
}

function keepTyped(early: { text: string; cursor: number }) {
  const view = composerView();
  inputTrace()?.mark("frame.keepTyped.before", () => ({ early, willRestore: !!view && view.state.doc.toString() === "", ...inputTrace()!.snapshot() }));
  if (!view || view.state.doc.toString() !== "") return;
  // As typing (not marked remote), so the box keeps it as this chat's draft.
  view.dispatch({ changes: { from: 0, insert: early.text }, selection: { anchor: Math.min(early.cursor, early.text.length) }, userEvent: "input.type" });
  inputTrace()?.mark("frame.keepTyped.after", () => inputTrace()!.snapshot());
}

const passiveChat = location.search === `?${PASSIVE_CHAT_QUERY}`;
const takeFocusBack = nativeChat || passiveChat ? () => false : installInputRecovery(composerView, toShell);

nativeChat?.subscribe(packet => {
  if ("bound" in packet) {
    // Web/src may have announced ready before main could authenticate the two loaded roots.
    // Rebind only refreshes business state; the live editor, history and composition stay intact.
    toShell({ botling: "action", action: { type: "ready" } });
  }
});

// The floating chat's header and corner grip, while the shell floats (or docks) the chat over a page (float-chrome.ts).
const floatChrome = mountFloatChrome(document.body, toShell, () => document.body.classList.contains("botling-running"));
fromShell(message => { if (message?.botling === "floatChrome") floatChrome.show(message.chrome); });

// Escape twice, close together, stops a reply being written (escape-stop.ts); one press only says so.
installEscapeStop({
  running: () => document.body.classList.contains("botling-running"),
  stop: () => toShell({ botling: "stop" }),
  words: () => t("composer.escapeAgain"),
});

// The legacy standalone page carries the board. Other web parts follow the registry.
const standalone = WEB ? [{
  name: board.name,
  version: board.version,
  source: __BOARD_SOURCE__,
  styles: [new URL("plugins/botling.board/board.css", location.href).toString()],
  settings: {},
  commands: [],
}].map((spec) => ({ ...spec, builtIn: true })) : [];
/**
 * Plugins' web parts run here as in 1.x (Phase 4a: this page has an origin of its own, so they reach
 * neither the app page's document nor its bridge); since step M11 the built-in ones (ccb-latex) come the same way.
 */
function setPlugins(specs: { name: string; version: string; source: string; styles: string[]; settings: Record<string, unknown>; commands: { id: string; title: string; key?: string }[]; builtIn?: boolean }[]) {
  return window.ccb.setPlugins([...standalone, ...specs.filter((spec) => !standalone.some((own) => own.name === spec.name))]);
}
void setPlugins([]);
