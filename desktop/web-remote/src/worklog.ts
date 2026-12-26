// Remote v1 page (docs/remote-v1.md): the steps of a reply or of a worker (`work.read`), opened in place and closed again.
// One drawing for both: a head line, then a box of bounded height with a line per step, the newest at its foot. Nothing is
// read before it is opened; a list still being worked on is read again while it is in the page. Each list keeps its own
// elements, so a redraw of the chat moves them and leaves what is open, and where it is scrolled, as it was. For reading
// only.
import { h, svg, sync } from "./dom";

export interface Step { id: string; kind: "tool" | "text" | "subagent" | "message"; title: string; state: "running" | "done" | "failed"; worker?: boolean }
export interface WorkAnswer { botId: string; steps: Step[]; more: boolean; running: boolean; task?: string; report?: string | null }

export type Progress = { percent: number; current?: number; total?: number; label?: string };

/** What one list is of. */
export interface LogSpec {
  hostId: string; botId: string;
  messageId?: string; workerId?: string;
  /** The head line, and what stands before and after its words. */
  label: string; icon?: Node | null; after?: Node | null;
  /** How far it is, when known: a bar under the head, shown whether the list is open or not. */
  progress?: Progress;
  /** Said under the head where there is no bar. */
  note?: string;
  /** Its work is under way: a spinner on the head, and the list is read again while open. */
  running: boolean;
  /** The user closed the list by its head. */
  closed?(): void;
}

export interface LogHost {
  /** `step`: the steps before it. */
  read(spec: LogSpec, step: string | undefined): Promise<{ ok: true; result: WorkAnswer } | { ok: false; error: { code: string } }>;
  live(hostId: string): boolean;
  visible(): boolean;
  /** A change of height that nobody tapped for: the chat keeps its end, or the line in view. */
  keep(change: () => void): void;
  /** A worker's report, drawn as a reply's words are. */
  words(text: string): Node[];
}

export interface LogWords { earlier: string; loading: string; failed: string; retry: string; offline: string; empty: string; task: string; report: string }

/** Read again this often while open and under way. */
export const POLL_MS = 3_000;
/** Within this of the box's foot (px), it follows new steps. */
const FOOT = 12;

const CHEVRON = "m9 6 6 6-6 6";
const UP = "m6 14 6-6 6 6";
const AGAIN = "M20 11a8 8 0 1 0-2.300 6.300M20 4v7h-7";

const mark = (state: Step["state"]) => h("span", { class: `log-mark ${state}`, "aria-hidden": "true" });

/**
 * Its label, a bar and its figure (`1/146`, else `40%`). `name` names the bar when there is no label; `titled` shows that
 * name where the label would be.
 */
export function progressBar(at: Progress, id: string, name: string, titled: boolean, cls = "log-progress", ...lead: Node[]): HTMLElement {
  const fill = h("span", { class: "log-progress-fill" });
  const track = h("span", { class: "log-progress-track", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100" }, fill);
  const bar = h("span", { class: cls, "data-progress": id }, ...lead, titled || at.label ? h("span", { class: "log-progress-label" }) : null, track, h("span", { class: "log-progress-figure" }));
  bar.dataset.name = name;
  fillProgress(bar, at);
  return bar;
}

/** New numbers into a bar already drawn: only what differs is written, so what holds focus or a selection stays. */
export function fillProgress(bar: HTMLElement, at: Progress): void {
  const percent = Math.min(100, Math.max(0, at.percent));
  const figure = at.total !== undefined && at.current !== undefined ? `${at.current}/${at.total}` : `${Math.floor(percent)}%`;
  const set = (el: Element, value: string) => { if (el.textContent !== value) el.textContent = value; };
  const name = at.label ?? bar.dataset.name!;
  const label = bar.querySelector<HTMLElement>(".log-progress-label");
  if (label) { set(label, name); label.title = name; }
  set(bar.querySelector(".log-progress-figure")!, figure);
  bar.querySelector<HTMLElement>(".log-progress-fill")!.style.width = `${percent}%`;
  const track = bar.querySelector('[role="progressbar"]')!;
  track.setAttribute("aria-label", name);
  track.setAttribute("aria-valuenow", String(Math.floor(percent)));
  track.setAttribute("aria-valuetext", figure);
}

class Log {
  readonly el: HTMLElement;
  private readonly head: HTMLButtonElement;
  private readonly label = h("span", { class: "log-label" });
  private readonly lead = h("span", { class: "log-lead" });
  private readonly tail = h("span", { class: "log-tail" });
  private readonly box = h("div", { class: "log-box" });
  private readonly body = h("div", { class: "log-body" }, this.box);
  /** The box's lines by name (a step's by its id), kept: a read changes only what changed. */
  private lines = new Map<string, HTMLElement>();
  private report: { text: string; el: HTMLElement } | null = null;
  private bar: HTMLElement | null = null;
  /** It finished, and how has not been read yet. */
  private stale = false;
  private steps: Step[] = [];
  private more = false;
  private answer: WorkAnswer | null = null;
  private error: "failed" | "offline" | null = null;
  private busy = false;
  open = false;
  /** The box was left at its foot, else where. */
  private at: number | null = null;
  private wasRunning = false;

  constructor(private readonly owner: WorkLogs, public spec: LogSpec, readonly key: string) {
    this.head = h("button", { class: "log-head", "aria-expanded": "false", onclick: () => { this.toggle(); if (!this.open) this.spec.closed?.(); } }, svg(CHEVRON, ""), this.lead, this.label, this.tail);
    this.box.addEventListener("scroll", () => { this.at = this.box.scrollHeight - this.box.scrollTop - this.box.clientHeight < FOOT ? null : this.box.scrollTop; }, { passive: true });
    this.body.hidden = true;
    this.el = h("div", { class: "log", "data-own": key }, this.head, this.body);
  }

  update(spec: LogSpec): void {
    this.spec = spec;
    if (this.label.textContent !== spec.label) this.label.textContent = spec.label;
    this.head.title = spec.label;
    this.head.classList.toggle("running", spec.running);
    sync(this.lead, spec.icon ? [spec.icon] : []);
    sync(this.tail, spec.after ? [spec.after] : []);
    this.bar?.remove();
    this.bar = spec.progress ? progressBar(spec.progress, spec.workerId!, spec.label, false)
      : spec.note ? h("span", { class: "log-progress" }, h("span", { class: "log-progress-label alone", title: spec.note }, spec.note)) : null;
    if (this.bar) this.head.after(this.bar);
    // It finished while open: one more read brings how (once the page is drawn, and only if the list is shown).
    if (this.open && this.wasRunning && !spec.running) {
      this.stale = true;
      queueMicrotask(() => { if (this.stale && this.shown) void this.read(); });
    }
    this.wasRunning = spec.running;
  }

  toggle(open = !this.open): void {
    this.open = open;
    this.el.classList.toggle("open", open);
    this.head.setAttribute("aria-expanded", String(open));
    this.body.hidden = !open;
    if (!open) return;
    this.at = null;
    this.draw();
    void this.read();
    this.owner.arm();
  }

  /** Open, and not inside a fold or a list that is closed. */
  private get shown(): boolean { return this.open && this.el.isConnected && !this.el.closest("details:not([open]), [hidden]"); }

  /** Shown, and under way or still to be read: to be read again. */
  get due(): boolean { return this.shown && (this.spec.running || this.answer?.running === true || this.stale || this.error === "offline"); }

  /** Where the box was: a box moved in the page starts at its top again. */
  settle(): void {
    if (this.open) this.box.scrollTop = this.at ?? this.box.scrollHeight;
  }

  async read(earlier = false): Promise<void> {
    if (this.busy) return;
    if (!this.owner.host.live(this.spec.hostId)) {
      if (!this.answer && this.error !== "offline") { this.error = "offline"; this.draw(); }
      return;
    }
    const step = earlier ? this.steps[0]?.id : undefined;
    this.busy = true;
    this.stale = false;
    if (this.error) { this.error = null; this.draw(); }
    const got = await this.owner.host.read(this.spec, step);
    this.busy = false;
    if (!this.owner.holds(this)) return;
    this.owner.host.keep(() => {
      if (!got.ok) {
        // The step it went back from is gone (the list was cut from its start): the newest again.
        if (earlier && got.error.code === "not_found") { this.steps = []; this.answer = null; queueMicrotask(() => void this.read()); }
        else this.error = "failed";
        this.draw();
        return;
      }
      const page = got.result;
      if (earlier) {
        const from = this.box.scrollHeight - this.box.scrollTop;
        this.steps = [...page.steps, ...this.steps];
        this.more = page.more;
        this.draw();
        this.box.scrollTop = this.box.scrollHeight - from;
        return;
      }
      const joins = page.steps.length ? this.steps.findIndex((item) => item.id === page.steps[0]!.id) : -1;
      if (joins >= 0) this.steps = [...this.steps.slice(0, joins), ...page.steps];
      else if (page.steps.length || !page.more) { this.steps = page.steps; this.more = page.more; }
      this.answer = page;
      this.draw();
    });
  }

  private draw(): void {
    const words = this.owner.words;
    const answer = this.answer;
    const lines = new Map<string, HTMLElement>();
    const line = (name: string, make: (held: HTMLElement | undefined) => HTMLElement) => { lines.set(name, make(this.lines.get(name))); };
    const note = (text: string) => line(`\u0000${text}`, (held) => held ?? h("p", { class: "log-note", role: "status" }, text));
    if (answer?.task) line("\u0000task", (held) => this.row({ id: "task", kind: "message", title: answer.task!, state: "done" }, held, words.task));
    if (this.more) line("\u0000more", (held) => held ?? h("button", { class: "log-more", title: words.earlier, "aria-label": words.earlier, onclick: () => void this.read(true) }, svg(UP, words.earlier)));
    for (const step of this.steps) line(step.id, (held) => this.row(step, held));
    if (this.error === "failed") line("\u0000retry", (held) => held ?? h("button", { class: "log-retry", "aria-label": `${words.failed} ${words.retry}`, onclick: () => void this.read() }, svg(AGAIN, words.retry), h("span", {}, words.failed)));
    else if (this.error === "offline") note(words.offline);
    else if (!answer) line("\u0000loading", (held) => held ?? h("p", { class: "log-note", role: "status", "aria-label": words.loading }, h("span", { class: "spinner", "aria-hidden": "true" })));
    else if (!this.steps.length && !answer.report) note(words.empty);
    this.lines = lines;
    const at = this.at;
    // Only what is new or gone moves: a line moved in the page loses a selection, and a list inside it its scroll.
    const keep = new Set<Element>(lines.values());
    for (const child of [...this.box.children]) if (!keep.has(child)) child.remove();
    let next = this.box.firstElementChild;
    for (const el of keep) {
      if (el === next) next = el.nextElementSibling;
      else this.box.insertBefore(el, next);
    }
    const report = answer?.report || null;
    if (report !== (this.report?.text ?? null)) {
      this.report?.el.remove();
      this.report = report ? { text: report, el: h("div", { class: "log-report", "aria-label": words.report }, ...this.owner.host.words(report)) } : null;
      if (this.report) this.body.append(this.report.el);
    }
    this.box.scrollTop = at ?? this.box.scrollHeight;
  }

  /** A step's line, `held` changed in place where it can be; a tap shows all of it. A worker's opens its own list under it. */
  private row(step: Step, held: HTMLElement | undefined, label?: string): HTMLElement {
    if (step.kind === "subagent" && step.worker) {
      return this.owner.of({ hostId: this.spec.hostId, botId: this.spec.botId, workerId: step.id, label: step.title, running: step.state === "running", icon: mark(step.state) }, this.key).el;
    }
    let row = held;
    if (row?.tagName !== "BUTTON") {
      const made = h("button", { "data-step": step.id, onclick: () => made.classList.toggle("all") }, h("span", { class: "log-title" }));
      row = made;
    }
    const cls = `log-row ${step.kind}${step.state === "failed" ? " failed" : ""}${row.classList.contains("all") ? " all" : ""}`;
    if (row.className !== cls) row.className = cls;
    if (label) row.setAttribute("aria-label", `${label}: ${step.title}`);
    const title = row.querySelector(".log-title")!;
    const dot = title.previousElementSibling;
    if (step.kind !== "tool" && step.kind !== "subagent") dot?.remove();
    else if (!dot) row.prepend(mark(step.state));
    else if (dot.className !== `log-mark ${step.state}`) dot.className = `log-mark ${step.state}`;
    if (title.textContent !== step.title) title.textContent = step.title;
    return row;
  }
}

export class WorkLogs {
  private readonly logs = new Map<string, Log>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(readonly host: LogHost, readonly words: LogWords) {}

  /** The list of that reply or worker (made when first drawn), as `spec` says it is now. `in`: the list it is inside. */
  of(spec: LogSpec, inside = ""): Log {
    const key = `${inside}|${spec.hostId}/${spec.botId}/${spec.messageId ?? `w:${spec.workerId}`}`;
    let log = this.logs.get(key);
    if (!log) { log = new Log(this, spec, key); this.logs.set(key, log); }
    log.update(spec);
    return log;
  }

  find(hostId: string, botId: string, id: string): Log | undefined { return this.logs.get(`|${hostId}/${botId}/${id}`); }

  holds(log: Log): boolean { return this.logs.get(log.key) === log; }

  /** After a redraw of the page: boxes it moved are scrolled back to where they were. */
  settle(): void { for (const log of this.logs.values()) log.settle(); }

  /** Reads go on only while a list is open and under way. */
  arm(): void {
    this.timer ??= setInterval(() => {
      const open = [...this.logs.values()].filter((log) => log.open);
      if (!open.length) { this.stop(); return; }
      if (this.host.visible()) for (const log of open) if (log.due) void log.read();
    }, POLL_MS);
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Another chat (or none): everything read is let go. */
  clear(): void {
    this.stop();
    this.logs.clear();
  }
}
