// The component cards of a line (`<show>`, docs/remote-v1.md "Component cards"): drawn in their place in the text with
// the computer's template, data and theme, in the same sandboxed frame as a pinned widget (widgets.ts). A card that
// cannot be drawn here says its name and why; it is never left out. Its pin button pins the component to the bot's
// widgets (`card.pin`: the computer decides what that means); a snapshot is told apart from the live pin it makes.
//
// A card is read only when it comes near the chat's scroll box, one card at a time per computer. Nothing is kept
// beyond this page. A pin is never queued: offline its button is off.
import type { ComponentInfo } from "../../../Web/src/types";
import { chatSize } from "../../../Web/src/component-page";
import type { RemoteCard, RemoteCardPin, RemoteCardRef, RemoteWidgetPart } from "../../src/remote/wire";
import { actionKey, type CallResult } from "./client";
import { h, svg } from "./dom";
import type { ThemeChoice } from "./store";
import { widgetPage } from "./widgets";

export interface ChatCardsDeps {
  call<T>(hostId: string, op: "card.read" | "card.part" | "card.pin", args: unknown): Promise<CallResult<T>>;
  live(hostId: string): boolean;
  /** The components pinned on this bot, as the open chat last said. */
  pinned(hostId: string, botId: string): ReadonlyArray<{ name: string; waits?: true }>;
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
  pin: "釘到這個 bot 的小工具", pinLive: "釘即時版", pinLiveTitle: "釘選即時版：會自己更新，內容可能和這張快照不同", pinned: "已釘選，打開小工具", live: "即時版", unpin: "取消釘選", more: "更多",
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
      while (this.cards.size > KEEP) this.cards.delete(this.cards.keys().next().value!);
      this.watch(card);
    }
    this.paint(card);
    if (!shown.has(mark(ref))) return card.el;
    const place = h("div", {});
    place.dataset.render = mark(ref);
    return place;
  }

  /** The chat's pins or the connection may have changed. */
  update(): void {
    for (const card of this.cards.values()) {
      if (!card.el.isConnected) continue;
      if (card.near && !card.info && !card.failed) this.want(card);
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
    return { key, at, ref, el, head, note, menu, body, info: null, frame: null, doc: "", held: null, near: false, queued: false, failed: false, open: false, busy: false, said: null, did: null };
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

  private async load(card: Card): Promise<void> {
    const answer = await this.ask<RemoteCard>(card, "card.read");
    if (!answer.ok) { card.failed = true; this.paint(card); return; }
    const info = answer.result;
    let held: Card["held"] = null;
    if (info.template && info.data) {
      const template = await this.content(card, "template", info.template);
      const data = template === null ? null : await this.content(card, "data", info.data);
      if (template === null || data === null) { card.failed = true; this.paint(card); return; }
      held = { template, data };
    }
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
    try { return await (this.deps.inflate ?? gunzip)(whole); } catch { return null; }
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
    const icon = (path: string, label: string) => svg(path, label);
    const button = (cls: string, label: string, run: () => void, off: boolean, ...children: Array<Node | string>) =>
      h("button", { class: cls, title: label, "aria-label": label, disabled: off, onclick: run }, ...children);
    const tools: Node[] = [];
    if (info && pinned) {
      tools.push(button("card-pin on", CARD_WORDS.pinned, () => this.deps.openWidgets(), false, icon(PIN, CARD_WORDS.pinned), ...(snapshot ? [h("span", {}, CARD_WORDS.live)] : [])));
    } else if (info && (info.pin === "card" || info.pin === "live") && info.state !== "gone") {
      const label = snapshot ? CARD_WORDS.pinLiveTitle : CARD_WORDS.pin;
      tools.push(button("card-pin", label, () => { void this.pin(card, true); }, !live || card.busy, icon(PIN, label),
        ...(snapshot ? [h("span", {}, CARD_WORDS.pinLive), icon(LIVE, CARD_WORDS.live)] : [])));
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
    const state = !info ? card.failed ? CARD_WORDS.unread : live ? CARD_WORDS.loading : CARD_WORDS.away
      : info.state !== "ok" ? CARD_WORDS[info.state] : info.pictures ? CARD_WORDS.pictures : "";
    const words = [card.said, pinned && held?.waits && info?.state !== "approve" ? CARD_WORDS.waits : "", state].filter(Boolean);
    const text = h("span", {}, words.join(" · "));
    const cannot = !!info && !card.frame;
    const retry = card.failed && !info ? [button("render-retry", CARD_WORDS.retry, () => { card.failed = false; this.want(card); this.paint(card); }, !live, icon(LIVE, CARD_WORDS.retry))] : [];
    card.note.replaceChildren(...(cannot ? [icon(LAPTOP, CARD_WORDS.computer)] : []), text, ...retry);
    card.note.hidden = !words.length;
    card.note.classList.toggle("bad", info?.state === "failed");
    card.body.hidden = !card.frame;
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
