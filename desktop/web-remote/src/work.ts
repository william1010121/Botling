// The work strip above the composer (docs/remote-v1.md): the one busy sign. Three moving dots, what the bot is doing and
// for how long, with the stop button while there is a reply to stop. It is as wide as the composer.
import { h, svg } from "./dom";

export interface Work {
  text: string;
  /** When the work began (ms). */
  since: number;
  /** null: nothing to stop from here (workers only, or a host without `turn.stop`). */
  stop: "ready" | "stopping" | "queued" | null;
  /** A reply is under way and has no words yet: said as "writing" to a screen reader. */
  writing: boolean;
  /** A tap on its words opens or closes what it is about (null: nothing to open). */
  open: boolean | null;
}

export interface WorkWords { stop: string; stopping: string; stopQueued: string; writing: string }

const STOP_ICON = "M8 7h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z";

export class WorkPill {
  // Text nodes whose words change in place: nothing is added to the page as the time goes by.
  private readonly label = document.createTextNode("");
  private readonly time = document.createTextNode("");
  private readonly said = document.createTextNode("");
  private readonly button: HTMLButtonElement;
  private readonly text: HTMLButtonElement;
  readonly el: HTMLElement;
  private since = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly words: WorkWords, private readonly now: () => number, onStop: () => void, onOpen: () => void) {
    this.text = h("button", { class: "work-text", onclick: onOpen }, this.label);
    this.text.addEventListener("pointerdown", (event) => event.preventDefault());
    this.button = h("button", { class: "work-stop", onclick: onStop }, svg(STOP_ICON, words.stop));
    // A tap does not take the focus from the composer (the keyboard stays up).
    this.button.addEventListener("pointerdown", (event) => event.preventDefault());
    // Not atomic (role=status is by default): a tick is read out as the time alone, not "writing", the step and the time again.
    this.el = h("div", { class: "work", role: "status", "aria-atomic": "false" }, h("span", { class: "dots", "aria-hidden": "true" }, h("i"), h("i"), h("i")), h("span", { class: "sr" }, this.said), this.text, h("span", { class: "work-time" }, this.time), this.button);
    this.el.hidden = true;
  }

  show(work: Work | null, tick: boolean): void {
    this.el.hidden = work === null;
    if (this.timer && (!work || !tick)) { clearInterval(this.timer); this.timer = null; }
    if (!work) return;
    this.since = work.since;
    const stopping = work.stop === "stopping" || work.stop === "queued";
    const words = work.stop === "queued" ? this.words.stopQueued : work.stop === "stopping" ? this.words.stopping : work.text;
    if (this.label.data !== words) this.label.data = words;
    // Not twice: a reply with no step yet already reads "writing" as its text.
    const said = work.writing && words !== this.words.writing ? this.words.writing : "";
    if (this.said.data !== said) this.said.data = said;
    this.button.hidden = work.stop === null;
    this.button.disabled = stopping;
    const title = stopping ? words : this.words.stop;
    this.button.title = title;
    this.button.setAttribute("aria-label", title);
    this.text.disabled = work.open === null;
    if (work.open === null) this.text.removeAttribute("aria-expanded");
    else this.text.setAttribute("aria-expanded", String(work.open));
    this.tickTime();
    if (tick && !this.timer) this.timer = setInterval(() => this.tickTime(), 1_000);
  }

  private tickTime(): void {
    const seconds = Math.max(0, Math.floor((this.now() - this.since) / 1_000));
    const words = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    if (this.time.data !== words) this.time.data = words;
  }
}
