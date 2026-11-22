// Message decorations (chat extension v2): what plugins' web parts draw among the messages, from what
// their program parts chose (`chat.decorate`, which arrives as `ChatState.decorations`). The page owns
// the places and the folding; the plugin draws inside the element it is given:
// - `fold`: the element goes just before the first of those messages, and they are hidden (only hidden:
//   moving a row would reload its component frames) until the plugin reveals one;
// - `after`: the element goes just after that message, nothing hidden;
// - `under`: the element goes inside that message's own column, last, under its words (a message that has none gets one).
// Elements carry `decoration-extra`, so the message loop steps over them; a folded row carries
// `decoration-folded`. In the notes board style the rows sit in `.board` wrappers: the places are found through rows.ts (a decoration goes in
// its message's board, next to it; turns.ts sorts out the rest on the next update). Nothing is drawn while you watch a subagent.
import { BOARD_MODE_EVENT, boardMode, setBoardMode, settleAsk, type BoardStatus } from "./board-summary";
import { chatStyleOf } from "./chat-style";
import { findMessageRow } from "./message-navigation";
import { nextRow, prevRow } from "./rows";
import type { ChatState, DecorationView } from "./types";

type Dispose = () => void;

/** What a renderer may do on the chat around its decorations. */
export interface DecorationContext {
  /** The chat as drawn now (read only). */
  readonly state: ChatState;
  /** A message's drawn row (null: not drawn now). Never moves the chat: safe to call on every draw. */
  row(id: string): HTMLElement | null;
  /**
   * Like `row`, but a message outside the mounted window is mounted first (the chat moves to it).
   * Only for something the person asked for, such as opening a source: never on a draw or update.
   */
  find(id: string): HTMLElement | null;
  /** Draw every decoration again (after something only the plugin knows changed, such as a dialog closing). */
  redraw(): void;
  /** @deprecated Task cards were removed in 2.5; this does nothing. */
  openTask(id: string): void;
}

/** The same, for one decoration: what it folds can be shown again. */
export interface PlacedContext extends DecorationContext {
  /** Shows a message this decoration folds, in place: scrolls to it, flashes and focuses it. */
  reveal(id: string): void;
  revealed(id: string): boolean;
}

export interface DecorationRenderer {
  /** Draws one decoration into its element; called again on every update of the chat or of the decoration. */
  draw(root: HTMLElement, decoration: DecorationView, context: PlacedContext): void;
  /** The decoration went away; its element is already out of the page. */
  removed?(decoration: DecorationView): void;
  /** Once per update, after the decorations are drawn: for marks that are no one decoration's (a button under replies). */
  update?(context: DecorationContext): void;
  /**
   * In the notes board style: is this decoration the summary of the board it sits in (board-summary.ts)? `undefined` (or no such method): it is
   * not, and it folds its lines as it always did. `false`: it is, but not ready (still writing, failed): the board shows its own rows and the
   * element stays hidden. `true`: ready: a past board shows this and folds its rows, the newest shows its rows, and a switch on the board's
   * edge goes between the two. Asked on every draw; never with the Bubble style or in a subagent's view.
   */
  boardSummary?(decoration: DecorationView, state: ChatState): boolean | undefined;
  /**
   * For a decoration `boardSummary` called not ready: is it still being written (`loading`), or did it fail after you asked (`failed`)? `run` is a
   * number that grows with each try, so a press that retries is not answered by the failure it retried. `undefined`: nothing to show (a failure
   * you did not ask for stays quiet). The board's switch shows it (busy, failed). For one called ready: `stale` (the board grew after it was made:
   * the switch gets a second button that asks again), or `loading` / `failed` while the new one is written or failed; the ready one stays shown.
   */
  boardState?(decoration: DecorationView, state: ChatState): BoardStatus | undefined;
  /**
   * The switch of a board with no summary was pressed: asks for one for the board after your line `head`. Resolves true when it started (the summary
   * then comes as a decoration), false when it did not; a rejection counts as false. Only a press calls it.
   */
  boardAsk?(head: string, state: ChatState): Promise<boolean>;
}

interface Placed {
  plugin: string;
  element: HTMLElement;
  /** The column this element made for a message that had none (taken away again with it). */
  made?: HTMLElement;
  decoration: DecorationView;
  revealed: Set<string>;
  folded: Set<HTMLElement>;
  /** The element is hidden by the page because it is a board summary whose board shows its own rows (or has no summary yet). */
  hid?: boolean;
}

/** Your line before these lines: the last user message above the first of them (null: none loaded). */
function headOf(fold: readonly string[], state: ChatState): string | null {
  const first = state.messages.findIndex((message) => fold.includes(message.id));
  for (let i = first - 1; i >= 0; i--) if (state.messages[i]!.role === "user") return state.messages[i]!.id;
  return null;
}

/** Is the newest board the one these lines are in: none of your lines comes after the last of them. */
function inNewestBoard(fold: readonly string[], state: ChatState): boolean {
  const last = state.messages.reduce((found, message, index) => (fold.includes(message.id) ? index : found), -1);
  return last >= 0 && !state.messages.slice(last + 1).some((message) => message.role === "user");
}

/**
 * The column a message's words and what goes under them share (`.bot-column`, `.speaker-column`): a message with nothing under its words
 * has none, so one is made around its bubble (and given back when its decoration goes: `Placed.made`).
 */
function columnOf(row: HTMLElement, placed: Placed): HTMLElement {
  const column = row.querySelector<HTMLElement>(":scope > .bot-column, :scope > .speaker-column");
  if (column) return column;
  if (placed.made?.isConnected && row.contains(placed.made)) return placed.made;
  const bubble = row.querySelector<HTMLElement>(":scope > .bubble");
  const made = document.createElement("div");
  made.className = "bot-column";
  if (bubble) { bubble.replaceWith(made); made.append(bubble); } else row.append(made);
  placed.made = made;
  return made;
}

export class DecorationLayer {
  private readonly renderers = new Map<string, DecorationRenderer>();
  private readonly placed = new Map<string, Placed>();
  private last: { state: ChatState; row: (id: string) => HTMLElement | null } | null = null;
  private drawing = false;

  /** `guard` runs a plugin's code, reporting (and unloading) the plugin if it throws. */
  constructor(private readonly guard: <T>(plugin: string, run: () => T) => T | undefined = (_plugin, run) => run()) {}

  /** A plugin's renderer for its own decorations (one per plugin). */
  register(plugin: string, renderer: DecorationRenderer): Dispose {
    this.renderers.set(plugin, renderer);
    this.redraw();
    return () => {
      if (this.renderers.get(plugin) !== renderer) return;
      this.renderers.delete(plugin);
      for (const [id, placed] of this.placed) if (placed.plugin === plugin) this.remove(id, false);
    };
  }

  /** Puts every decoration of `state` in place; `row` finds a message's drawn row. */
  update(state: ChatState, row: (id: string) => HTMLElement | null): void {
    this.last = { state, row };
    if (this.drawing) return;
    this.drawing = true;
    try {
      const wanted = new Map<string, DecorationView>();
      for (const decoration of state.subagent ? [] : state.decorations ?? []) {
        if (this.renderers.has(decoration.plugin)) wanted.set(`${state.botID}\u0000${decoration.plugin}\u0000${decoration.key}`, decoration);
      }
      // Gone ones first: a line one folded may be folded by the next.
      for (const id of [...this.placed.keys()]) if (!wanted.has(id)) this.remove(id);
      for (const [id, decoration] of wanted) if (!this.place(id, decoration, state, row)) this.remove(id);
      const context = this.context(state, row);
      for (const [plugin, renderer] of [...this.renderers]) if (renderer.update) this.guard(plugin, () => renderer.update!(context));
    } finally {
      this.drawing = false;
    }
  }

  /** Draws again from the last state (a renderer asked, or one was registered). */
  redraw(): void {
    if (this.last) this.update(this.last.state, this.last.row);
  }

  /**
   * A board's switch with no summary was pressed (turns.ts `watchBoards`): every renderer that can is asked to make one for the board after your
   * line `head`. True when one started it. Never throws: a renderer that throws or rejects counts as not started.
   */
  ask(head: string): Promise<boolean> {
    const state = this.last?.state;
    if (!state) return Promise.resolve(false);
    const asks = [...this.renderers].filter(([, renderer]) => renderer.boardAsk).map(([plugin, renderer]) =>
      Promise.resolve(this.guard(plugin, () => renderer.boardAsk!(head, state))).then((started) => started === true, () => false));
    return Promise.all(asks).then((started) => started.some(Boolean));
  }

  /** Whether any renderer can make a board's summary (`boardAsk`): with none (Chat summaries turned off), a board with no summary has no switch. */
  canAsk(): boolean {
    for (const renderer of this.renderers.values()) if (renderer.boardAsk) return true;
    return false;
  }

  /** The decoration whose element holds `element`, if any (a task's "Jump to chat" looks for it). */
  static holder(element: Element): HTMLElement | null {
    return element.closest<HTMLElement>(".decoration-extra");
  }

  private place(id: string, decoration: DecorationView, state: ChatState, row: (id: string) => HTMLElement | null): boolean {
    // The card goes before the first of its lines as they stand in the page, whatever order they are listed in.
    const rows = decoration.fold?.length ? decoration.fold.map(row).filter((found): found is HTMLElement => !!found)
      .sort((a, b) => (a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)) : [];
    const anchor = !decoration.fold?.length && decoration.after ? row(decoration.after) : null;
    const under = !rows.length && !anchor && decoration.under ? row(decoration.under) : null;
    if (!rows.length && !anchor && !under) return false;
    let placed = this.placed.get(id);
    if (!placed) {
      const element = document.createElement("div");
      element.className = "decoration-extra";
      element.dataset.plugin = decoration.plugin;
      element.dataset.key = decoration.key;
      placed = { plugin: decoration.plugin, element, decoration, revealed: new Set(), folded: new Set() };
      this.placed.set(id, placed);
    }
    placed.decoration = decoration;
    const now = new Set(rows);
    const renderer = this.renderers.get(decoration.plugin)!;
    // The notes board's summary (board-summary.ts): a renderer that says so shows the summary or the board's own rows, never both. `summary`
    // undefined: not one (the lines fold behind it as always); false: not ready (the rows stay, the element is away); true: ready.
    const summary = rows.length && chatStyleOf(state.chatStyle) === "board" && !state.subagent && renderer.boardSummary
      ? this.guard(decoration.plugin, () => renderer.boardSummary!(decoration, state)) : undefined;
    // What the switch needs: your line before the board, and a summary not ready that is being written or failed. A press that asked for this
    // board's summary is answered here: a ready summary turns the board to it (even the newest, whose default is its rows).
    const head = summary === undefined ? null : headOf(decoration.fold ?? [], state);
    const note = summary !== undefined && renderer.boardState ? this.guard(decoration.plugin, () => renderer.boardState!(decoration, state)) : undefined;
    // A ready summary answers it: one with no status, or a stale one that is not the summary the press was to replace (settleAsk). The old one of a
    // board being summarized again (`loading`, `failed`) does not: the new one does.
    if (settleAsk(head, summary === true ? note ?? "ready" : note, summary === true ? id : "")) setBoardMode(id, "summary");
    const mode = summary ? boardMode(id, inNewestBoard(decoration.fold ?? [], state)) : null;
    for (const folded of placed.folded) if (!now.has(folded)) folded.classList.remove("decoration-folded");
    for (const line of decoration.fold ?? []) {
      row(line)?.classList.toggle("decoration-folded", summary === undefined ? !placed.revealed.has(line) : mode === "summary");
    }
    placed.folded = now;
    const hide = summary === undefined ? false : mode !== "summary";
    if (!!placed.hid !== hide) { placed.element.hidden = hide; placed.hid = hide; }
    const { dataset } = placed.element;
    if (mode) {
      if (dataset.boardMode !== mode) dataset.boardMode = mode;
      if (dataset.boardKey !== id) dataset.boardKey = id;
    } else if (dataset.boardMode !== undefined) { delete dataset.boardMode; delete dataset.boardKey; }
    if (note) {
      if (dataset.boardStatus !== note.status) dataset.boardStatus = note.status;
      if (dataset.boardRun !== String(note.run)) dataset.boardRun = String(note.run);
    } else if (dataset.boardStatus !== undefined) { delete dataset.boardStatus; delete dataset.boardRun; }
    const { element } = placed;
    if (rows.length) { if (prevRow(rows[0]) !== element) rows[0].before(element); }
    else if (anchor) { if (nextRow(anchor) !== element) anchor.after(element); }
    else {
      const column = columnOf(under!, placed);
      if (column.lastElementChild !== element) column.append(element);
    }
    const context: PlacedContext = {
      ...this.context(state, row),
      reveal: (message) => this.reveal(id, message),
      revealed: (message) => this.placed.get(id)?.revealed.has(message) ?? false,
    };
    this.guard(decoration.plugin, () => renderer.draw(element, decoration, context));
    return true;
  }

  private remove(id: string, tell = true): void {
    const placed = this.placed.get(id);
    if (!placed) return;
    this.placed.delete(id);
    for (const row of placed.folded) row.classList.remove("decoration-folded");
    placed.element.remove();
    // A column made for it goes (the words stay where they were): the message looks as it did before.
    if (placed.made?.isConnected && placed.made.children.length === 1) placed.made.replaceWith(placed.made.firstElementChild!);
    const renderer = this.renderers.get(placed.plugin);
    if (tell && renderer?.removed) this.guard(placed.plugin, () => renderer.removed!(placed.decoration));
  }

  private context(state: ChatState, row: (id: string) => HTMLElement | null): DecorationContext {
    return {
      state,
      // Draws run on every update of the chat: asking for an unmounted row there would mount the
      // window around it each time and pull the chat away from where it is read.
      row: (id) => row(id),
      find: (id) => row(id) ?? findMessageRow(id),
      redraw: () => queueMicrotask(() => this.redraw()),
      openTask: () => {},
    };
  }

  /** A folded message shown in place: the decoration keeps it shown until it goes away. */
  private reveal(id: string, message: string): void {
    const placed = this.placed.get(id);
    if (!placed?.decoration.fold?.includes(message)) return;
    // The summary of a board: showing a line of its sources is showing the board as it is (the switch says so, and goes back to the summary).
    if (placed.element.dataset.boardMode) setBoardMode(id, "original"); else placed.revealed.add(message);
    const row = this.last?.row(message) ?? findMessageRow(message);
    // (A person clicked to show it: mounting the window around it is wanted here.)
    this.redraw();
    // The page sorts the boards again (the switch says the board is shown as it is).
    if (placed.element.dataset.boardMode) placed.element.dispatchEvent(new CustomEvent(BOARD_MODE_EVENT, { bubbles: true }));
    if (!row) return;
    row.classList.remove("decoration-folded");
    row.classList.add("source-live-flash");
    row.scrollIntoView?.({ block: "center" });
    const focus = row.querySelector<HTMLElement>("button:not([disabled]),iframe,input,textarea") ?? row;
    if (!focus.hasAttribute("tabindex")) focus.setAttribute("tabindex", "-1");
    focus.focus({ preventScroll: true });
    setTimeout(() => row.classList.remove("source-live-flash"), 2000);
  }
}
