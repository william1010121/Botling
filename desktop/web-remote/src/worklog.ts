// Remote v1 page (docs/remote-v1.md): the steps of a reply or of a worker (`work.read`), opened in place and closed again.
// One drawing for both: a head line, then a box of bounded height with a line per step, the newest at its foot. Nothing is
// read before it is opened; a list still being worked on is read again while it is in the page. Each list keeps its own
// elements, so a redraw of the chat moves them and leaves what is open, and where it is scrolled, as it was. For reading
// only.
import { h, svg } from "./dom";

export interface Step { id: string; kind: "tool" | "text" | "subagent" | "message"; title: string; state: "running" | "done" | "failed"; worker?: boolean }
export interface WorkAnswer { botId: string; steps: Step[]; more: boolean; running: boolean; task?: string; report?: string | null }

/** What one list is of. */
export interface LogSpec {
  hostId: string; botId: string;
  messageId?: string; workerId?: string;
  /** The head line, and what stands before and after its words. */
  label: string; icon?: Node | null; after?: Node | null;
  /** Its work is under way: a spinner on the head, and the list is read again while open. */
  running: boolean;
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

class Log {
  readonly el: HTMLElement;
  private readonly head: HTMLButtonElement;
  private readonly label = h("span", { class: "log-label" });
  private readonly lead = h("span", { class: "log-lead" });
  private readonly tail = h("span", { class: "log-tail" });
  private readonly body = h("div", { class: "log-body" });
  private readonly box = h("div", { class: "log-box" });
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
    this.head = h("button", { class: "log-head", "aria-expanded": "false", onclick: () => this.toggle() }, svg(CHEVRON, ""), this.lead, this.label, this.tail);
    this.box.addEventListener("scroll", () => { this.at = this.box.scrollHeight - this.box.scrollTop - this.box.clientHeight < FOOT ? null : this.box.scrollTop; }, { passive: true });
    this.body.hidden = true;
    this.el = h("div", { class: "log", "data-own": key }, this.head, this.body);
  }

  update(spec: LogSpec): void {
    this.spec = spec;
    if (this.label.textContent !== spec.label) this.label.textContent = spec.label;
    this.head.title = spec.label;
    this.head.classList.toggle("running", spec.running);
    this.lead.replaceChildren(...(spec.icon ? [spec.icon] : []));
    this.tail.replaceChildren(...(spec.after ? [spec.after] : []));
    // It finished while open: one more read brings how.
    if (this.open && this.wasRunning && !spec.running) void this.read();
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

  /** Under way and on screen: to be read again. */
  get due(): boolean { return this.open && this.el.isConnected && (this.spec.running || this.answer?.running === true); }

  /** Where the box was: a box moved in the page starts at its top again. */
  settle(): void {
    if (this.open) this.box.scrollTop = this.at ?? this.box.scrollHeight;
  }

  async read(earlier = false): Promise<void> {
    if (this.busy) return;
    if (!this.owner.host.live(this.spec.hostId)) {
      if (!this.answer) { this.error = "offline"; this.draw(); }
      return;
    }
    const step = earlier ? this.steps[0]?.id : undefined;
    this.busy = true;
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
    const note = (text: string) => h("p", { class: "log-note", role: "status" }, text);
    const rows: Node[] = [];
    if (answer?.task) rows.push(this.row({ id: "task", kind: "message", title: answer.task, state: "done" }, words.task));
    if (this.more) rows.push(h("button", { class: "log-more", title: words.earlier, "aria-label": words.earlier, onclick: () => void this.read(true) }, svg(UP, words.earlier)));
    rows.push(...this.steps.map((step) => this.row(step)));
    if (this.error === "failed") rows.push(h("button", { class: "log-retry", "aria-label": `${words.failed} ${words.retry}`, onclick: () => void this.read() }, svg(AGAIN, words.retry), h("span", {}, words.failed)));
    else if (this.error === "offline") rows.push(note(words.offline));
    else if (!answer) rows.push(h("p", { class: "log-note", role: "status", "aria-label": words.loading }, h("span", { class: "spinner", "aria-hidden": "true" })));
    else if (!this.steps.length && !answer.report) rows.push(note(words.empty));
    const report = answer?.report ? h("div", { class: "log-report", "aria-label": words.report }, ...this.owner.host.words(answer.report)) : null;
    const at = this.at;
    this.box.replaceChildren(...rows);
    this.body.replaceChildren(this.box, ...(report ? [report] : []));
    this.box.scrollTop = at ?? this.box.scrollHeight;
  }

  /** A step's line; a tap shows all of it. A worker's opens its own list under it. */
  private row(step: Step, label?: string): Node {
    if (step.kind === "subagent" && step.worker) {
      const log = this.owner.of({ hostId: this.spec.hostId, botId: this.spec.botId, workerId: step.id, label: step.title, running: step.state === "running", icon: mark(step.state) }, this.key);
      return log.el;
    }
    const row = h("button", { class: `log-row ${step.kind}${step.state === "failed" ? " failed" : ""}`, "data-step": step.id, ...(label ? { "aria-label": `${label}: ${step.title}` } : {}), onclick: () => row.classList.toggle("all") },
      step.kind === "tool" || step.kind === "subagent" ? mark(step.state) : null, h("span", { class: "log-title" }, step.title));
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
