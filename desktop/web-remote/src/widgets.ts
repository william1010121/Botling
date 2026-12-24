// The components the open bot has pinned on the computer (docs/remote-v1.md "Pinned widgets"): a layer over the chat,
// look and refresh only. The chat under it stays as it was (its scroll, its draft).
//
// A component's template is someone's HTML and script, so it is drawn as a chart is (render-card.ts): in a sandboxed
// frame (`allow-scripts` only, an opaque origin) that loads the relay's card.html and is sent the whole document, built
// with the same `componentPage` the computer uses. From a frame only its readiness, its height and its `live` are
// taken; nothing it says reaches the host (`runDetail` is refused, the rest dropped).
//
// Nothing here is kept: lists and contents live in this page's memory. A refresh is never queued (client.ts treats it as
// an action), and contents are asked for one piece at a time.
import { chatSize, componentPage } from "../../../Web/src/component-page";
import type { ComponentInfo, PinSize } from "../../../Web/src/types";
import type { RemoteAllowTarget, RemoteWidget, RemoteWidgetPart, RemoteWidgetRefresh, RemoteWidgets } from "../../src/remote/wire";
import { allowButton, ALLOW_WORDS } from "./allow";
import type { CallResult } from "./client";
import { h, svg } from "./dom";
import { schemeRule, themedQueries } from "./render-card";
import type { ThemeChoice } from "./store";

export interface WidgetsDeps {
  call<T>(hostId: string, op: "widgets.read" | "widgets.part" | "widgets.refresh", args: unknown): Promise<CallResult<T>>;
  live(hostId: string): boolean;
  theme(): ThemeChoice;
  /** Opens the sheet that allows a waiting component's command; absent (or `canAllow` false): only on the computer. */
  allow?(hostId: string, target: RemoteAllowTarget, allowed: () => void): void;
  canAllow?(hostId: string): boolean;
  /** Gzipped bytes back to text (tests give their own). */
  inflate?: (bytes: Uint8Array) => Promise<string>;
}

const START_HEIGHT = 200;
/** A frame is as tall as its component says, up to this (px); a taller one is scrolled inside its frame. */
export const MAX_HEIGHT = 4096;
/** The component page does not scroll (`componentPage`): only a frame at the cap does, or the rest could not be read. */
const SCROLLS_AT_CAP = `<style>@media (min-height:${MAX_HEIGHT}px){html,body{overflow-y:auto!important}}</style>`;
/** Contents (templates and data) kept in memory, newest last. */
const KEEP = 40;
/** The most a content's gzipped pieces add up to. */
const MAX_ZIPPED = 2 * 1024 * 1024;
/** After a refresh the list is read again at these times (ms): a change notice may not come. */
const AGAIN = [2_000, 5_000, 10_000];

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
export const WIDGET_WORDS = zh ? {
  title: "釘選的組件", chat: "回到聊天", refresh: "重新整理", at: (time: string) => `更新於 ${time}`, loading: "讀取中…", running: "更新中…",
  approve: "要先在電腦上允許", failed: "上次更新失敗", gone: "元件已經不在了", large: "太大了，請在電腦上看", unread: "讀不到，稍後再試",
  offline: "離線中：無法重新整理", away: "連上後顯示", soon: "剛更新過，稍等一下", busy: "正在更新別的組件", notRun: "電腦沒有執行", empty: "沒有釘選的組件",
  unsure: "沒收到回覆，可能已經執行", cut: "其餘的請在電腦上看", foot: "組件裡的操作請用電腦",
} : {
  title: "Pinned widgets", chat: "Back to chat", refresh: "Refresh", at: (time: string) => `Updated ${time}`, loading: "Loading…", running: "Updating…",
  approve: "Allow it on the computer first", failed: "The last update failed", gone: "This component is gone", large: "Too large: see it on the computer", unread: "Could not load it; try again later",
  offline: "Offline: cannot refresh", away: "Shown once connected", soon: "Just updated; wait a moment", busy: "Another refresh is under way", notRun: "The computer did not run it", empty: "No pinned widgets",
  unsure: "No answer; it may have run", cut: "See the rest on the computer", foot: "Use the computer for a widget's buttons",
};

export const WIDGETS_ICON = "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z";
export const CHAT_ICON = "M4 5h16v11h-9l-5 4v-4H4z";
const REFRESH_ICON = "M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5";

/** A template that has a look for light and one for dark. */
const BOTH_LOOKS = /light-dark\(|prefers-color-scheme|color-scheme\s*:\s*(?:only\s+)?(?:light\s+dark|dark\s+light)/i;

/**
 * A component's document for this page. A theme the user chose (not "system") is written into its media queries, which
 * its styles and its own `matchMedia` calls both go by. The data is escaped so that rewrite never changes it. A template
 * with looks for light and dark also gets the page's color-scheme (`schemeRule`); one with a single look keeps the
 * scheme it is drawn for (the component page's dark, with light text, when it says nothing).
 */
export function widgetPage(template: string, data: string, theme: ThemeChoice, size: PinSize = "2x2", surface: "pinned" | "chat" = "pinned"): string {
  const kept = data.replaceAll("prefers-color-scheme", "\\u0070refers-color-scheme");
  const page = themedQueries(componentPage(template, kept, {}, size, surface, false, false, false, false), theme);
  const looks = BOTH_LOOKS.test(template) ? `<style>${schemeRule(theme)}</style>` : "";
  return page.replace("<style>", () => `${SCROLLS_AT_CAP}${looks}<style>`);
}

async function gunzip(bytes: Uint8Array): Promise<string> {
  return new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

interface Card {
  el: HTMLElement;
  name: HTMLElement;
  chip: HTMLElement;
  time: HTMLElement;
  button: HTMLButtonElement;
  note: HTMLElement;
  /** The Allow button, while its command waits. */
  ask: HTMLElement;
  body: HTMLElement;
  item: RemoteWidget;
  frame: HTMLIFrameElement | null;
  /** The document its frame is sent, and the template and data hashes it was built from. */
  doc: string;
  drawn: { template: string; data: string } | null;
  live: boolean;
  /** What the last tap on its refresh came to. */
  said: string | null;
  unread: boolean;
}

export class WidgetsPanel {
  readonly el: HTMLElement;
  private readonly strip = h("p", { class: "widgets-strip", role: "status" });
  private readonly list = h("div", { class: "widgets-list" });
  private readonly status = h("p", { class: "widgets-status" });
  private at: { hostId: string; botId: string } | null = null;
  /** Counts openings and closings: an answer for an earlier one is dropped. */
  private turn = 0;
  private reading = false;
  private again = false;
  private readonly cards = new Map<string, Card>();
  private readonly lists = new Map<string, RemoteWidgets>();
  private readonly contents = new Map<string, string>();
  /** Widgets a refresh was asked for, with what each showed then. */
  private readonly asked = new Map<string, string>();
  private readonly timers: Array<ReturnType<typeof setTimeout>> = [];
  private wasLive = false;

  constructor(private readonly deps: WidgetsDeps) {
    this.list.append(h("p", { class: "widgets-foot" }, WIDGET_WORDS.foot));
    this.el = h("section", { class: "widgets", "aria-label": WIDGET_WORDS.title }, this.strip, this.status, this.list);
    this.el.hidden = true;
    window.addEventListener("message", (event) => this.onMessage(event));
  }

  get open(): boolean { return this.at !== null; }

  /** Whether it shows this bot of this host. */
  of(hostId: string, botId: string): boolean { return this.at?.hostId === hostId && this.at.botId === botId; }

  /** Opens for one bot: its list is read, then what the computer would refresh on showing it is asked for. */
  show(hostId: string, botId: string): void {
    this.hide();
    this.at = { hostId, botId };
    this.el.hidden = false;
    this.el.scrollTop = 0;
    this.wasLive = this.deps.live(hostId);
    const kept = this.lists.get(`${hostId}/${botId}`);
    if (kept) this.draw(kept);
    this.update();
    const turn = this.turn;
    void this.read().then(() => { if (turn === this.turn) return this.refresh(); });
  }

  hide(): void {
    this.turn++;
    this.at = null;
    this.reading = this.again = false;
    this.el.hidden = true;
    for (const card of this.cards.values()) card.el.remove();
    this.cards.clear();
    this.asked.clear();
    for (const timer of this.timers.splice(0)) clearTimeout(timer);
  }

  /** The host's connection may have changed. */
  update(): void {
    if (!this.at) return;
    const live = this.deps.live(this.at.hostId);
    const back = live && !this.wasLive;
    this.wasLive = live;
    this.strip.hidden = live;
    this.strip.textContent = WIDGET_WORDS.offline;
    const words = this.cards.size ? "" : !live ? WIDGET_WORDS.away : this.lists.has(`${this.at.hostId}/${this.at.botId}`) ? WIDGET_WORDS.empty : WIDGET_WORDS.loading;
    this.status.textContent = words;
    this.status.hidden = !words;
    for (const card of this.cards.values()) this.paint(card);
    if (back) void this.read();
  }

  /** Something of this bot changed on the host. */
  changed(): void { void this.read(); }

  /** The size the computer draws an opened pin of this component at. */
  private sizeOf(item: RemoteWidget): PinSize {
    return chatSize({ sizes: item.sizes } as ComponentInfo);
  }

  /** The user chose another theme: each widget is drawn again in a new frame. */
  retheme(): void {
    for (const card of this.cards.values()) {
      if (!card.drawn) continue;
      const template = this.contents.get(card.drawn.template), data = this.contents.get(card.drawn.data);
      if (template !== undefined && data !== undefined) this.frameFor(card, widgetPage(template, data, this.deps.theme(), this.sizeOf(card.item)));
    }
  }

  private async read(): Promise<void> {
    const at = this.at;
    if (!at || !this.deps.live(at.hostId)) return;
    if (this.reading) { this.again = true; return; }
    this.reading = true;
    const turn = this.turn;
    try {
      // A widget that changes as it is being read is read again, a few times at most.
      for (let round = 0; round < 4; round++) {
        this.again = false;
        const answer = await this.deps.call<RemoteWidgets>(at.hostId, "widgets.read", { botId: at.botId });
        if (turn !== this.turn) return;
        if (!answer.ok) {
          if (answer.error.code === "not_found") { this.lists.delete(`${at.hostId}/${at.botId}`); this.draw({ botId: at.botId, items: [] }); }
          else if (!this.cards.size) { this.status.textContent = WIDGET_WORDS.unread; this.status.hidden = false; }
          return;
        }
        if (answer.result.botId !== at.botId) return;
        this.lists.set(`${at.hostId}/${at.botId}`, answer.result);
        this.draw(answer.result);
        this.update();
        await this.fill(at, turn);
        if (turn !== this.turn || !this.again) return;
      }
    } finally {
      if (turn === this.turn) this.reading = false;
    }
  }

  /** Each card's template and data, one piece at a time, then its frame. */
  private async fill(at: { hostId: string; botId: string }, turn: number): Promise<void> {
    for (const card of [...this.cards.values()]) {
      const { id, template, data } = card.item;
      if (!template || !data || (card.drawn?.template === template && card.drawn.data === data)) continue;
      const page = await this.content(at, turn, id, "template", template);
      if (turn !== this.turn) return;
      const values = page === null ? null : await this.content(at, turn, id, "data", data);
      if (turn !== this.turn) return;
      card.unread = page === null || values === null;
      if (page !== null && values !== null) {
        const doc = widgetPage(page, values, this.deps.theme(), this.sizeOf(card.item));
        // Only its data changed and it takes new data: the frame stays.
        if (card.frame && card.live && card.drawn?.template === template) {
          card.doc = doc;
          card.frame.contentWindow?.postMessage({ ccbData: values }, "*");
        } else this.frameFor(card, doc);
        card.drawn = { template, data };
      }
      this.paint(card);
    }
  }

  private async content(at: { hostId: string; botId: string }, turn: number, id: string, part: "template" | "data", hash: string): Promise<string | null> {
    const held = this.contents.get(hash);
    if (held !== undefined) return held;
    const pieces: Uint8Array[] = [];
    let offset = 0, total = 1;
    while (offset < total) {
      const answer = await this.deps.call<RemoteWidgetPart>(at.hostId, "widgets.part", { botId: at.botId, id, part, hash, offset });
      if (turn !== this.turn) return null;
      if (!answer.ok) {
        if (answer.error.code === "changed") this.again = true;
        return null;
      }
      const piece = answer.result;
      const bytes = Uint8Array.from(atob(piece.data), (char) => char.charCodeAt(0));
      if (piece.hash !== hash || piece.offset !== offset || !bytes.length || piece.total > MAX_ZIPPED) return null;
      pieces.push(bytes);
      offset += bytes.length;
      total = piece.total;
    }
    const whole = new Uint8Array(offset);
    let end = 0;
    for (const piece of pieces) { whole.set(piece, end); end += piece.length; }
    let text: string;
    try { text = await (this.deps.inflate ?? gunzip)(whole); } catch { return null; }
    this.contents.set(hash, text);
    while (this.contents.size > KEEP) this.contents.delete(this.contents.keys().next().value!);
    return text;
  }

  /** The cards of a list, made or kept. A card never moves in the page (a moved frame loads again): CSS orders them. */
  private draw(list: RemoteWidgets): void {
    const ids = new Set(list.items.map((item) => item.id));
    for (const [id, card] of this.cards) if (!ids.has(id)) { card.el.remove(); this.cards.delete(id); this.asked.delete(id); }
    list.items.forEach((item, index) => {
      let card = this.cards.get(item.id);
      if (!card) {
        card = this.make(item);
        this.cards.set(item.id, card);
        this.list.append(card.el);
      }
      const before = this.asked.get(item.id);
      // What was said of the last tap goes once the widget shows something else.
      if (card.said === WIDGET_WORDS.unsure && shownOf(card.item) !== shownOf(item)) card.said = null;
      card.item = item;
      if (before !== undefined && before !== shownOf(item)) this.asked.delete(item.id);
      if (item.gone || item.large) { card.frame = null; card.drawn = null; card.body.replaceChildren(); }
      card.el.style.order = String(index);
      this.paint(card);
    });
    this.list.querySelector(".widgets-cut")?.remove();
    if (list.cut) this.list.append(h("p", { class: "widgets-foot widgets-cut" }, WIDGET_WORDS.cut));
    this.list.hidden = !list.items.length;
    this.status.hidden = list.items.length > 0;
  }

  private make(item: RemoteWidget): Card {
    const name = h("span", { class: "widget-name" });
    const chip = h("span", { class: "widget-chip" });
    const time = h("span", { class: "widget-time" });
    const button = h("button", { class: "widget-refresh", title: WIDGET_WORDS.refresh, "aria-label": WIDGET_WORDS.refresh, onclick: () => { void this.refresh(item.id); } }, svg(REFRESH_ICON, WIDGET_WORDS.refresh));
    const note = h("p", { class: "widget-note", role: "status" });
    const body = h("div", { class: "widget-body" });
    const ask = h("div", { class: "widget-allow" });
    ask.hidden = true;
    const el = h("article", { class: "widget" }, h("header", { class: "widget-head" }, name, chip, h("span", { class: "spacer" }), time, button), note, ask, body);
    el.dataset.widget = item.id;
    return { el, name, chip, time, button, note, ask, body, item, frame: null, doc: "", drawn: null, live: false, said: null, unread: false };
  }

  private paint(card: Card): void {
    const { item } = card;
    const live = this.at !== null && this.deps.live(this.at.hostId);
    const busy = this.asked.has(item.id) || item.state === "running";
    card.name.textContent = item.name;
    // The board's own word for a pin that never ran, in the page's language.
    card.chip.textContent = item.chip?.text === "Allow?" ? ALLOW_WORDS.chip : item.chip?.text ?? "";
    card.chip.className = `widget-chip ${item.chip?.tone ?? "neutral"}`;
    card.chip.hidden = !item.chip?.text;
    card.time.textContent = item.ranAt ? WIDGET_WORDS.at(item.ranAt) : "";
    // Waiting to be allowed is what there is to say: not a refresh's words, and there is nothing to refresh.
    const waits = item.state === "approve" && !this.asked.has(item.id) && !item.gone && !item.large;
    const canAllow = this.at !== null && !!this.deps.allow && !!this.deps.canAllow?.(this.at.hostId);
    card.button.hidden = !item.refreshable || (waits && canAllow);
    card.button.disabled = !live || busy;
    card.button.classList.toggle("spinning", busy && live);
    const note = item.gone ? WIDGET_WORDS.gone : item.large ? WIDGET_WORDS.large : waits ? canAllow ? ALLOW_WORDS.waits : WIDGET_WORDS.approve : card.said
      ?? (card.unread ? WIDGET_WORDS.unread : busy ? WIDGET_WORDS.running : item.state === "failed" ? WIDGET_WORDS.failed
        : !card.frame ? WIDGET_WORDS.loading : "");
    card.ask.hidden = !(waits && canAllow);
    // Built only when it changes: a button replaced by every redraw would lose a tap.
    const asking = card.ask.hidden ? "" : String(!live);
    if (card.ask.dataset.asking !== asking) {
      card.ask.dataset.asking = asking;
      card.ask.replaceChildren(...(card.ask.hidden ? [] : [allowButton(() => this.askAllow(item.id), !live)]));
    }
    card.note.textContent = note;
    card.note.hidden = !note;
    card.note.classList.toggle("bad", note === WIDGET_WORDS.failed);
    // One that waits for the computer's OK with no data yet says so, without an empty frame under it.
    card.body.hidden = !card.frame || (item.state === "approve" && card.drawn !== null && this.contents.get(card.drawn.data) === "null");
  }

  private askAllow(id: string): void {
    const at = this.at;
    if (!at) return;
    const turn = this.turn;
    this.deps.allow?.(at.hostId, { botId: at.botId, pin: id }, () => {
      if (turn !== this.turn) return;
      const card = this.cards.get(id);
      if (!card) return;
      // Allowed: the computer runs it (asked again here in case it was allowed on the computer and not run since).
      void this.refresh(id);
    });
  }

  /** ↻ on one widget (`id`), or what opening asks: run again what the computer already allowed. */
  private async refresh(id?: string): Promise<void> {
    const at = this.at;
    // Offline nothing is sent, and nothing waits to be.
    if (!at || !this.deps.live(at.hostId)) return;
    const turn = this.turn;
    const mark = (ids: readonly string[]) => {
      for (const one of ids) {
        const card = this.cards.get(one);
        if (!card) continue;
        card.said = null;
        this.asked.set(one, shownOf(card.item));
        this.paint(card);
      }
    };
    const say = (ids: readonly string[], words: string | null) => {
      for (const one of ids) {
        const card = this.cards.get(one);
        this.asked.delete(one);
        if (card) { card.said = words; this.paint(card); }
      }
    };
    if (id !== undefined) mark([id]);
    const answer = await this.deps.call<RemoteWidgetRefresh>(at.hostId, "widgets.refresh", { botId: at.botId, ...(id === undefined ? {} : { id }) });
    if (turn !== this.turn) return;
    // Sent, with no answer (from the computer, or from botlingd to it): it may have run.
    if (answer.ok ? answer.result.state === "unconfirmed" : answer.error.code === "unconfirmed") {
      if (id !== undefined) say([id], WIDGET_WORDS.unsure);
      this.readAgain(turn);
      return;
    }
    if (!answer.ok) {
      // On opening, a refusal is not worth a word: what is shown is what there is.
      if (id !== undefined) say([id], answer.error.code === "too_soon" ? WIDGET_WORDS.soon : answer.error.code === "busy" ? WIDGET_WORDS.busy
        : answer.error.code === "offline" || answer.error.code === "unavailable" ? WIDGET_WORDS.offline : WIDGET_WORDS.notRun);
      return;
    }
    const { state, ids } = answer.result;
    if (state === "started") {
      mark(ids);
      this.readAgain(turn);
    } else {
      // One that waits says it by its own state once read again (with Allow); this is for a list read before it waited.
      say(id === undefined ? ids : [id], state === "needs_approval" ? WIDGET_WORDS.approve : state === "not_run" ? WIDGET_WORDS.notRun : null);
      void this.read();
    }
  }

  private readAgain(turn: number): void {
    for (const timer of this.timers.splice(0)) clearTimeout(timer);
    for (const delay of AGAIN) {
      this.timers.push(setTimeout(() => {
        if (turn !== this.turn) return;
        void this.read().then(() => {
          // After the last one, what has not changed is taken as unchanged.
          if (turn !== this.turn || delay !== AGAIN.at(-1)) return;
          this.asked.clear();
          this.update();
        });
      }, delay));
    }
  }

  private frameFor(card: Card, doc: string): void {
    const frame = h("iframe", { sandbox: "allow-scripts", referrerpolicy: "no-referrer", title: card.item.name });
    // A new element each time: setting `src` again on one adds a history entry.
    frame.style.height = card.frame?.style.height || `${START_HEIGHT}px`;
    frame.src = "/card.html";
    card.frame = frame;
    card.doc = doc;
    card.live = false;
    card.body.replaceChildren(frame);
  }

  private onMessage(event: MessageEvent): void {
    if (!event.source || event.origin !== "null") return;
    const card = [...this.cards.values()].find((one) => one.frame && one.frame.contentWindow === event.source);
    if (!card?.frame) return;
    const data = event.data as { type?: unknown; ccb?: unknown; height?: unknown; id?: unknown } | null;
    const reply = (message: unknown) => card.frame!.contentWindow!.postMessage(message, "*");
    if (data?.type === "botling-card-ready") reply({ type: "botling-card", html: card.doc });
    else if (data?.ccb === "size" && typeof data.height === "number" && Number.isFinite(data.height) && data.height > 0) card.frame.style.height = `${Math.min(Math.ceil(data.height), MAX_HEIGHT)}px`;
    else if (data?.ccb === "live") card.live = true;
    // Its Detail command never runs from here; said, so the component does not wait for it.
    else if (data?.ccb === "runDetail" && typeof data.id === "number") reply({ ccbDetail: data.id, ok: false, error: WIDGET_WORDS.foot });
  }
}

/** What a refresh is expected to change. */
function shownOf(item: RemoteWidget): string {
  return `${item.data}/${item.ranAt}/${item.state}`;
}
