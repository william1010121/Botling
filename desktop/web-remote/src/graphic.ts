// Remote v1 page: the open bot's visual replies (圖文模式) and their refinements, 精美 and slides (docs/remote-v1.md
// "Visual replies"). One button at the composer's upper left, with the Mac composer's icon, colours and on state
// (Web/src/composer-submit.ts, chat/05-compact.css); a tap opens the same switches with the Mac's words. The page holds
// no setting of its own: it shows what the bot list says, and after a change its value until a list asked for since has
// come. One change at a time; nothing is sent, or kept to be sent, while the computer is not live.
import type { GraphicField, RemoteGraphic } from "../../src/remote/wire";
import type { CallResult } from "./client";
import { h, sync } from "./dom";

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
/** The Mac's words (Web/src/locales/<lang>/cards.ts `graphic.*`; the test holds them equal). */
export const MAC_WORDS = {
  "zh-Hant": {
    "graphic.on": "圖文模式：開 · 點一下關閉\n只套用這個 bot · 也可輸入 /show-me-only-chart",
    "graphic.off": "圖文模式：關 · 點一下開啟\n只套用這個 bot · 也可輸入 /show-me-only-chart",
    "graphic.unavailable.readOnly": "無法使用圖文模式：這個對話是唯讀的",
    "graphic.unavailable.unsupported": "無法使用圖文模式：這個 bot 的引擎工作階段沒有 html_render",
    "graphic.failed": "圖文模式未切換：{error}",
    "graphic.polished": "精美：重要的圖交給 Opus 仔細畫，較慢、較花額度",
    "graphic.slides": "簡報圖：少字、灰色主體加一個重點色，適合投影片",
  },
  en: {
    "graphic.on": "Graphic mode: on · Click to disable\nThis bot only · Or type /show-me-only-chart",
    "graphic.off": "Graphic mode: off · Click to enable\nThis bot only · Or type /show-me-only-chart",
    "graphic.unavailable.readOnly": "Graphic mode unavailable: this chat is read-only",
    "graphic.unavailable.unsupported": "Graphic mode unavailable: this bot's engine session has no html_render",
    "graphic.failed": "Graphic mode not changed: {error}",
    "graphic.polished": "Polished: Opus draws the pictures worth keeping; slower and uses more quota",
    "graphic.slides": "Slides: few words, gray with one accent color, made for a deck",
  },
} as const;
const mac = MAC_WORDS[zh ? "zh-Hant" : "en"];
const W = zh
  ? { title: "圖文模式", only: "只套用這個 bot", changed: "電腦上剛改過，已顯示目前的值", unconfirmed: "不確定有沒有改成功，以電腦上的值為準", offline: "離線中，無法修改", refused: "電腦沒有接受" }
  : { title: "Graphic mode", only: "This bot only", changed: "Just changed on the computer; showing its value", unconfirmed: "Not sure it changed; the computer's value is what counts", offline: "Offline: nothing can be changed", refused: "the computer did not take it" };
/** `name: what it does`, as the Mac's tooltip says a refinement, cut in two for a row. */
const split = (words: string): [string, string] => { const at = words.search(/[:：]/); return [words.slice(0, at), words.slice(at + 1).trim()]; };

/** The Mac's icons (Web/src/inline-card.ts; the test holds them equal). */
export const MAC_ICONS = {
  chart: `<path d="M4 4v16h16"/><path d="m7.5 15 3.5-4.5 3 2.5 4.5-6"/>`,
  sparkle: `<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" fill="currentColor" stroke="none"/>`,
  slides: `<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M12 16v4M8 20h8"/>`,
} as const;
function icon(name: keyof typeof MAC_ICONS, cls = ""): HTMLElement {
  const box = h("span", { class: `vis-icon ${cls}`, "aria-hidden": "true", "data-icon": name });
  // Our own fixed markup only.
  box.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${MAC_ICONS[name]}</svg>`;
  return box;
}

const ROWS: Array<{ field: GraphicField; icon: keyof typeof MAC_ICONS; words: [string, string] }> = [
  { field: "graphicMode", icon: "chart", words: [W.title, W.only] },
  { field: "polishedMode", icon: "sparkle", words: split(mac["graphic.polished"]) },
  { field: "slidesMode", icon: "slides", words: split(mac["graphic.slides"]) },
];

export interface VisualTarget {
  hostId: string; botId: string;
  graphic: RemoteGraphic;
  /** Live, and what shows is this connection's: only then can it be changed. */
  live: boolean;
  /** When the bot list shown was asked for. */
  listAsked: number;
}
export interface VisualDeps {
  call(hostId: string, args: { botId: string; field: GraphicField; value: boolean; was: boolean }): Promise<CallResult>;
  /** A change was answered: the bot list is read again. */
  listAgain(hostId: string): void;
  /** A refusal for a menu no longer open. */
  say(words: string, hostId: string): void;
  now(): number;
  /** The page is drawn again. */
  changed(): void;
}

export class VisualMode {
  readonly el: HTMLElement;
  private readonly button: HTMLButtonElement;
  private readonly menu: HTMLElement;
  private target: VisualTarget | null = null;
  private open = false;
  private message = "";
  /** By chat: the change on its way, and values answered that no list has brought yet. */
  private readonly out = new Set<string>();
  private readonly held = new Map<string, Map<GraphicField, { value: boolean; at: number | null }>>();

  constructor(private readonly deps: VisualDeps) {
    this.button = h("button", { class: "vis-btn", "aria-haspopup": "menu", onclick: () => this.toggle() });
    this.menu = h("div", { class: "vis-menu", role: "menu", "aria-label": W.title });
    this.menu.hidden = true;
    this.el = h("div", { class: "vis" }, this.menu, this.button);
    this.el.hidden = true;
    // A tap takes no focus: the keyboard stays up and a composition is not cut.
    this.el.addEventListener("pointerdown", (event) => event.preventDefault());
    // The focus is not in the menu (a tap takes none): Escape is heard wherever it is.
    document.addEventListener("keydown", (event) => { if (event.key === "Escape") this.close(); });
    document.addEventListener("pointerdown", (event) => { if (this.open && !this.el.contains(event.target as Node)) this.close(); }, true);
  }

  /** A change of this chat is on its way: what is typed waits for it, as on the Mac. */
  busy(hostId: string, botId: string): boolean { return this.out.has(`${hostId}/${botId}`); }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.message = "";
    this.draw();
  }

  /** The open chat as the page holds it now (null: none, or no such button for it). */
  show(target: VisualTarget | null): void {
    const before = this.target;
    this.target = target;
    if (!target || !target.live || before?.hostId !== target.hostId || before.botId !== target.botId) { this.open = false; this.message = ""; }
    if (target) {
      const held = this.held.get(`${target.hostId}/${target.botId}`);
      for (const [field, one] of held ?? []) if (one.at !== null && target.listAsked >= one.at) held!.delete(field);
    }
    this.draw();
  }

  private toggle(): void {
    if (!this.target?.live) return;
    this.open = !this.open;
    this.message = "";
    this.draw();
  }

  private value(field: GraphicField): boolean {
    const target = this.target!;
    const held = this.held.get(`${target.hostId}/${target.botId}`)?.get(field);
    if (held) return held.value;
    const { graphic } = target;
    return (field === "graphicMode" ? graphic.on : field === "polishedMode" ? graphic.polished : graphic.slides) === true;
  }

  private blocked(): "readOnly" | "unsupported" | undefined {
    const { graphic } = this.target!;
    return graphic.blocked ?? (graphic.on === undefined ? "unsupported" : undefined);
  }

  private async change(field: GraphicField): Promise<void> {
    const target = this.target;
    if (!target?.live) return;
    const { hostId, botId } = target;
    const key = `${hostId}/${botId}`;
    if (this.out.has(key)) return;
    const was = this.value(field);
    const held = this.held.get(key) ?? new Map<GraphicField, { value: boolean; at: number | null }>();
    this.held.set(key, held);
    const mine = { value: !was, at: null as number | null };
    held.set(field, mine);
    this.out.add(key);
    this.message = "";
    this.draw();
    const answer = await this.deps.call(hostId, { botId, field, value: !was, was });
    this.out.delete(key);
    if (answer.ok) mine.at = this.deps.now();
    else {
      held.delete(field);
      const { code } = answer.error;
      const words = code === "changed" ? W.changed : code === "unconfirmed" || code === "timeout" ? W.unconfirmed
        : code === "offline" ? W.offline : mac["graphic.failed"].replace("{error}", W.refused);
      if (this.open && this.target?.hostId === hostId && this.target.botId === botId) this.message = words;
      else this.deps.say(words, hostId);
    }
    this.draw();
    this.deps.listAgain(hostId);
    this.deps.changed();
  }

  private draw(): void {
    const target = this.target;
    this.el.hidden = !target;
    if (!target) { this.menu.hidden = true; return; }
    const on = this.value("graphicMode");
    const blocked = this.blocked();
    const busy = this.out.has(`${target.hostId}/${target.botId}`);
    // Turning it off is always allowed; turning it on only while nothing blocks it (composer-submit.ts).
    const can = blocked !== "readOnly" && (on || !blocked);
    const refinements = on && !blocked;
    const label = (on ? mac["graphic.on"] : mac["graphic.off"]).split(" · ")[0]!;
    const extras = ROWS.slice(1).filter((row) => refinements && this.value(row.field));
    const words = [can ? label : mac[`graphic.unavailable.${blocked ?? "unsupported"}`], ...extras.map((row) => row.words[0])].join(" · ");
    this.button.className = `vis-btn${can ? "" : " blocked"}`;
    this.button.disabled = !target.live;
    this.button.title = words;
    this.button.setAttribute("aria-label", words);
    this.button.setAttribute("aria-pressed", String(on));
    this.button.setAttribute("aria-expanded", String(this.open));
    this.button.setAttribute("aria-busy", String(busy));
    // Put in place node by node: a redraw between a finger's press and lift must not take the pressed row away.
    sync(this.button, [icon("chart"), h("span", { class: "vis-switch", "aria-hidden": "true" }), ...extras.map((row) => icon(row.icon, "vis-extra"))]);
    this.menu.hidden = !this.open;
    if (!this.open) return;
    const rows = ROWS.filter((row) => row.field === "graphicMode" || refinements).map((row) => h("button", {
      class: "vis-row", role: "menuitemcheckbox", "aria-checked": String(this.value(row.field)), "data-field": row.field,
      ...(busy || (row.field === "graphicMode" && !can) ? { disabled: true } : {}),
      onclick: () => { void this.change(row.field); },
    }, icon(row.icon), h("span", { class: "vis-words" }, h("span", {}, row.words[0]), h("span", { class: "vis-sub" }, row.words[1])), h("span", { class: "vis-switch", "aria-hidden": "true" })));
    const note = (text: string) => h("p", { class: "vis-note", role: "status" }, text);
    sync(this.menu, [...rows, ...(blocked ? [note(mac[`graphic.unavailable.${blocked}`])] : []), ...(this.message ? [note(this.message)] : [])]);
  }
}
