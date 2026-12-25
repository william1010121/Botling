import { switchPerf, type SwitchTrace } from "./switch-perf";
import { TicketPanel } from "./tickets";
import { setLanguage, t } from "./i18n";
import { post } from "./bridge";
import { buildNear, detailReply, keepFrames, releaseFrames } from "./components";
import { parkCards, restoreCards } from "./card-park";
import { startTaskTicks, taskOutput } from "./tasks";
import { Composer, sendFile } from "./composer";
import { showExcerpt } from "./excerpt";
import { extensions, jumpTo, messageElement, refreshRetryNote, replyTools, refreshThinkNote, typingElement, updateTypingElement } from "./messages";
import { fillSubagentBar, subagentLiveElement, subagentMessageElement } from "./subagent";
import { showMainSpeed } from "./subagent-speed";
import { handleMediaClicks } from "./lightbox";
import { installLinkMenu, setLinkMenu } from "./link-menu";
import { PluginHost, type PluginSpec } from "./plugins";
import type { ChatState, Draft, MessageView, StatePatch, PaneCardView } from "./types";
import { applyPatch } from "./patch";
import { escapeHTML } from "./util";
import { installImeGuard } from "./ime";
import { watchFileDrops } from "./drops";
import { setWindowVisible } from "./visible";
import { animateSeenArrivals, setSeenHeads } from "./heads";
import { redrawKeepingMedia } from "./media-keep";
import { applyChatStyle } from "./chat-style";
import { groupBoards, markLatest, watchBoards } from "./turns";
import { firstRow, isBoard, lastRow, nextRow, prevRow, unitId } from "./rows";
import { BoardFollow, boardTakesWheel, type BoardPlace } from "./board-follow";

// Before anything listens for keys: an input method's Return never reaches a page handler.
installImeGuard(window);

/** How close to the bottom (px) still counts as being at the bottom. */
const bottomSlack = 80;
const historyPageSize = 50;
const historyWindowSize = historyPageSize * 3;
const historyTopSlack = 160;

const placeKey = (botID: string, subagentID: string | null) => `${botID}/${subagentID ?? ""}`;

/** Reconciles the chat DOM and composer for each state from the shell. */
class Chat {
  private readonly scroller: HTMLElement;
  private readonly list: HTMLElement;
  private readonly composer: Composer;
  private readonly ticketPanel: TicketPanel;
  /**
   * Each message drawn: its element, and the key it was drawn from. `message` and `mark` are what
   * the key was made of, so an update that hands back the same message object (`patchState`)
   * skips making the key again.
   */
  private readonly drawn = new Map<string, { key: string; element: HTMLElement; message: MessageView; mark: number; board: boolean }>();
  /** Cards whose answer did not land (`botID/messageID` to the typed words): drawn with the "did not reach" line. */
  private readonly unsent = new Map<string, string[]>();
  /**
   * The components as text, and a number that changes whenever that text does: a message that
   * draws components is redrawn when they change, by the number in its key. (Putting the text
   * itself in every such message's key copied ~180 KB per message on every update.)
   */
  private componentsText = "";
  private componentsMark = 0;
  private cardStamp = "";
  /** The components object `componentsText` was made from (a patch hands the same one back). */
  private componentsSeen: unknown = null;
  private typing = new Map<string, HTMLElement>();
  private thinkTimer: ReturnType<typeof setInterval> | null = null;
  private markFrame: number | null = null;
  /** The notes board style is on (`chatStyle: "board"`): bylines on the replies, each turn's rows in a `.board` container. */
  private board = false;
  /** Keeps the newest board on its bottom while a reply streams (board-follow.ts). */
  private readonly boardFollow: BoardFollow;
  private workerWaiting: HTMLElement | null = null;
  /** Call-ins still out: who answers here or waits its turn, or where this bot answers. */
  private callInRows: HTMLElement[] = [];
  private botID: string | null = null;
  private subagentID: string | null = null;
  /** The loaded prefix grows only when reading back; incoming state keeps the same boundary. */
  private firstID: string | null = null;
  /** Navigation uses a moving window; ordinary recent-history pagination stays unchanged. */
  private navigatingHistory = false;
  /** Older lines asked of the app: the first line held when asked (the page is in front of it when it arrives). */
  private loadingOlder: string | null = null;
  private loadingTimer: ReturnType<typeof setTimeout> | undefined;
  /** A line to jump to once the app has sent the page that holds it. */
  private pendingJump: string | null = null;
  /** A line asked for in a chat not on screen yet (`ccb.jumpTo` comes before that chat's state): taken by its first state. */
  private wantedJump: { botID: string; id: string; until: number } | null = null;
  private readonly historyLatest = document.createElement("button");
  private readonly historyMore = document.createElement("button");
  private historyRequest: number | null = null;
  /** The row (a unit: a line of yours or a board) kept in place while the window changes; in a board, also the place read inside it. */
  private readingAnchor: { element: Element; top: number; inner?: BoardPlace } | null = null;
  /** Where you were reading in each chat you left scrolled up (a line and its place): opened there again. */
  private readonly places = new Map<string, { firstID: string | null; navigating: boolean; messageID: string; top: number }>();
  private last: ChatState | null = null;
  /** Following the bottom of the chat; false once you scroll up to read. */
  private stuck = true;
  /** Where the view last was, to tell your scrolling from content changing size under it. */
  private lastTop = 0;
  /** The last message of the state drawn before, to notice one you just sent. */
  private newestID: string | null = null;
  readonly plugins: PluginHost;

  constructor() {
    this.scroller = document.getElementById("scroller")!;
    this.list = document.getElementById("messages")!;
    this.boardFollow = new BoardFollow(this.list);
    watchBoards(this.list, () => { this.plugins.decorations.redraw(); groupBoards(this.list, this.board && !this.last?.subagent); this.boardFollow.update(); }, (head) => this.plugins.decorations.ask(head), () => this.plugins.decorations.canAsk());
    this.historyMore.type = "button";
    this.historyMore.className = "history-button history-more";
    this.historyMore.hidden = true;
    this.list.before(this.historyMore);
    this.historyMore.addEventListener("click", () => this.loadEarlier());
    this.historyLatest.type = "button";
    this.historyLatest.className = "history-button history-latest";
    this.historyLatest.hidden = true;
    this.list.after(this.historyLatest);
    this.historyLatest.addEventListener("click", () => {
      if (!this.last) return;
      this.firstID = null;
      this.stuck = true;
      this.readingAnchor = null;
      this.setState(this.last, true);
    });
    document.addEventListener("ccb-reveal-message", (event) => {
      const id: unknown = (event as CustomEvent).detail;
      if (typeof id === "string") this.revealMessage(id);
    });
    this.composer = new Composer(document.getElementById("composer-slot")!);
    this.ticketPanel = new TicketPanel(this.composer);
    // Where botling.board draws pins (its web part fills it; empty, it takes no room).
    const slots = { pinArea: slot("pin-area", "div"), topArea: slot("top-area", "div", "scroller"), overlay: document.body };
    const composer = this.composer;
    this.plugins = new PluginHost({
      composer: {
        element: composer.root,
        view: composer.view,
        getText: () => composer.text,
        insert: (text) => composer.insert(text),
        addExtension: (extension) => composer.addExtension(extension),
        showPopover: (content) => composer.showPopover(content),
        mentionSource: (source) => composer.addMentionSource(source),
        chips: { add: (chip) => composer.addChip(chip), list: () => composer.chipsHere() },
      },
      redraw: () => this.redraw(),
      slots,
    });
    composer.onKey = (event) => this.plugins.handleKey(event);
    composer.onPaste = (event) => this.plugins.handlePaste(event);
    this.followBottom();
    this.handleClicks();
    this.handleDrops();
  }

  /**
   * A pick or typed answer did not land. The card on screen still shows it as given (it locked itself on the click), so it
   * is drawn anew, with the "did not reach" line and the typed words.
   */
  answerFailed(ack: { botID: string; messageID: string; words: string[] }): void {
    this.unsent.set(`${ack.botID}/${ack.messageID}`, [...ack.words]);
    const entry = ack.botID === this.botID ? this.drawn.get(ack.messageID) : undefined;
    if (!entry || !this.last) return;
    releaseFrames(entry.element);
    entry.element.remove();
    this.drawn.delete(ack.messageID);
    this.setState(this.last, true);
  }

  /** A card whose answer was lost, until it is answered or closed: the line above it, and the words that were typed. */
  private unsentElement(message: MessageView, state: ChatState): HTMLElement | null {
    const key = `${state.botID}/${message.id}`;
    const words = this.unsent.get(key);
    if (!words) return null;
    if (message.choices && !message.open) {
      this.unsent.delete(key);
      return null;
    }
    const element = messageElement({ ...message, notDelivered: state.botName }, state.components, state.botID, this.board);
    const inputs = element.querySelectorAll<HTMLInputElement>(".question-other input");
    inputs.forEach((input, at) => {
      input.value = words[at] ?? "";
      input.dispatchEvent(new Event("input"));
      input.addEventListener("input", () => { words[at] = input.value; });
    });
    // A card drawn in a frame has no box to fill from here: the words show under the line, to copy back.
    const note = [...element.querySelectorAll(".interrupted-note")].pop();
    const typed = words.filter((word) => word.trim()).join("\n");
    if (!inputs.length && note && typed) {
      const kept = document.createElement("div");
      kept.style.whiteSpace = "pre-wrap";
      kept.textContent = typed;
      note.append(kept);
    }
    return element;
  }

  /** Draws every message again, after a plugin changed how messages are drawn. */
  redraw(): void {
    this.clearList();
    if (this.last) this.setState(this.last, true);
  }

  /** Every message gone from the page (another bot's chat, or all drawn again). */
  private clearList(): void {
    parkCards(this.list);
    releaseFrames(this.list);
    this.list.replaceChildren();
    this.drawn.clear();
    this.typing.clear();
    if (this.thinkTimer) { clearInterval(this.thinkTimer); this.thinkTimer = null; }
    this.workerWaiting = null;
    this.callInRows = [];
  }

  setState(state: ChatState, redrawing = false, trace?: SwitchTrace): void {
    const started = trace ? performance.now() : 0;
    let clearMs = 0;
    const previousState = this.last;
    this.last = state;
    this.plugins.beginChat(state);
    // Root style updates existing rows and the typing face without replacing their DOM.
    if (typeof state.chatAvatarSize === "number" && Number.isFinite(state.chatAvatarSize)) {
      document.documentElement.style.setProperty("--chat-avatar-size", `${Math.min(96, Math.max(32, Math.round(state.chatAvatarSize)))}px`);
    } else {
      document.documentElement.style.removeProperty("--chat-avatar-size");
    }
    // The chat style (the board's look is CSS under body.chat-board; its byline and turn classes are drawn below).
    this.board = applyChatStyle(document.body, state.chatStyle);
    document.body.classList.toggle("excerpt", !!state.excerpt);
    const subagentID = state.subagent?.id ?? null;
    const switched = state.botID !== this.botID || subagentID !== this.subagentID;
    let animateArrivals = !switched && !redrawing;
    const newestBefore = this.newestID;
    this.newestID = state.messages[state.messages.length - 1]?.id ?? null;
    let place: { firstID: string | null; navigating: boolean; messageID: string; top: number } | null = null;
    if (switched) {
      if (this.botID !== null) this.leavePlace(placeKey(this.botID, this.subagentID));
      this.botID = state.botID;
      this.subagentID = subagentID;
      place = this.places.get(placeKey(state.botID, subagentID)) ?? null;
      this.firstID = place?.firstID ?? null;
      this.navigatingHistory = place?.navigating ?? false;
      this.readingAnchor = null;
      if (this.historyRequest !== null) cancelAnimationFrame(this.historyRequest);
      this.historyRequest = null;
      const clearing = trace ? performance.now() : 0;
      this.clearList();
      if (trace) clearMs = performance.now() - clearing;
    }
    if (switched) { this.loadingOlder = null; this.pendingJump = null; }
    // Older lines arrived in front of the first one held: mount a page of them, keeping the reading place.
    if (this.loadingOlder !== null) {
      const at = state.messages.findIndex((message) => message.id === this.loadingOlder);
      if (at < 0) this.loadingOlder = null;
      else if (at > 0) {
        this.loadingOlder = null;
        clearTimeout(this.loadingTimer);
        if (this.pendingJump === null) this.firstID = state.messages[Math.max(0, at - historyPageSize)]!.id;
      }
    }
    const jump = this.pendingJump !== null && state.messages.some((message) => message.id === this.pendingJump) ? this.pendingJump : null;
    if (jump !== null) {
      this.pendingJump = null;
      this.stuck = false;
      this.readingAnchor = null;
      this.navigatingHistory = true;
      const at = state.messages.findIndex((message) => message.id === jump);
      this.firstID = state.messages[Math.max(0, at - historyPageSize)]!.id;
      setTimeout(() => jumpTo(jump), 0);
    }

    // Bot look Cute: the seen marks show the heads' tiny characters (a style rule, so lines drawn already follow).
    setSeenHeads(state.seenHeads);

    // An initially empty concurrent reply can become visible before the first shown row.
    // If the whole chat was visible, keep that newly visible reply in the window too.
    if (!this.navigatingHistory && this.firstID === previousState?.messages[0]?.id) {
      this.firstID = state.messages[0]?.id ?? null;
    }

    // Resolve a deleted boundary while retained rows still exist, before a settings redraw.
    if (this.firstID !== null) this.firstID = state.messages[this.historyStart(state.messages)]?.id ?? null;

    // A new language (Settings) draws every message again in its words.
    if (setLanguage(state.lang)) {
      this.clearList();
      animateArrivals = false;
    }

    // Plugins' buttons beside links (chat/link): the page matches each link itself, nothing is redrawn for them.
    setLinkMenu(state.subagent ? [] : state.linkMenu ?? []);
    // New reply tools (developer mode's flag, plugins' reply menus, a chart's ⋯) redraw every reply with them.
    if (replyTools(state)) {
      this.clearList();
      animateArrivals = false;
    }

    // Gone ones first, so they do not make the rest move (a moved frame reloads).
    const newest = state.messages[state.messages.length - 1];
    const sentNow = !switched && !redrawing && newest?.role === "user" && newest.id !== newestBefore;
    if (this.navigatingHistory && (sentNow || this.stuck)) this.firstID = null;
    const start = this.historyStart(state.messages);
    const end = this.navigatingHistory ? Math.min(state.messages.length, start + historyWindowSize) : state.messages.length;
    const messages = state.messages.slice(start, end);
    this.historyLatest.hidden = end === state.messages.length;
    const latestText = t("history.latest", { line: newest?.text.replace(/\s+/g, " ").slice(0, 80) ?? "" });
    if (this.historyLatest.textContent !== latestText) this.historyLatest.textContent = latestText;
    this.firstID = messages[0]?.id ?? null;
    // Older lines the app still holds count as more to load.
    const olderInApp = state.history?.hasMore ? state.history.older : 0;
    this.historyMore.hidden = start === 0 && !olderInApp;
    const moreText = t("messages.loadEarlier", { n: Math.min(start + olderInApp, historyPageSize) });
    if (this.historyMore.textContent !== moreText) this.historyMore.textContent = moreText;
    const keep = new Set(messages.map((message) => message.id));
    for (const [id, entry] of this.drawn) {
      if (!keep.has(id)) {
        releaseFrames(entry.element);
        entry.element.remove();
        this.drawn.delete(id);
      }
    }
    if (state.components !== this.componentsSeen) {
      this.componentsSeen = state.components;
      const componentsText = JSON.stringify(state.components);
      if (componentsText !== this.componentsText) {
        this.componentsText = componentsText;
        this.componentsMark += 1;
      }
    }
    // What plugins' bars over cards depend on (the Board: which components are pinned) counts as the components changing.
    const cardStamp = this.plugins.cardStamp(state);
    if (cardStamp !== this.cardStamp) {
      this.cardStamp = cardStamp;
      this.componentsMark += 1;
    }
    let previous: Element | null = null;
    for (const message of messages) {
      let entry = this.drawn.get(message.id);
      const mark = message.choices || message.displays || message.display || message.previews || message.chartOverlay?.charts?.length || message.workerCards?.some((card) => card.displays?.length) ? this.componentsMark : -1;
      // The very message drawn last time, with the same components: nothing to do.
      const same = !!entry && entry.message === message && entry.mark === mark;
      // A stamp is part of the row it heads.
      // (A bot's reply also draws its byline in the board style: choosing the style draws it again.)
      const board = this.board && message.role === "bot" && !state.subagent;
      const key = same && entry!.board === board ? entry!.key : JSON.stringify([message, mark < 0 ? null : mark, board ? "board" : null]);
      if (entry && entry.key === key) {
        entry.message = message;
        entry.mark = mark;
      } else {
        let element = this.render(message, state);
        if (animateArrivals) animateSeenArrivals(element, entry?.element);
        if (entry) {
          // Components that did not change keep their frames, so they do not load again; its videos and sounds stay
          // the elements on screen (no reload, a playing one plays on, media-keep.ts).
          element = redrawKeepingMedia(entry.element, element, keepFrames);
        }
        entry = { key, element, message, mark, board };
        this.drawn.set(message.id, entry);
      }
      // (The rows are walked through the board wrappers of the board style: rows.ts.)
      let expected: Element | null = previous ? nextRow(previous) : firstRow(this.list);
      // What plugins draw among the messages sits between them: step over it.
      while (expected && expected !== entry.element && expected.classList.contains("decoration-extra")) expected = nextRow(expected);
      if (expected !== entry.element) {
        if (previous) previous.after(entry.element);
        else this.list.prepend(entry.element);
      }
      previous = entry.element;
    }
    markLatest(this.list, this.newestID);
    this.plugins.decorations.update(state, (id) => this.drawn.get(id)?.element ?? null);

    const runs = !state.working ? [] : !state.subagent && state.liveRuns ? state.liveRuns : [{
      id: "legacy", avatar: state.avatar, label: "", live: state.live ?? [],
      retrying: state.subagent ? null : state.retrying,
    }];
    const keepRuns = new Set(runs.map((run) => run.id));
    for (const [id, row] of this.typing) {
      if (!keepRuns.has(id)) { row.remove(); this.typing.delete(id); }
    }
    for (const run of runs) {
      let row = this.typing.get(run.id);
      if (row && !state.subagent && row.dataset.avatar === run.avatar) {
        updateTypingElement(row, run.live, run.retrying);
      } else {
        row?.remove();
        row = state.subagent ? subagentLiveElement(run.live, state.subagent.waitingOn) : typingElement(run.avatar, run.live, run.retrying);
        this.typing.set(run.id, row);
      }
      row.dataset.runId = run.id;
      if (run.label) row.setAttribute("aria-label", run.label);
      let label = row.querySelector<HTMLElement>(".live-run-label");
      if (run.label && !label) {
        label = document.createElement("div");
        label.className = "live-run-label speaker";
        let bubble = row.querySelector<HTMLElement>(".bubble");
        if (bubble?.classList.contains("dots")) {
          const dots = bubble;
          dots.classList.remove("bubble", "bot-bubble");
          bubble = document.createElement("div");
          bubble.className = "bubble bot-bubble working";
          dots.replaceWith(bubble);
          bubble.append(dots);
        }
        bubble?.prepend(label);
      }
      if (label) label.textContent = run.label;
    }
    // Each row keeps its own thinking clock. Retry text belongs only to its run.
    if (this.thinkTimer) { clearInterval(this.thinkTimer); this.thinkTimer = null; }
    if (runs.length && !state.subagent) {
      const refresh = () => {
        for (const run of runs) {
          const row = this.typing.get(run.id) ?? null;
          refreshThinkNote(row);
          refreshRetryNote(row, run.retrying);
        }
      };
      refresh();
      this.thinkTimer = setInterval(refresh, 1000);
    }
    // Workers have their own live cards. An idle coordinator has no thinking animation.
    if (state.waitingForWorkers && !state.working && !state.subagent) {
      if (!this.workerWaiting) {
        this.workerWaiting = document.createElement("div");
        this.workerWaiting.className = "worker-waiting";
        this.workerWaiting.setAttribute("role", "status");
      }
      this.workerWaiting.textContent = t("messages.waitingForWorkers");
    } else {
      this.workerWaiting?.remove();
      this.workerWaiting = null;
    }
    // Call-ins still out, by name, after the typing bubble: the chat's own bot at work never hides them.
    const calls = state.subagent ? [] : [
      ...(state.callIns ?? []).map((call) => t(call.state === "answering" ? "messages.callInAnswering" : "messages.callInQueued", { name: call.name })),
      ...(state.answeringIn ? [t("messages.answeringCallIn", { name: state.answeringIn })] : []),
    ];
    for (const row of this.callInRows.splice(calls.length)) row.remove();
    calls.forEach((text, index) => {
      let row = this.callInRows[index];
      if (!row) {
        row = document.createElement("div");
        row.className = "call-in-status";
        row.setAttribute("role", "status");
        this.callInRows.push(row);
      }
      row.textContent = text;
    });
    // The live rows end the list, in this order: the working bubbles, the waiting line, the call-in lines. Each is put after the one before it
    // only if it is not there yet, so an update that changes none of them moves none (they are rows of the newest board in the board style).
    let before = lastRow(this.list);
    const live = [...runs.map((run) => this.typing.get(run.id)!), ...(this.workerWaiting ? [this.workerWaiting] : []), ...this.callInRows];
    while (before && live.includes(before)) before = prevRow(before);
    for (const row of live) {
      if (!row.isConnected || prevRow(row) !== before) {
        if (before) before.after(row);
        else this.list.prepend(row);
      }
      before = row;
    }
    this.showSubagentHeader(state);
    showMainSpeed(state, this.list);
    this.plugins.chatState(state);
    this.composer.update(state);
    this.ticketPanel.update(state, this.list);
    if (state.excerpt) showExcerpt(this.list, this.scroller);
    // Live activity belongs at the latest end, not after an older window.
    for (const row of this.typing.values()) row.style.display = this.historyLatest.hidden ? "" : "none";
    if (this.workerWaiting) this.workerWaiting.style.display = this.historyLatest.hidden ? "" : "none";
    for (const row of this.callInRows) row.style.display = this.historyLatest.hidden ? "" : "none";
    // The notes board: each turn's rows go in one `.board` under your line (the Bubble style has none, nor has a subagent's view, which has no
    // question rows). After the live rows are shown or hidden above: a board with nothing shown is marked empty.
    restoreCards(this.list);
    groupBoards(this.list, this.board && !state.subagent);
    this.boardFollow.update();
    // Something you just sent always shows, even if you had scrolled up.
    if (switched || sentNow) {
      this.stuck = true;
      this.readingAnchor = null;
      // Back in a chat you left scrolled up (a project bot after its child chat): the same line at the same place.
      const kept = place ? [...this.list.children].find((unit) => unitId(unit as HTMLElement) === place.messageID) : undefined;
      if (kept) {
        this.stuck = false;
        this.readingAnchor = { element: kept, top: place!.top };
      }
    }
    if (state.excerpt) this.stuck = false;
    if (this.stuck) this.scrollToBottom();
    // The component frames now in view (or near it) are built; the rest once scrolled to.
    buildNear();
    if (!this.stuck) this.restoreReadingAnchor();
    const wanted = this.wantedJump;
    if (wanted && (wanted.until < Date.now() || (state.botID === wanted.botID && !state.subagent))) {
      this.wantedJump = null;
      if (wanted.until >= Date.now()) setTimeout(() => jumpTo(wanted.id), 0);
    }
    if (trace) switchPerf("web.setState", trace, state.botID, {
      switched, clearMs: Math.round(clearMs), renderMs: Math.round(performance.now() - started - clearMs),
    });
  }

  /**
   * Goes to line `id` of chat `botID` (scrolled to the middle and flashed; an older page is asked of the app first),
   * now if that chat is on screen, else once its state comes (soon: the app shows it as it asks). A line the chat does
   * not have does nothing: the chat just shows.
   */
  jumpTo(botID: string, id: string): void {
    if (!this.last || this.last.botID !== botID || this.last.subagent) {
      this.wantedJump = { botID, id, until: Date.now() + 10_000 };
      return;
    }
    this.wantedJump = null;
    jumpTo(id);
  }

  private historyStart(messages: MessageView[]): number {
    if (this.firstID !== null) {
      const index = messages.findIndex((message) => message.id === this.firstID);
      if (index >= 0) return index;
      // Deletion of the boundary keeps the next already mounted row as the boundary.
      const retained = messages.findIndex((message) => this.drawn.has(message.id));
      if (retained >= 0) return retained;
    }
    return Math.max(0, messages.length - historyPageSize);
  }

  /** Leaving a chat: where you were reading, if you had scrolled up; at the bottom it opens at the bottom again. */
  private leavePlace(key: string): void {
    this.places.delete(key);
    if (this.stuck) return;
    const box = this.scroller.getBoundingClientRect();
    // By unit (a line of yours or a whole board): a row inside a board moves when you scroll the board, the board does not.
    const element = [...this.list.children].find((unit) => {
      const rect = unit.getBoundingClientRect();
      return !!unitId(unit as HTMLElement) && rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom;
    }) as HTMLElement | undefined;
    if (!element) return;
    this.places.set(key, { firstID: this.firstID, navigating: this.navigatingHistory, messageID: unitId(element)!, top: element.getBoundingClientRect().top - box.top });
    // Only the last few chats are kept.
    if (this.places.size > 20) this.places.delete(this.places.keys().next().value!);
  }

  /** Remember a visible row, rather than total height: content below it can resize too. */
  private rememberReadingAnchor(): void {
    const box = this.scroller.getBoundingClientRect();
    const element = [...this.list.children].find((row) => {
      const rect = row.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom;
    });
    if (!element) { this.readingAnchor = null; return; }
    // A board is one unit on the page and scrolls inside: the first row you see in it is kept too (an older page put in front adds rows at its top).
    const inner = isBoard(element) ? this.boardFollow.placeIn(element) : null;
    this.readingAnchor = { element, top: element.getBoundingClientRect().top - box.top, ...(inner ? { inner } : {}) };
  }

  private restoreReadingAnchor(): void {
    const anchor = this.readingAnchor;
    if (!anchor?.element.isConnected) { this.readingAnchor = null; return; }
    const top = anchor.element.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top;
    this.scroller.scrollTop += top - anchor.top;
    this.lastTop = this.scroller.scrollTop;
    if (anchor.inner) this.boardFollow.keep(anchor.inner);
  }

  private loadEarlier(): void {
    if (!this.last) return;
    const start = this.historyStart(this.last.messages);
    if (start === 0) {
      // Everything held is on screen: the rest is in the app.
      if (this.last.history?.hasMore) this.askForHistory();
      return;
    }
    this.stuck = false;
    this.rememberReadingAnchor();
    this.firstID = this.last.messages[Math.max(0, start - historyPageSize)].id;
    this.setState(this.last, true);
  }

  /** Asks the app for the page of lines before the first one held (once at a time), or back to `until`. */
  private askForHistory(until?: string): void {
    const first = this.last?.messages[0]?.id;
    if (!first || this.loadingOlder !== null) return;
    this.stuck = false;
    this.rememberReadingAnchor();
    this.loadingOlder = first;
    // The app may fail or have nothing: do not wait for ever.
    clearTimeout(this.loadingTimer);
    this.loadingTimer = setTimeout(() => { this.loadingOlder = null; this.pendingJump = null; }, 8000);
    post(until ? { type: "loadHistory", until } : { type: "loadHistory" });
  }

  /** Coalesce wheel/key/scroll events; opening a chat never drains its history by itself. */
  private requestHistory(later = false): void {
    if (this.historyRequest !== null) return;
    this.historyRequest = requestAnimationFrame(() => {
      this.historyRequest = null;
      if (later) {
        if (!this.last || this.historyLatest.hidden || this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight > historyTopSlack) return;
        this.stuck = false;
        this.rememberReadingAnchor();
        const start = this.historyStart(this.last.messages);
        this.firstID = this.last.messages[Math.min(start + historyPageSize, this.last.messages.length - 1)].id;
        this.setState(this.last, true);
      } else if (!this.stuck && this.scroller.scrollTop <= historyTopSlack) this.loadEarlier();
    });
  }

  /** Quotes, task links and plugins' decorations can name rows outside the mounted window. */
  private revealMessage(id: string): void {
    if (!this.last || this.drawn.has(id)) return;
    const index = this.last.messages.findIndex((message) => message.id === id);
    if (index < 0) {
      // Maybe an older page the app holds: ask for it, and jump when it has come.
      if (this.last.history?.hasMore && this.pendingJump === null) { this.pendingJump = id; this.askForHistory(id); }
      return;
    }
    this.stuck = false;
    this.readingAnchor = null;
    this.navigatingHistory = true;
    this.firstID = this.last.messages[Math.max(0, index - historyPageSize)].id;
    this.setState(this.last, true);
  }

  /** An update with only what changed (see `StatePatch`); asks for everything when it cannot. */
  patchState(patch: StatePatch): void {
    const state = applyPatch(this.last, patch);
    if (state) this.setState(state);
    else post({ type: "resync" });
  }

  focus(): void {
    this.composer.focus();
  }

  ticketCards(botID: string, cards: PaneCardView[]): void { this.ticketPanel.setCards(botID, cards); }

  setDrafts(drafts: Record<string, Draft>): void {
    this.composer.setDrafts(drafts);
  }

  draftToKeep(): Draft {
    return this.composer.draftToKeep();
  }

  ticketAsk(botID: string, ticket: string, words: string): void {
    if (this.last?.botID === botID && !this.last.subagent) this.ticketPanel.ask(ticket, words);
  }

  quote(botID: string, text: string, focus: boolean): boolean {
    return this.composer.quote(botID, text, focus);
  }

  answerWithSaved(ack: { botID: string; requestID: number; chosen: string }): void {
    this.composer.answerWithSaved(ack);
  }

  /**
   * Watching a subagent: a bar on top saying whose it is, what runs it and how it is doing, with
   * the way back. There is nothing to type to a subagent, so the input box goes away meanwhile.
   */
  private showSubagentHeader(state: ChatState): void {
    let bar = document.getElementById("subagent-bar");
    document.body.classList.toggle("watching", !!state.subagent);
    const slot = document.getElementById("composer-slot");
    if (slot) slot.hidden = !!state.subagent;
    if (!state.subagent) {
      bar?.remove();
      return;
    }
    if (!bar) {
      bar = document.createElement("header");
      bar.id = "subagent-bar";
      document.body.prepend(bar);
    }
    fillSubagentBar(bar, state.subagent);
  }

  private render(message: MessageView, state: ChatState): HTMLElement {
    const element = state.subagent ? subagentMessageElement(message) : this.unsentElement(message, state) ?? messageElement(message, state.components, state.botID, this.board);
    if (!message.stamp) return element;
    const group = document.createElement("div");
    group.className = "stamped";
    group.innerHTML = `<div class="stamp"></div>`;
    group.querySelector(".stamp")!.textContent = message.stamp;
    group.append(element);
    return group;
  }

  private scrollToBottom(): void {
    this.scroller.scrollTop = this.scroller.scrollHeight;
    this.lastTop = this.scroller.scrollTop;
  }

  /**
   * Keeps the view on the bottom while it is stuck there. WebKit has no scroll anchoring, so
   * sizes are watched: when the messages or the scroller change size, a stuck view goes back to
   * the bottom; only scrolling up yourself unsticks it (even a little, so it does not pull you
   * back while you start to read).
   */
  private followBottom(): void {
    const readBack = () => { this.stuck = false; this.readingAnchor = null; };
    this.scroller.addEventListener("wheel", (event) => {
      this.readingAnchor = null;
      // A board that can scroll that way takes the turn itself (and the page goes on following the bottom); at its edge the page's.
      if (boardTakesWheel(event)) return;
      if (event.deltaY < 0) { readBack(); this.requestHistory(); }
      else if (event.deltaY > 0) this.requestHistory(true);
    }, { passive: true });
    this.scroller.addEventListener("pointerdown", () => { this.readingAnchor = null; }, { passive: true });
    this.scroller.addEventListener("keydown", (event) => {
      this.readingAnchor = null;
      if (["PageUp", "Home", "ArrowUp"].includes(event.key)) { readBack(); this.requestHistory(); }
      else if (["PageDown", "End", "ArrowDown"].includes(event.key)) this.requestHistory(true);
    });
    document.addEventListener("ccb-read-back", readBack);
    this.scroller.addEventListener("scroll", () => {
      const top = this.scroller.scrollTop;
      const distance = this.scroller.scrollHeight - top - this.scroller.clientHeight;
      // Back at the very bottom: follow it again. Dragging the scrollbar up far enough: stop.
      if (distance < 4 && this.historyLatest.hidden) this.stuck = true;
      else if (top < this.lastTop && distance >= bottomSlack) this.stuck = false;
      if (top !== this.lastTop) this.readingAnchor = null;
      if (!this.stuck && top < this.lastTop && top <= historyTopSlack) this.requestHistory();
      if (top > this.lastTop && distance <= historyTopSlack) this.requestHistory(true);
      this.lastTop = top;
    }, { passive: true });
    const observer = new ResizeObserver(() => {
      if (this.stuck) this.scrollToBottom();
      else this.restoreReadingAnchor();
      // A row shown or folded away outside a state (a decoration's "show" press, a plugin's redraw) changes the list's size: mark again.
      this.remarkSoon();
    });
    observer.observe(this.list);
    observer.observe(this.scroller);
  }

  /** Sorts the rows into their boards again, once per frame (the list changes size often); nothing in the Bubble style. */
  private remarkSoon(): void {
    if (!this.board || this.markFrame !== null) return;
    this.markFrame = requestAnimationFrame(() => {
      this.markFrame = null;
      groupBoards(this.list, this.board && !this.last?.subagent);
      this.boardFollow.update();
    });
  }

  /** Pictures open in a lightbox over the chat; other chips and files open outside the page. */
  private handleClicks(): void {
    handleMediaClicks(document);
    installLinkMenu(document);
  }

  /** Files dropped anywhere on the chat are attached. */
  private handleDrops(): void {
    watchFileDrops(document.body, sendFile);
  }
}

/** An element of the page by id, made before the element `before` (default: the input box) when the page has none. */
function slot(id: string, tag: string, before = "composer-slot"): HTMLElement {
  const found = document.getElementById(id);
  if (found) return found;
  const made = document.createElement(tag);
  made.id = id;
  const composer = document.getElementById(before);
  if (composer) composer.before(made);
  else document.body.append(made);
  return made;
}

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
      taskOutput(messageID: string, taskID: string, text: string, failed?: boolean): void;
      focus(): void;
      /** Whether the app's window is shown (not minimized, hidden or fully covered). */
      setWindowVisible(visible: boolean): void;
    };
  }
}

const chat = new Chat();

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
  taskOutput: (messageID, taskID, text, failed) => taskOutput(messageID, taskID, text, failed),
  showPanel: (key) => showPanel(key),
  focus: () => chat.focus(),
  setWindowVisible: (visible) => setWindowVisible(visible),
};
startTaskTicks();
post({ type: "ready" });
