// The component cards of a line (`<show>`, docs/remote-v1.md "Component cards"): drawn in their place in the text with
// the computer's template, data and theme, in the same sandboxed frame as a pinned widget (widgets.ts). A card that
// cannot be drawn here says its name and why; it is never left out. Its pin button pins the component to the bot's
// widgets (`card.pin`: the computer decides what that means); a snapshot is told apart from the live pin it makes.
//
// A card is read only when it comes near the chat's scroll box, one card at a time per computer; templates and data are
// kept by hash, so cards of one component fetch its template once. Nothing is kept beyond this page. A pin is never queued: offline its button is off.
import type { ComponentInfo } from "../../../Web/src/types";
import { chatSize } from "../../../Web/src/component-page";
import type { RemoteAllowTarget, RemoteCard, RemoteCardPin, RemoteCardRef, RemoteWidgetPart } from "../../src/remote/wire";
import { allowButton, ALLOW_ICON, ALLOW_WORDS } from "./allow";
import { actionKey, type CallResult } from "./client";
import { h, svg } from "./dom";
import type { ThemeChoice } from "./store";
import { widgetPage } from "./widgets";

export interface ChatCardsDeps {
  call<T>(hostId: string, op: "card.read" | "card.part" | "card.pin", args: unknown): Promise<CallResult<T>>;
  live(hostId: string): boolean;
  /** The components pinned on this bot, as the open chat last said. */
  pinned(hostId: string, botId: string): ReadonlyArray<{ name: string; waits?: true; id?: string }>;
  /** Opens the sheet that allows a waiting component's command; absent (or `canAllow` false): only on the computer. */
  allow?(hostId: string, target: RemoteAllowTarget, allowed: () => void): void;
  canAllow?(hostId: string): boolean;
  theme(): ThemeChoice;
  /** A pin was made or taken off: the chat is read again, for the header's button. */
  changed(): void;
  openWidgets(): void;
  onResize(resize: () => void): void;
  inflate?: (bytes: Uint8Array) => Promise<string>;
}

/** Where a card is: `before` names the line after it, when it is an older one. */
export interface CardAt { hostId: string; botId: string; messageId: string; before: () => { before?: string } }

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
export const CARD_WORDS = zh ? {
  pin: "釘到這個 bot 的組件", pinLive: "釘即時版", pinLiveTitle: "釘選即時版：會自己更新，內容可能和這張快照不同", pinned: "已釘選，打開組件", live: "即時版", unpin: "取消釘選", more: "更多",
  waits: "等電腦允許指令後才會更新", differs: "即時版會自己更新，內容可能和快照不同", noCommand: "這個元件沒有指令，不能釘選", off: "電腦的 Board 沒開，不能釘選",
  loading: "讀取中…", away: "連上後顯示", unread: "讀不到這張卡", retry: "再試一次", gone: "元件已經不在了", large: "太大了，請在電腦上看", computer: "只能在電腦上看",
  approve: "要先在電腦上允許指令", running: "電腦正在更新…", failed: "上次更新失敗", empty: "要先在電腦上開啟一次", pictures: "圖片只能在電腦上看",
  notDone: "電腦沒有完成", unsure: "沒收到回覆，可能已經完成", buttons: "組件裡的操作請用電腦",
} : {
  pin: "Pin to this bot's widgets", pinLive: "Pin live", pinLiveTitle: "Pin the live version: it updates itself and may differ from this snapshot", pinned: "Pinned: open widgets", live: "Live", unpin: "Unpin", more: "More",
  waits: "Updates once the computer allows its command", differs: "The live one updates itself and may differ", noCommand: "This component has no command, so it cannot be pinned", off: "The computer's Board is off",
  loading: "Loading…", away: "Shown once connected", unread: "Could not load this card", retry: "Try again", gone: "This component is gone", large: "Too large: see it on the computer", computer: "Only on the computer",
  approve: "Allow its command on the computer first", running: "The computer is updating it…", failed: "The last update failed", empty: "Open it on the computer first", pictures: "Its pictures show only on the computer",
  notDone: "The computer did not do it", unsure: "No answer; it may be done", buttons: "Use the computer for a card's buttons",
};

const PIN = "M12 17v5M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.2v.8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.8a2 2 0 0 0-1.1-1.8l-1.8-.9a2 2 0 0 1-1.1-1.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z";
const UNPIN = `${PIN}M4 3l16 18`;
const LIVE = "M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5";
const MORE = "M5 12h.01M12 12h.01M19 12h.01";
const LAPTOP = "M4 6h16v10H4zM2 19h20";

const NEAR = "600px 0px";
const START_HEIGHT = 200;
const MAX_HEIGHT = 4096;
const MAX_ZIPPED = 2 * 1024 * 1024;
const KEEP = 24;
const BUSY_WAIT_MS = 500;
const BUSY_TRIES = 20;

interface Card {
  key: string;
  at: CardAt;
  ref: RemoteCardRef;
  el: HTMLElement;
  head: HTMLElement;
  note: HTMLElement;
  menu: HTMLElement;
  body: HTMLElement;
  info: RemoteCard | null;
  frame: HTMLIFrameElement | null;
  doc: string;
  /** Its template and data as read, for a theme change. */
  held: { template: string; data: string } | null;
  /** The ref's `rev` of what was last read (null: nothing yet). */
  read: string | null;
  /** What the head, menu and note were last built from. */
  painted: string;
  near: boolean;
  queued: boolean;
  failed: boolean;
  open: boolean;
  busy: boolean;
  /** What the last tap came to. */
  said: string | null;
  /** The pin state a tap made, until the chat says it too. */
  did: boolean | null;
}

async function gunzip(bytes: Uint8Array): Promise<string> {
  return new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

export class ChatCards {
  private readonly cards = new Map<string, Card>();
  /** One read at a time per computer. */
  private readonly reads = new Map<string, Promise<void>>();
  /** Templates and data by their hash, newest last. */
  private readonly contents = new Map<string, string>();
  private observer: IntersectionObserver | null | undefined;

  constructor(private readonly scroller: () => Element | null, private readonly deps: ChatCardsDeps) {
    window.addEventListener("message", (event) => this.onMessage(event));
  }

  /** A line's card: its element, or only its place when the line shows it already (dom.ts keeps the one there). */
  el(at: CardAt, ref: RemoteCardRef, shown: ReadonlySet<string>): HTMLElement {
    const key = `${at.hostId}/${at.botId}/${at.messageId}/${ref.index}`;
    let card = this.cards.get(key);
    if (card) {
      const changed = card.ref.rev !== ref.rev || card.ref.name !== ref.name;
      card.ref = ref;
      card.at = at;
      if (changed) { card.failed = false; this.want(card); }
    } else {
      card = this.make(key, at, ref);
      this.cards.set(key, card);
      this.watch(card);
    }
    this.paint(card);
    if (!shown.has(mark(ref))) return card.el;
    // The same tag as the card's element: dom.ts matches a kept child by tag and mark.
    const place = h("article", {});
    place.dataset.render = mark(ref);
    return place;
  }

  /** The chat's pins or the connection may have changed. */
  update(): void {
    // Only cards no longer in the page are dropped: one on screen keeps its reads and its frame's messages.
    for (const [key, card] of this.cards) {
      if (this.cards.size <= KEEP) break;
      if (card.el.isConnected) continue;
      this.observer?.unobserve(card.el);
      this.cards.delete(key);
    }
    for (const card of this.cards.values()) {
      if (!card.el.isConnected) continue;
      if (card.near && card.read !== card.ref.rev && !card.failed) this.want(card);
      this.paint(card);
    }
  }

  retheme(): void {
    for (const card of this.cards.values()) if (card.held) this.frameFor(card, widgetPage(card.held.template, card.held.data, this.deps.theme(), sizeOf(card.info!), "chat"));
  }

  private make(key: string, at: CardAt, ref: RemoteCardRef): Card {
    const head = h("header", { class: "widget-head card-head" });
    const note = h("p", { class: "widget-note", role: "status" });
    const menu = h("div", { class: "card-menu" });
    const body = h("div", { class: "widget-body" });
    const el = h("article", { class: "widget chat-card" }, head, menu, note, body);
    el.dataset.render = mark(ref);
    return { key, at, ref, el, head, note, menu, body, info: null, frame: null, doc: "", held: null, read: null, painted: "", near: false, queued: false, failed: false, open: false, busy: false, said: null, did: null };
  }

  private watch(card: Card): void {
    if (this.observer === undefined) {
      this.observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          this.observer!.unobserve(entry.target);
          const found = [...this.cards.values()].find((one) => one.el === entry.target);
          if (found) { found.near = true; this.want(found); }
        }
      }, { root: this.scroller(), rootMargin: NEAR });
    }
    if (this.observer) this.observer.observe(card.el);
    else { card.near = true; queueMicrotask(() => this.want(card)); }
  }

  /** Reads a card that came near, after those already waiting for its computer. */
  private want(card: Card): void {
    if (!card.near || card.queued || !this.deps.live(card.at.hostId)) return;
    card.queued = true;
    const host = card.at.hostId;
    const next = (this.reads.get(host) ?? Promise.resolve()).then(async () => {
      // Still queued while it is read: a redraw meanwhile asks no second read.
      const rev = card.ref.rev;
      if (card.el.isConnected && this.deps.live(host)) await this.load(card);
      card.queued = false;
      // It changed while it was read.
      if (card.ref.rev !== rev && !card.failed) this.want(card);
    }).catch(() => { card.queued = false; card.failed = true; this.paint(card); });
    this.reads.set(host, next);
  }

  private async ask<T>(card: Card, op: "card.read" | "card.part", more: Record<string, unknown> = {}): Promise<CallResult<T>> {
    for (let tries = 1; ; tries++) {
      const { hostId, botId, messageId, before } = card.at;
      const answer = await this.deps.call<T>(hostId, op, { botId, messageId, card: card.ref.index, ...before(), ...more });
      if (answer.ok || answer.error.code !== "busy" || tries >= BUSY_TRIES) return answer;
      await new Promise((resolve) => setTimeout(resolve, BUSY_WAIT_MS));
    }
  }

  /** A read that did not come through: offline it is asked again once back, else the card says so. */
  private unread(card: Card): void {
    card.failed = this.deps.live(card.at.hostId);
    this.paint(card);
  }

  private async load(card: Card): Promise<void> {
    const rev = card.ref.rev;
    const answer = await this.ask<RemoteCard>(card, "card.read");
    if (!answer.ok) { this.unread(card); return; }
    const info = answer.result;
    let held: Card["held"] = null;
    if (info.template && info.data) {
      const template = await this.content(card, "template", info.template);
      const data = template === null ? null : await this.content(card, "data", info.data);
      if (template === null || data === null) { this.unread(card); return; }
      held = { template, data };
    }
    card.read = rev;
    // Inside `onResize`: a card that grows keeps a chat at its end there.
    this.deps.onResize(() => this.show(card, info, held));
  }

  private show(card: Card, info: RemoteCard, held: Card["held"]): void {
    card.info = info;
    card.failed = false;
    const same = held !== null && card.held !== null && held.template === card.held.template && held.data === card.held.data;
    card.held = held;
    if (!held) { card.frame = null; card.body.replaceChildren(); }
    else if (!same) this.frameFor(card, widgetPage(held.template, held.data, this.deps.theme(), sizeOf(info), "chat"));
    this.paint(card);
  }

  private async content(card: Card, part: "template" | "data", hash: string): Promise<string | null> {
    const kept = this.contents.get(hash);
    if (kept !== undefined) return kept;
    const pieces: Uint8Array[] = [];
    let offset = 0, total = 1;
    while (offset < total) {
      const answer = await this.ask<RemoteWidgetPart>(card, "card.part", { part, hash, offset });
      if (!answer.ok) return null;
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

  private frameFor(card: Card, doc: string): void {
    const frame = h("iframe", { sandbox: "allow-scripts", referrerpolicy: "no-referrer", title: card.ref.name });
    frame.style.height = card.frame?.style.height || `${START_HEIGHT}px`;
    frame.src = "/card.html";
    card.frame = frame;
    card.doc = doc;
    card.body.replaceChildren(frame);
  }

  private paint(card: Card): void {
    const { info, ref } = card;
    const { hostId, botId } = card.at;
    const live = this.deps.live(hostId);
    const held = this.deps.pinned(hostId, botId).find((pin) => pin.name === ref.name);
    if (card.did !== null && card.did === !!held) card.did = null;
    const pinned = card.did ?? !!held;
    const snapshot = info?.pin === "live";
    // Built anew only on a change: a button replaced by every redraw of a running reply would lose a tap.
    const canAllow = !!this.deps.allow && !!this.deps.canAllow?.(hostId);
    const painted = JSON.stringify([ref.name, info, !!card.frame, pinned, !!held?.waits, held?.id, canAllow, live, card.busy, card.open, card.said, card.failed]);
    if (painted === card.painted) return;
    card.painted = painted;
    const icon = (path: string, label: string) => svg(path, label);
    const button = (cls: string, label: string, run: () => void, off: boolean, ...children: Array<Node | string>) =>
      h("button", { class: cls, title: label, "aria-label": label, disabled: off, onclick: run }, ...children);
    const tools: Node[] = [];
    if (info && pinned) {
      tools.push(button("card-pin on", CARD_WORDS.pinned, () => this.deps.openWidgets(), false, icon(PIN, CARD_WORDS.pinned), ...(snapshot ? [h("span", {}, CARD_WORDS.live)] : [])));
    } else if (info && (info.pin === "card" || info.pin === "live") && info.state !== "gone") {
      const label = snapshot ? CARD_WORDS.pinLiveTitle : CARD_WORDS.pin;
      tools.push(button("card-pin", label, () => { void this.pin(card, true); }, !live || card.busy, icon(PIN, label),
        ...(snapshot ? [h("span", {}, CARD_WORDS.pinLive)] : [])));
    }
    // What is looked for: unpinning, or why there is no pin button.
    // A card that is gone or only the computer's says that already; no second reason.
    const more = info && (pinned || (info.pin === "none" || info.pin === "off") && info.state !== "gone" && info.state !== "computer");
    if (more) tools.push(button("card-more", CARD_WORDS.more, () => { card.open = !card.open; this.paint(card); }, false, icon(MORE, CARD_WORDS.more)));
    card.head.replaceChildren(h("span", { class: "widget-name" }, ref.name), h("span", { class: "spacer" }), ...tools);
    const menu = !card.open || !more ? [] : pinned
      ? [button("card-unpin", CARD_WORDS.unpin, () => { card.open = false; void this.pin(card, false); }, !live || card.busy, icon(UNPIN, CARD_WORDS.unpin), h("span", {}, CARD_WORDS.unpin))]
      : [h("p", {}, info!.pin === "off" ? CARD_WORDS.off : CARD_WORDS.noCommand)];
    card.menu.replaceChildren(...menu);
    card.menu.hidden = !menu.length;
    // What waits to be allowed: this card's own command, or else the pin of this component.
    const pinWaits = pinned && !!held?.waits && info?.state !== "approve";
    const waiting: RemoteAllowTarget | null = !canAllow ? null : info?.state === "approve" ? { botId, messageId: card.at.messageId, card: ref.index, ...card.at.before() }
      : pinWaits && held?.id ? { botId, pin: held.id } : null;
    // Allowed, and this line's own card never ran (its pin does the running): the data is the pin's, not the computer's to open.
    const inPin = canAllow && pinned && info?.state === "empty";
    const state = inPin ? pinWaits ? "" : ALLOW_WORDS.inWidgets
      : !info ? card.failed ? CARD_WORDS.unread : live ? CARD_WORDS.loading : CARD_WORDS.away
      : info.state === "approve" && canAllow ? ALLOW_WORDS.waits
      : info.state !== "ok" ? CARD_WORDS[info.state] : info.pictures ? CARD_WORDS.pictures : "";
    const words = [card.said, pinWaits ? waiting ? ALLOW_WORDS.waits : CARD_WORDS.waits : "", state].filter(Boolean);
    const allow = waiting ? [allowButton(() => this.deps.allow!(hostId, waiting, () => this.allowed(card)), !live)] : [];
    const text = h("span", {}, words.join(" · "));
    const cannot = !!info && !card.frame;
    const retry = card.failed && !info ? [button("render-retry", CARD_WORDS.retry, () => { card.failed = false; this.want(card); this.paint(card); }, !live, icon(LIVE, CARD_WORDS.retry))] : [];
    const lead = waiting ? [icon(ALLOW_ICON, ALLOW_WORDS.allow)] : inPin ? [icon(PIN, ALLOW_WORDS.inWidgets)] : cannot ? [icon(LAPTOP, CARD_WORDS.computer)] : [];
    card.note.replaceChildren(...lead, text, ...allow, ...retry);
    card.note.hidden = !words.length;
    card.note.classList.toggle("bad", info?.state === "failed");
    card.body.hidden = !card.frame;
  }

  /** Its command (or its pin's) was allowed: read it, and the chat's pins, again. */
  private allowed(card: Card): void {
    card.said = null;
    card.read = null;
    card.failed = false;
    this.want(card);
    this.paint(card);
    this.deps.changed();
  }

  private async pin(card: Card, on: boolean): Promise<void> {
    const { hostId, botId, messageId, before } = card.at;
    if (card.busy || !this.deps.live(hostId)) return;
    card.busy = true;
    card.said = null;
    this.paint(card);
    const answer = await this.deps.call<RemoteCardPin>(hostId, "card.pin", { botId, messageId, card: card.ref.index, ...before(), on, key: actionKey() });
    card.busy = false;
    const state = answer.ok ? answer.result.state : answer.error.code === "unconfirmed" ? "unconfirmed" : "not_done";
    if (state === "pinned" || state === "unpinned") {
      // Every card of this component on this bot, at once; the chat's next read says the same.
      for (const one of this.cards.values()) if (one.at.hostId === hostId && one.at.botId === botId && one.ref.name === card.ref.name) one.did = on;
      card.said = on && card.info?.pin === "live" ? CARD_WORDS.differs : null;
    } else card.said = state === "unconfirmed" ? CARD_WORDS.unsure : CARD_WORDS.notDone;
    this.update();
    this.paint(card);
    this.deps.changed();
  }

  private onMessage(event: MessageEvent): void {
    if (!event.source || event.origin !== "null") return;
    const card = [...this.cards.values()].find((one) => one.frame && one.frame.contentWindow === event.source);
    if (!card?.frame) return;
    const data = event.data as { type?: unknown; ccb?: unknown; height?: unknown; id?: unknown } | null;
    const frame = card.frame;
    const reply = (message: unknown) => frame.contentWindow!.postMessage(message, "*");
    if (data?.type === "botling-card-ready") reply({ type: "botling-card", html: card.doc });
    else if (data?.ccb === "size" && typeof data.height === "number" && Number.isFinite(data.height) && data.height > 0) {
      const height = `${Math.min(Math.ceil(data.height), MAX_HEIGHT)}px`;
      if (frame.style.height !== height) this.deps.onResize(() => { frame.style.height = height; });
    } else if (data?.ccb === "runDetail" && typeof data.id === "number") reply({ ccbDetail: data.id, ok: false, error: CARD_WORDS.buttons });
  }
}

const mark = (ref: RemoteCardRef): string => `card:${ref.index}`;
const sizeOf = (info: RemoteCard) => chatSize({ sizes: info.sizes } as ComponentInfo);
