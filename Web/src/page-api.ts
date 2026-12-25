// What the app calls on the chat page (`window.ccb`), and panel mode. `installPageApi` runs once, when the page's chat exists.
import { detailReply } from "./components";
import { t } from "./i18n";
import { post } from "./bridge";
import { extensions } from "./messages";
import type { PluginHost, PluginSpec } from "./plugins";
import type { SwitchTrace } from "./switch-perf";
import { startTaskTicks, taskOutput } from "./tasks";
import type { ChatState, Draft, PaneCardView, StatePatch } from "./types";
import { escapeHTML } from "./util";
import { setWindowVisible } from "./visible";
import type { WaitRow } from "../../desktop/src/contract/waits";

/** The page's chat, as far as `window.ccb` uses it. */
type PageChat = Pick<Window["ccb"], "setDrafts" | "draftToKeep" | "quote" | "ticketAsk" | "jumpTo" | "answerWithSaved" | "answerFailed" | "patchState" | "ticketCards" | "waitRows" | "focus"> & {
  setState(state: ChatState, redrawing?: boolean, trace?: SwitchTrace): void;
  readonly plugins: PluginHost;
};

declare global {
  interface Window {
    ccb: {
      setState(state: ChatState, trace?: SwitchTrace): void;
      /** The drafts the app kept, by chat: sent once when the page loads. */
      setDrafts(drafts: Record<string, Draft>): void;
      draftToKeep(): Draft;
      /** A block quoted into chat `botID`'s input box (after its draft, the caret at the end); false: nothing written. */
      quote(botID: string, text: string, focus: boolean): boolean;
      /** The floating report's "bring into chat": `words` into chat `botID`'s input box, the next message on `ticket`. */
      ticketAsk(botID: string, ticket: string, words: string): void;
      /** Goes to line `id` of chat `botID` once that chat shows (a plugin's botling.openChat(botId, messageId)). */
      jumpTo(botID: string, id: string): void;
      answerWithSaved(ack: { botID: string; requestID: number; chosen: string }): void;
      answerFailed(ack: { botID: string; messageID: string; words: string[] }): void;
      patchState(patch: StatePatch): void;
      setPlugins(specs: PluginSpec[]): Promise<void>;
      runCommand(id: string): void;
      /** A command a key asks for, run here if a web part registered it (else false: the app page runs it). */
      runLocalCommand(id: string): boolean;
      showPanel(key: string): void;
      hostReply(callID: number, ok: boolean, value: unknown): void;
      previewReply(request?: string): void;
      approvalReply(requestId: number, allowed: boolean): void;
      pluginEvent(plugin: string, event: string, data: unknown): void;
      detailReply(requestID: number, ok: boolean, value: string): void;
      ticketCards(botID: string, cards: PaneCardView[]): void;
      waitRows(botID: string, rows: WaitRow[] | null): void;
      taskOutput(messageID: string, taskID: string, text: string, failed?: boolean): void;
      focus(): void;
      /** Whether the app's window is shown (not minimized, hidden or fully covered). */
      setWindowVisible(visible: boolean): void;
    };
  }
}

export function installPageApi(chat: PageChat): void {
  /**
   * Panel mode (`chat.html?panel=plugin/id`): the same page in the right column, showing one
   * plugin's panel instead of the chat. The panel is drawn as soon as its plugin registers it.
   */
  let panelWanted: string | null = new URLSearchParams(location.search).get("panel");
  let panelDispose: (() => void) | null = null;
  if (panelWanted) document.body.classList.add("panel-mode");

  function showPanel(key: string): void {
    panelWanted = key;
    drawPanel();
  }

  function drawPanel(): void {
    if (!panelWanted) return;
    const entry = extensions.panels.get(panelWanted);
    let root = document.getElementById("panel-root");
    if (!root) {
      root = document.createElement("div");
      root.id = "panel-root";
      document.body.append(root);
    }
    if (!entry) {
      root.innerHTML = `<p class="panel-empty">${escapeHTML(t("panel.notReady"))}</p>`;
      return;
    }
    panelDispose?.();
    root.replaceChildren();
    const result = extensions.guard(entry.plugin, () => entry.render(root!));
    panelDispose = typeof result === "function" ? result : null;
  }
  chat.plugins.onPanels = () => drawPanel();

  window.ccb = {
    setState: (state, trace) => chat.setState(state, false, trace),
    setDrafts: (drafts) => chat.setDrafts(drafts),
    draftToKeep: () => chat.draftToKeep(),
    quote: (botID, text, focus) => chat.quote(botID, text, focus),
    ticketAsk: (botID, ticket, words) => chat.ticketAsk(botID, ticket, words),
    jumpTo: (botID, id) => chat.jumpTo(botID, id),
    answerWithSaved: (ack) => chat.answerWithSaved(ack),
    answerFailed: (ack) => chat.answerFailed(ack),
    patchState: (patch) => {
      chat.patchState(patch);
    },
    setPlugins: (specs) => chat.plugins.sync(specs),
    runCommand: (id) => chat.plugins.execute(id),
    runLocalCommand: (id) => chat.plugins.runLocal(id),
    hostReply: (callID, ok, value) => chat.plugins.hostReply(callID, ok, value),
    previewReply: request => request === undefined ? chat.plugins.previewRuns.clear() : chat.plugins.previewRuns.settle(request),
    approvalReply: (requestId, allowed) => chat.plugins.approvalReply(requestId, allowed),
    pluginEvent: (plugin, event, data) => chat.plugins.pluginEvent(plugin, event, data),
    detailReply: (requestID, ok, value) => detailReply(requestID, ok, value),
    ticketCards: (botID, cards) => chat.ticketCards(botID, cards),
    waitRows: (botID, rows) => chat.waitRows(botID, rows),
    taskOutput: (messageID, taskID, text, failed) => taskOutput(messageID, taskID, text, failed),
    showPanel: (key) => showPanel(key),
    focus: () => chat.focus(),
    setWindowVisible: (visible) => setWindowVisible(visible),
  };
  startTaskTicks();
  post({ type: "ready" });
}
