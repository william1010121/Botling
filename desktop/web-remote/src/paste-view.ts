// Remote v1 page (docs/remote-v1.md): a long paste. It waits in the composer as a chip, shows as a chip in a message,
// and a tap on either opens it in a window over the chat. The limits and the tag it travels in are the computer's
// (botling.chat-extras paste-text.ts). The words are always set as text, never read as HTML.
import { countLines, PASTE_CHARS, PASTE_LINES, shouldCollapse } from "../../builtin-plugins/botling.chat-extras/src/paste-text";
import { copy, COPY } from "./actions";
import { h, svg } from "./dom";

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
const count = (value: number) => value.toLocaleString("en-US");
export const PASTE_WORDS = zh
  ? {
    title: "貼上的文字", copy: "複製", expand: "展開到輸入框", close: "關閉", remove: "移除貼上的文字",
    lines: (lines: number) => `${lines} 行`, stats: (lines: number, chars: number) => `${lines} 行 · ${count(chars)} 字`,
    tooLong: (chars: number, most: number) => `太長，送不出去：共 ${count(chars)} 字，上限 ${count(most)} 字`,
    updateFor: (most: number) => `（更新那台電腦後可到 ${count(most)} 字）`,
    tooBig: "太大，送不出去：控制字元太多（例如終端機的顏色碼），請分成幾則送",
    longHeld: (most: number) => `電腦端只能收 ${count(most)} 字（請更新），先不送出`,
  }
  : {
    title: "Pasted text", copy: "Copy", expand: "Expand into input", close: "Close", remove: "Remove pasted text",
    lines: (lines: number) => `${lines} lines`, stats: (lines: number, chars: number) => `${lines} lines · ${count(chars)} chars`,
    tooLong: (chars: number, most: number) => `Too long to send: ${count(chars)} characters, ${count(most)} at most`,
    updateFor: (most: number) => ` (update that computer for ${count(most)})`,
    tooBig: "Too large to send: too many control characters (terminal color codes, for one); send it in parts",
    longHeld: (most: number) => `The computer takes only ${count(most)} characters (update it); not sent`,
  };

export const PASTE_ICON = "M7 3h7l4 4v14H6V3zM14 3v4h4M9 12h6M9 16h6";
const EXPAND = "M12 3v11m-4.5-4.5L12 14l4.5-4.5M5 17v3h14v-3";
const CROSS = "M6 6l12 12M18 6L6 18";

/** Whether a paste stays out of the box, as the computer decides it with its settings left as they come. */
export const longPaste = (text: string): boolean => shouldCollapse(text, { chars: PASTE_CHARS, lines: PASTE_LINES });

/** The chip: icon, title and line count. What a tap does is its owner's. */
export function pasteChip(pasted: string): HTMLButtonElement {
  const lines = PASTE_WORDS.lines(countLines(pasted));
  return h("button", { class: "paste-chip", type: "button", "aria-label": `${PASTE_WORDS.title} · ${lines}` },
    svg(PASTE_ICON, PASTE_WORDS.title), h("span", { class: "paste-chip-title" }, PASTE_WORDS.title), h("span", { class: "paste-chip-count" }, lines));
}

/** The composer's chip with its remove button. */
export function pasteTag(pasted: string, open: () => void, remove: () => void): HTMLElement {
  const chip = pasteChip(pasted);
  chip.addEventListener("click", open);
  const cross = h("button", { class: "paste-remove", type: "button", title: PASTE_WORDS.remove, "aria-label": PASTE_WORDS.remove, onclick: remove }, svg(CROSS, PASTE_WORDS.remove));
  return h("span", { class: "paste-tag" }, chip, cross);
}

export interface PasteShown {
  /** The host and bot whose chat it is of. */
  chat: string;
  /** The paste as it is now; null: gone, and the window goes with it. */
  read: () => string | null;
  /** The composer's own paste: put back into the box. */
  expand?: () => void;
  /** Said under a paste the computer cut short. */
  cut?: string;
}

/** The window over the chat: title and stats, its buttons, and the text scrolling inside. */
export class PasteSheet {
  readonly el: HTMLElement = h("div", { class: "paste-layer" });
  private at: PasteShown | null = null;
  private stats: HTMLElement | null = null;
  private body: HTMLElement | null = null;
  private text = "";
  private from: Element | null = null;

  constructor(private readonly history: { overlayOpened(close: () => void): void; overlayClosed(): void }) {
    this.el.hidden = true;
    this.el.addEventListener("click", (event) => { if (event.target === this.el) this.close(); });
    window.addEventListener("keydown", (event) => { if (event.key === "Escape" && this.at) { event.stopPropagation(); event.preventDefault(); this.close(); } }, true);
  }

  get open(): boolean { return this.at !== null; }

  show(shown: PasteShown): void {
    const pasted = shown.read();
    if (this.at || pasted === null) return;
    this.at = shown;
    this.from = document.activeElement;
    this.text = "";
    const button = (name: string, label: string, icon: string, run: (self: HTMLButtonElement) => void) => {
      const el: HTMLButtonElement = h("button", { class: `icon-btn ${name}`, type: "button", title: label, "aria-label": label, onclick: () => run(el) }, svg(icon, label));
      return el;
    };
    this.stats = h("span", { class: "paste-stats" });
    this.body = h("pre", { class: "paste-body", tabindex: "0" });
    const expand = shown.expand;
    const card = h("div", { class: "paste-window", role: "dialog", "aria-modal": "true", "aria-label": PASTE_WORDS.title, tabindex: "-1" },
      h("div", { class: "paste-head" },
        h("span", { class: "paste-names" }, h("span", { class: "paste-title" }, PASTE_WORDS.title), this.stats),
        button("paste-copy", PASTE_WORDS.copy, COPY, (self) => { void copy(this.text, self); }),
        expand ? button("paste-expand", PASTE_WORDS.expand, EXPAND, () => { this.close(); expand(); }) : null,
        button("paste-close", PASTE_WORDS.close, CROSS, () => this.close())),
      this.body,
      shown.cut ? h("div", { class: "paste-cut" }, shown.cut) : null);
    this.el.replaceChildren(card);
    this.el.hidden = false;
    this.paint(pasted);
    // The keyboard goes (there is a whole screen to read on); a key still reaches the window.
    card.focus({ preventScroll: true });
    this.history.overlayOpened(() => this.drop());
  }

  close(): void {
    if (!this.at) return;
    this.history.overlayClosed();
    this.drop();
  }

  /** After a redraw: gone with its chat or its paste; its words follow the paste. */
  update(chat: string): void {
    if (!this.at) return;
    const pasted = this.at.chat === chat ? this.at.read() : null;
    if (pasted === null) this.close();
    else this.paint(pasted);
  }

  /** Only a change is written: the scroll and a selection stay. */
  private paint(pasted: string): void {
    if (pasted === this.text) return;
    this.text = pasted;
    this.body!.textContent = pasted;
    this.stats!.textContent = PASTE_WORDS.stats(countLines(pasted), pasted.length);
  }

  private drop(): void {
    this.at = null;
    this.text = "";
    this.el.hidden = true;
    this.el.replaceChildren();
    if (this.from instanceof HTMLElement && this.from.isConnected) this.from.focus({ preventScroll: true });
    this.from = null;
  }
}
