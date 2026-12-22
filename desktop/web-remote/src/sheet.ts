// The waiting-question sheet (docs/remote-v1.md): the open questions of the chat on screen, one at a time with a dot
// each, at the thumb's reach, with the user's own words as another answer. It collapses back to the chat (the head's
// pill opens it again). A pick sends nothing: the round button sends. The field is one element for good, so an update
// never takes the focus or breaks an IME composition; words typed stay until their question is answered.
import { markdown } from "./markdown";
import { h, svg } from "./dom";

export interface SheetOption { label: string; detail: string | null; recommended: boolean }
export interface SheetLine { id: string; text: string; choices?: SheetOption[]; questions?: Array<{ question: string; options: SheetOption[] }> }
export interface SheetAnswer { picks: number[]; others: string[] }

export interface SheetState {
  /** The chat (host/bot). */
  chat: string;
  /** Its open questions, oldest first. */
  lines: SheetLine[];
  name: string;
  face: () => Node;
  /** The host takes the user's own words. */
  words: boolean;
  live: boolean;
  busy: (lineId: string) => boolean;
  /** The chat shows this question and it takes no answer any more. */
  over: (lineId: string) => boolean;
  /** Do not open over words being typed in the composer. */
  typing: boolean;
}

export interface SheetWords { other: string; send: string; next: string; collapse: string; recommended: string; offline: string; sending: string }

interface Draft { picks: number[]; others: string[] }

/** What the host takes of the user's own words for one question. */
const OTHER_CHARS = 1_000;
const ICON = { down: "m7 10 5 5 5-5", check: "m5 12.5 4.5 4.5L19 7.5", send: "M12 19V5M6 11l6-6 6 6", edit: "M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4" };

export class QuestionSheet {
  readonly el: HTMLElement;
  readonly dim: HTMLElement;
  private state: SheetState | null = null;
  private readonly drafts = new Map<string, Draft>();
  /** Lines the sheet was closed over (by chat/line): not opened again on its own. */
  private readonly closed = new Set<string>();
  private readonly seen = new Set<string>();
  private page = 0;
  /** A question a tap came for before its chat was read. */
  private wanted: string | null = null;
  private drawn = "";
  private readonly head = h("div", { class: "sheet-head" });
  private readonly question = h("div", { class: "sheet-q md" });
  private readonly options = h("div", { class: "choices" });
  private readonly note = h("div", { class: "sheet-note", role: "status" });
  private readonly input: HTMLInputElement;
  private readonly field: HTMLElement;
  private readonly sendButton: HTMLButtonElement;
  private composing = false;

  constructor(private readonly words: SheetWords, private readonly answer: (lineId: string, answer: SheetAnswer) => Promise<boolean>, private readonly changed: () => void, private readonly orphaned: (words: string) => void) {
    this.input = h("input", { class: "sheet-other", type: "text", placeholder: words.other, "aria-label": words.other, maxlength: String(OTHER_CHARS), autocomplete: "off", enterkeyhint: "send" });
    this.input.addEventListener("input", () => this.typed());
    this.input.addEventListener("compositionstart", () => { this.composing = true; });
    this.input.addEventListener("compositionend", () => { this.composing = false; this.typed(); });
    this.input.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.isComposing && !this.composing) { event.preventDefault(); this.go(); } });
    this.field = h("label", { class: "sheet-field" }, svg(ICON.edit, words.other), this.input);
    this.sendButton = h("button", { class: "send sheet-send", onclick: () => this.go() }, svg(ICON.send, words.send));
    this.sendButton.addEventListener("pointerdown", (event) => event.preventDefault());
    this.el = h("div", { class: "sheet", role: "dialog" }, h("div", { class: "sheet-grab" }), this.head, this.question, this.options, this.note,
      h("div", { class: "sheet-foot" }, this.field, this.sendButton));
    this.dim = h("div", { class: "sheet-dim", onclick: () => this.collapse() });
    this.el.hidden = true;
    this.dim.hidden = true;
  }

  /** Open questions of the chat on screen. */
  get count(): number { return this.state ? this.pages().length : 0; }

  /** As `count`, leaving out these lines' questions. */
  countWithout(lines: ReadonlySet<string | null>): number { return this.state ? this.pages().filter((page) => !lines.has(page.line.id)).length : 0; }

  get isOpen(): boolean { return !this.el.hidden; }

  /** Opens it again (the head's pill), or at a question a tap came for. */
  open(lineId?: string): void {
    const state = this.state;
    this.wanted = lineId && !state?.lines.some((line) => line.id === lineId) ? lineId : null;
    if (!state) return;
    for (const line of state.lines) this.closed.delete(`${state.chat}/${line.id}`);
    const at = lineId ? this.pages().findIndex((page) => page.line.id === lineId) : -1;
    if (at >= 0) this.page = at;
    this.draw();
    this.changed();
  }

  /** Words typed as an answer and not sent, of any chat: in memory only. */
  get holdsWords(): boolean { return [...this.drafts.values()].some((draft) => draft.others.some((other) => other.trim() !== "")); }

  /** An answer of this page's was taken: its draft has gone out. */
  sent(chat: string, lineId: string): void { this.drafts.delete(`${chat}/${lineId}`); }

  update(state: SheetState | null): void {
    if (state?.chat !== this.state?.chat) { this.page = 0; this.drawn = ""; }
    this.state = state;
    if (state) {
      const open = new Set(state.lines.map((line) => `${state.chat}/${line.id}`));
      // An answered question takes its draft with it (only this chat's: the others' lines are not known here). Words
      // typed for one and never sent are handed back once; until the chat shows it over they stay.
      for (const [key, draft] of this.drafts) {
        if (!key.startsWith(`${state.chat}/`) || open.has(key)) continue;
        const words = draft.others.map((other) => other.trim()).filter(Boolean).join("\n");
        const lineId = key.slice(state.chat.length + 1);
        if (words && !state.over(lineId)) continue;
        this.drafts.delete(key);
        if (words) this.orphaned(words);
      }
      for (const map of [this.closed, this.seen]) for (const key of [...map.keys()]) if (key.startsWith(`${state.chat}/`) && !open.has(key)) map.delete(key);
      for (const key of open) {
        if (this.seen.has(key)) continue;
        this.seen.add(key);
        if (state.typing) this.closed.add(key);
      }
      const at = this.wanted === null ? -1 : this.pages().findIndex((page) => page.line.id === this.wanted);
      if (at >= 0) {
        this.closed.delete(`${state.chat}/${this.wanted}`);
        this.page = at;
        this.wanted = null;
      }
    }
    this.draw();
  }

  private collapse(): void {
    const state = this.state;
    if (!state) return;
    for (const line of state.lines) this.closed.add(`${state.chat}/${line.id}`);
    this.input.blur();
    this.draw();
    this.changed();
  }

  private pages(): Array<{ line: SheetLine; index: number; question: string; options: SheetOption[] }> {
    return (this.state?.lines ?? []).flatMap((line) => line.choices
      ? [{ line, index: 0, question: line.text, options: line.choices }]
      : (line.questions ?? []).map((item, index) => ({ line, index, question: item.question, options: item.options })));
  }

  private draft(line: SheetLine): Draft {
    const key = `${this.state!.chat}/${line.id}`;
    let draft = this.drafts.get(key);
    if (!draft) {
      const count = line.choices ? 1 : line.questions?.length ?? 0;
      draft = { picks: Array<number>(count).fill(-1), others: Array<string>(count).fill("") };
      this.drafts.set(key, draft);
    }
    return draft;
  }

  private answered(draft: Draft, index: number): boolean { return draft.picks[index]! >= 0 || (this.state!.words && draft.others[index]!.trim() !== ""); }

  private typed(): void {
    const page = this.pages()[this.page];
    if (!page) return;
    const draft = this.draft(page.line);
    draft.others[page.index] = this.input.value;
    if (this.input.value.trim()) draft.picks[page.index] = -1;
    this.draw();
  }

  private pick(option: number): void {
    const page = this.pages()[this.page];
    if (!page) return;
    const draft = this.draft(page.line);
    draft.picks[page.index] = option;
    draft.others[page.index] = "";
    // In a group, on to the next question.
    if (page.index + 1 < draft.picks.length) this.page++;
    this.draw();
  }

  /** The round button: send this line's answer once it is complete, else on to what is still unanswered. */
  private go(): void {
    const state = this.state;
    const page = this.pages()[this.page];
    if (!state || !page || this.composing) return;
    const draft = this.draft(page.line);
    if (!this.answered(draft, page.index)) return;
    const missing = draft.picks.findIndex((_, index) => !this.answered(draft, index));
    if (missing >= 0) { this.page += missing - page.index; this.draw(); return; }
    if (!state.live || state.busy(page.line.id)) return;
    const others = draft.others.map((other) => state.words ? other.trim() : "");
    void this.answer(page.line.id, { picks: draft.picks.map((pick, i) => others[i] ? -1 : pick), others });
    this.draw();
  }

  private draw(): void {
    const state = this.state;
    const pages = this.pages();
    const shown = !!state && state.lines.some((line) => !this.closed.has(`${state.chat}/${line.id}`));
    this.el.hidden = !shown;
    this.dim.hidden = !shown;
    if (!state || !shown) return;
    this.page = Math.max(0, Math.min(this.page, pages.length - 1));
    const page = pages[this.page]!;
    const draft = this.draft(page.line);
    const busy = state.busy(page.line.id);
    this.el.setAttribute("aria-label", page.question);
    // Rebuilt only when what they show changed: a tap in progress keeps its button.
    const sig = JSON.stringify([state.chat, page.line.id, page.index, page.question, page.options, draft.picks[page.index], pages.length, this.page, busy, state.name]);
    if (sig !== this.drawn) {
      this.drawn = sig;
      const dots = pages.length > 1 ? h("span", { class: "sheet-dots" }, ...pages.map((_, at) =>
        h("button", { class: `sheet-dot${at === this.page ? " on" : ""}`, "aria-label": `${at + 1} / ${pages.length}`, onclick: () => { this.page = at; this.draw(); } }))) : null;
      this.head.replaceChildren(h("span", { class: "avatar" }, state.face()), h("span", { class: "sheet-name" }, state.name), h("span", { class: "spacer" }),
        ...(dots ? [dots] : []), h("button", { class: "icon-btn sheet-collapse", title: this.words.collapse, "aria-label": this.words.collapse, onclick: () => this.collapse() }, svg(ICON.down, this.words.collapse)));
      this.question.replaceChildren(...markdown(page.question));
      this.options.replaceChildren(...page.options.map((option, index) => {
        const picked = draft.picks[page.index] === index;
        return h("button", { class: `choice${option.recommended ? " recommended" : ""}${picked ? " picked" : ""}`, disabled: busy, "aria-pressed": String(picked), onclick: () => this.pick(index) },
          h("span", { class: "num" }, String(index + 1)),
          h("span", { class: "choice-text" }, h("span", { class: "label" }, option.label), option.detail ? h("span", { class: "detail" }, option.detail) : null),
          option.recommended ? h("span", { class: "tag" }, this.words.recommended) : null,
          picked ? svg(ICON.check, option.label) : null);
      }));
    }
    const typed = draft.others[page.index]!;
    if (!this.composing && this.input.value !== typed) this.input.value = typed;
    this.field.hidden = !state.words;
    const last = draft.picks.every((_, index) => index === page.index || this.answered(draft, index));
    const label = busy ? this.words.sending : last ? this.words.send : this.words.next;
    this.sendButton.title = label;
    this.sendButton.setAttribute("aria-label", label);
    this.sendButton.disabled = busy || !this.answered(draft, page.index) || (last && !state.live);
    this.note.hidden = state.live && !busy;
    this.note.textContent = busy ? this.words.sending : this.words.offline;
  }
}
