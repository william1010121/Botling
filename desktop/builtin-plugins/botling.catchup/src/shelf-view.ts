// The card shelf as drawn under a summary's bullets (rules: shelf.ts). One element that lives as long as the
// summary's card: its tiles are kept between updates, so a drawn component (a frame) is not built again unless
// what it shows changed. A tile is a snapshot of the card as it was posted: the stored data, never a run.
import type { PlacedContext } from "../../../../Web/src/decorations";
import type { ChatState, ComponentInfo } from "../../../../Web/src/types";
import { escapeHTML } from "../../../../Web/src/util";
import { page } from "./page";
import {
  SHELF_MAX_TILES, collectShelfCards, currentAction, isStale, jumpTarget, orderShelf, postedLabel, shelfSlice, tileMode, type ShelfCard, type TileMode,
} from "./shelf";
import type { CatchUpView } from "./types";
import { sourceAuthor, sourceHead } from "./viewer";
import { language, t } from "./words";

/** The width a scaled card is laid out at before it is shrunk into its tile (the chat's own column is about this wide). */
export const SHELF_SCALED_BASE_PX = 640;
/** How much of a saved card's text a tile shows when the page cannot draw its component. */
const SAVED_TEXT_LIMIT = 400;

const jumpIcon = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>`;

interface Tile { element: HTMLElement; drawn: string; observer: ResizeObserver | null }

export class CatchUpShelf {
  readonly element: HTMLElement = document.createElement("section");
  private readonly head = document.createElement("div");
  private readonly grid = document.createElement("div");
  private readonly foot = document.createElement("div");
  private readonly tiles = new Map<string, Tile>();
  private cards = new Map<string, ShelfCard>();
  private expanded = false;
  /** Tiles opened in place (the whole card at the chat's size) and command cards drawn live ("See current"). */
  private readonly open = new Set<string>();
  private readonly live = new Set<string>();
  private last: { view: CatchUpView; context: PlacedContext; now: number } | null = null;
  private headDrawn = "";
  private footDrawn = "";

  constructor() {
    this.element.className = "catchup-shelf";
    this.element.hidden = true;
    this.head.className = "shelf-head";
    this.grid.className = "shelf-grid";
    this.foot.className = "shelf-foot";
    this.element.append(this.head, this.grid, this.foot);
    this.element.addEventListener("click", (event) => this.clicked(event));
  }

  /** Draws the shelf for the cards `view` covers, as the chat stands in `context` at `now`. */
  update(view: CatchUpView, context: PlacedContext, now = Date.now()): void {
    this.last = { view, context, now };
    const state = context.state;
    const all = orderShelf(collectShelfCards(view, state.messages, view.postedAt));
    this.cards = new Map(all.map((card) => [card.id, card]));
    this.element.hidden = all.length === 0;
    if (!all.length) { this.clear(); return; }
    const { shown, more } = shelfSlice(all, this.expanded);

    const wanted = new Set(shown.map((card) => card.id));
    for (const [id, tile] of this.tiles) if (!wanted.has(id)) { tile.observer?.disconnect(); tile.element.remove(); this.tiles.delete(id); }
    shown.forEach((card, index) => {
      const element = this.tile(card, state, now);
      if (this.grid.children[index] !== element) this.grid.insertBefore(element, this.grid.children[index] ?? null);
    });
    while (this.grid.children.length > shown.length) this.grid.lastElementChild!.remove();

    const head = `<span class="shelf-count">${escapeHTML(t("shelf.count", { n: all.length }))}</span>`;
    if (head !== this.headDrawn) { this.headDrawn = head; this.head.innerHTML = head; }
    const foot = more > 0 ? `<button type="button" class="shelf-more" data-shelf="more">${escapeHTML(t("shelf.more", { n: more }))}</button>`
      : this.expanded && all.length > SHELF_MAX_TILES ? `<button type="button" class="shelf-more" data-shelf="more">${escapeHTML(t("shelf.fewer"))}</button>` : "";
    if (foot !== this.footDrawn) { this.footDrawn = foot; this.foot.innerHTML = foot; }
  }

  /** The summary went away. */
  clear(): void {
    for (const tile of this.tiles.values()) tile.observer?.disconnect();
    this.tiles.clear(); this.cards.clear(); this.open.clear(); this.live.clear();
    this.grid.replaceChildren();
    this.head.replaceChildren(); this.foot.replaceChildren();
    this.headDrawn = ""; this.footDrawn = ""; this.expanded = false; this.last = null;
  }

  private redraw(): void {
    if (this.last) this.update(this.last.view, this.last.context, this.last.now);
  }

  private tile(card: ShelfCard, state: ChatState, now: number): HTMLElement {
    const info = state.components?.[card.display.name];
    const message = state.messages.find((m) => m.id === card.messageId);
    const opened = this.open.has(card.id), live = this.live.has(card.id);
    const mode = tileMode(info);
    const stale = !live && isStale(card.postedAt, now);
    const who = message ? sourceAuthor(message) : "";
    const label = postedLabel(card.postedAt, now, language());
    const drawn = JSON.stringify([card.display, info?.template, info?.version, mode, opened, live, stale, card.needsDecision, who, label, message ? sourceHead(message) : ""]);
    const existing = this.tiles.get(card.id);
    if (existing && existing.drawn === drawn) return existing.element;
    existing?.observer?.disconnect();

    const element = existing?.element ?? document.createElement("div");
    element.className = ["shelf-tile", card.needsDecision ? "decision" : "", stale ? "stale" : "", opened ? "open" : "", live ? "live" : ""].filter(Boolean).join(" ");
    // Opened and live tiles show the whole card at the chat's size, and its own buttons must be pressable.
    const whole = opened || live;
    element.dataset.card = card.id;
    element.dataset.name = card.display.name;
    const view = whole ? "full" : mode.kind;
    const time = label ? `<time class="shelf-time${stale ? " stale" : ""}" title="${escapeHTML(t("shelf.snapshot", { time: label }))}">${escapeHTML(label)}</time>` : "";
    element.innerHTML =
      `<div class="shelf-preview" data-mode="${view}"><div class="shelf-stage"></div>`
      + `<button type="button" class="shelf-jump" data-shelf="jump" aria-label="${escapeHTML(t("shelf.jump"))}" title="${escapeHTML(t("shelf.jump"))}">${jumpIcon}</button></div>`
      + `<div class="shelf-title">${escapeHTML(card.display.name)}</div>`
      + `<div class="shelf-meta">${message ? `<span class="source-head-dot ${escapeHTML(sourceHead(message))}" aria-hidden="true"></span><span class="shelf-who">${escapeHTML(who)}</span>` : ""}${time}</div>`
      + (card.needsDecision || stale || whole
        ? `<div class="shelf-actions">${card.needsDecision ? `<span class="shelf-decision">${escapeHTML(t("shelf.decision"))}</span>` : ""}`
          + `${live ? `<span class="shelf-live">${escapeHTML(t("shelf.live"))}</span>` : ""}`
          + `${stale ? `<button type="button" class="shelf-current" data-shelf="current">${escapeHTML(t("shelf.current"))}</button>` : ""}`
          // A frame swallows the press, so a tile opened in place needs its own way back.
          + `${whole ? `<button type="button" class="shelf-fold" data-shelf="fold">${escapeHTML(t("shelf.fold"))}</button>` : ""}</div>` : "");
    const preview = element.querySelector<HTMLElement>(".shelf-preview")!;
    const stage = element.querySelector<HTMLElement>(".shelf-stage")!;
    stage.append(this.component(card, info, mode, opened, live));
    const observer = !whole && mode.kind === "scaled" ? this.fit(preview, stage) : null;
    this.tiles.set(card.id, { element, drawn, observer });
    return element;
  }

  /** The component as the page draws it (small size, the chat's size, or live), else the saved data. */
  private component(card: ShelfCard, info: ComponentInfo | undefined, mode: TileMode, opened: boolean, live: boolean): HTMLElement {
    const options = live ? { live: { messageId: card.messageId, index: card.index } } : !opened && mode.kind === "small" ? { size: mode.size } : undefined;
    let drawn: HTMLElement | null = null;
    try { drawn = page.component(card.display.name, info, card.display, `${card.messageId}/shelf-${card.index}${opened ? "-open" : ""}`, options); } catch { drawn = null; }
    if (drawn) return drawn;
    const saved = document.createElement("pre");
    saved.className = "shelf-saved";
    saved.textContent = card.display.data.length > SAVED_TEXT_LIMIT ? `${card.display.data.slice(0, SAVED_TEXT_LIMIT)}…` : card.display.data;
    return saved;
  }

  /** Shrinks the whole card (laid out `SHELF_SCALED_BASE_PX` wide) to the tile's width; follows the tile when it resizes. */
  private fit(preview: HTMLElement, stage: HTMLElement): ResizeObserver | null {
    const apply = () => { const width = preview.clientWidth; if (width > 0) stage.style.setProperty("--shelf-scale", String(Math.min(1, width / SHELF_SCALED_BASE_PX))); };
    apply();
    if (typeof ResizeObserver === "undefined") return null;
    const observer = new ResizeObserver(apply);
    observer.observe(preview);
    return observer;
  }

  private clicked(event: Event): void {
    const target = event.target as HTMLElement;
    const button = target.closest<HTMLElement>("[data-shelf]");
    const tile = target.closest<HTMLElement>(".shelf-tile");
    const card = tile ? this.cards.get(tile.dataset.card ?? "") : undefined;
    const context = this.last?.context;
    if (button?.dataset.shelf === "more") { this.expanded = !this.expanded; this.redraw(); return; }
    if (!card || !context) return;
    if (button?.dataset.shelf === "jump") { context.reveal(jumpTarget(card)); return; }
    if (button?.dataset.shelf === "current") {
      if (currentAction(card) === "refresh") { this.live.add(card.id); this.redraw(); } else context.reveal(jumpTarget(card));
      return;
    }
    if (button?.dataset.shelf === "fold") { this.open.delete(card.id); this.live.delete(card.id); this.redraw(); return; }
    // The card's own buttons (↻, Allow) are theirs. Anywhere else on the picture, or on its name: the tile opens in place, and folds back on a second press.
    if (target.closest(".command-card button, .command-card a")) return;
    if (target.closest(".shelf-preview, .shelf-title")) {
      if (!this.open.delete(card.id)) this.open.add(card.id);
      this.redraw();
    }
  }
}
