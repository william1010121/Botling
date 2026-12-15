// One question's progress, drawn like the chat's 「已處理 · N 個步驟」 row: folded to one line (the step it is on, a bar
// and the time left when the steps' pace gives one), or open with every step (done, now, still to come) and the live
// slot under them. A click toggles it; web.ts keeps the choice per ticket (memory.ts `progressMemory`). The live look
// (a dot that pulses when a new step arrives, 「N 分鐘前」 that keeps counting) follows the research board's cards.
import type { Ticket } from "./store";
import { el, stamp, svgIcon } from "./dom";

export type Step = Ticket["steps"][number];

/**
 * What a live source says about the worker on one open question, for the slot under the steps. Nothing fills it yet
 * (the live source is a separate change); `null`, or no lines and no `reading`, hides the slot.
 */
export type LiveTail = Readonly<{
  /** The newest lines of the worker's log, oldest first, one clean line each; the slot shows the last LIVE_LINES. */
  lines: readonly string[];
  /** When the newest line was written (ISO), or null. */
  at: string | null;
  /** What the worker is reading or running now, one line, when known. */
  reading?: string | null;
}>;

/** Lines of the live tail the open view shows. */
export const LIVE_LINES = 6;
/** Steps still to come drawn one per row; more are summed up in one row. */
const TODO_ROWS = 3;

const MINUTE = 60_000;
const parse = (step: string) => step.split("/").map(Number) as [number, number];
const time = (iso: string | null | undefined) => iso ? Date.parse(iso) : NaN;

export type Progress = {
  /** The step the question is on (the last one written) and the total it gave, 0 / 0 before any step. */
  at: number;
  total: number;
  /** How far the bar is, 0 to 1: the last step over its total, 1 once answered. */
  fraction: number;
  done: boolean;
  /** When the question should be done (ms since 1970), from the pace of its steps so far; null when they give none. */
  until: number | null;
  /** From its first step to its answer, ms; null when not answered or unknown. */
  took: number | null;
};

/**
 * The bar and the time left of a question's steps. The pace is the time from its first step to its last over the steps
 * between them, so it needs two steps with different numbers; the steps still to come (the last step's total minus its
 * number) at that pace, counted from the last step, give `until`.
 */
export function progressOf(steps: readonly Step[], answeredAt: string | null): Progress {
  const first = steps[0], last = steps.at(-1);
  const done = answeredAt !== null;
  if (!first || !last) return { at: 0, total: 0, fraction: done ? 1 : 0, done, until: null, took: null };
  const [x0] = parse(first.step), [x, y] = parse(last.step);
  const t0 = time(first.at), t = time(last.at);
  const pace = x > x0 && t > t0 ? (t - t0) / (x - x0) : NaN;
  const until = !done && y > x && Number.isFinite(pace) ? t + (y - x) * pace : null;
  const took = done && t0 <= time(answeredAt) ? time(answeredAt) - t0 : null;
  return { at: x, total: y, fraction: done ? 1 : Math.min(1, x / y), done, until, took };
}

/** A length of time in words: 「不到 1 分」, 「12 分」, 「1 小時 5 分」. */
export function span(ms: number) {
  if (ms < MINUTE) return "不到 1 分";
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 60) return minutes + " 分";
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return hours + " 小時" + (rest ? " " + rest + " 分" : "");
}

/** How long ago `iso` was: 「剛剛」, 「3 分鐘前」, 「2 小時前」, 「4 天前」. */
export function ago(iso: string, now = Date.now()) {
  const ms = now - time(iso);
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return "剛剛";
  if (minutes < 60) return minutes + " 分鐘前";
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? hours + " 小時前" : Math.floor(hours / 24) + " 天前";
}

/** The time left before `until` in words, and whether it is already past. */
export function left(until: number, now = Date.now()) {
  const ms = until - now;
  return ms > 0 ? { text: "剩約 " + span(ms), late: false } : { text: "超過預估", late: true };
}

/** Brings every 「N 分鐘前」 and 「剩約 N 分」 under `root` up to `now` without a redraw (the poll calls it each tick). */
export function tickProgress(root: ParentNode, now = Date.now()) {
  for (const node of root.querySelectorAll<HTMLElement>("[data-ago]")) {
    const text = ago(node.dataset.ago!, now);
    if (node.textContent !== text) node.textContent = text;
  }
  for (const node of root.querySelectorAll<HTMLElement>("[data-until]")) {
    const { text, late } = left(Number(node.dataset.until), now);
    if (node.textContent !== text) node.textContent = text;
    node.classList.toggle("late", late);
  }
}

export type ProgressView = Readonly<{
  /** `T-xx:n`: names the open view for aria-controls. */
  key: string;
  n: number;
  steps: readonly Step[];
  /** When the question was answered, or null while it is open. */
  answeredAt: string | null;
  open: boolean;
  toggle(): void;
  /** A new step came since the last draw: the dot pulses once. */
  pulse: boolean;
  /** What the line says before any step (「已指派，等待首次回報」); the worker and the queue, while open. */
  waiting: string;
  worker: string | null;
  taskId: string | null;
  queued: boolean;
  live: LiveTail | null;
  now?: number;
}>;

function liveSlot(live: LiveTail | null, now: number) {
  const lines = live?.lines.slice(-LIVE_LINES) ?? [];
  if (!live || (!lines.length && !live.reading)) return null;
  const slot = el("div", "pg-live");
  const head = el("div", "pg-live-head");
  head.append(el("i", "pg-dot"), el("span", "lbl", "即時"));
  if (live.reading) {
    const reading = el("span", "reading clip", live.reading);
    reading.title = live.reading;
    head.append(reading);
  }
  if (live.at) {
    const when = el("time", "pg-ago", ago(live.at, now));
    when.dataset.ago = live.at;
    when.dateTime = live.at;
    head.append(el("span", "gap"), when);
  }
  slot.append(head);
  if (lines.length) slot.append(el("pre", "", lines.join("\n")));
  return slot;
}

function stepRow(cls: "done" | "now" | "todo", number: string, note: string, at?: string) {
  const row = el("li", "pg-step " + cls);
  const mark = el("span", "pg-ic " + cls);
  mark.setAttribute("aria-label", cls === "done" ? "完成" : cls === "now" ? "進行中" : "還沒開始");
  if (cls === "done") mark.textContent = "•";
  row.append(mark, el("span", "n", number), el("span", "note", note));
  if (at) row.append(stamp(at));
  return row;
}

/** The progress block of one question: the line that toggles, and the open view under it. */
export function drawProgress(view: ProgressView) {
  const now = view.now ?? Date.now();
  const state = progressOf(view.steps, view.answeredAt);
  const last = view.steps.at(-1);
  const block = el("div", "pg" + (view.open ? " open" : "") + (state.done ? " done" : ""));
  const line = el("button", "pg-line");
  line.type = "button";
  line.onclick = view.toggle;
  line.setAttribute("aria-expanded", String(view.open));
  const bodyId = "pg-" + view.key.replace(/[^A-Za-z0-9_-]/g, "-");
  line.setAttribute("aria-controls", bodyId);
  const chev = svgIcon("chevronRight", 12);
  chev.classList.add("chev");
  line.append(chev);
  if (state.done) {
    const ok = el("span", "pg-ok");
    ok.append(svgIcon("check", 13));
    line.append(ok);
  } else line.append(el("i", "pg-dot" + (last ? "" : " wait") + (view.pulse ? " pulse" : "")));
  let label = "Q" + view.n + " 進度";
  if (last) {
    const words = state.done ? view.steps.length + " 個步驟" : "步驟 " + last.step;
    const bar = el("span", "pg-bar");
    const fill = el("i");
    fill.style.width = Math.round(state.fraction * 100) + "%";
    bar.append(fill);
    bar.title = Math.round(state.fraction * 100) + "%";
    line.append(el("span", "pg-num", words), bar);
    label += "：" + words;
    if (state.until !== null) {
      const { text, late } = left(state.until, now);
      const eta = el("span", late ? "pg-eta late" : "pg-eta", text);
      eta.dataset.until = String(Math.round(state.until));
      eta.title = "依目前步驟的速度估計，預計 " + new Date(state.until).toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) + " 完成";
      line.append(eta);
    } else if (state.took !== null) line.append(el("span", "pg-eta", "用時 " + span(state.took)));
    const note = el("span", "pg-note clip", last.note);
    line.append(note);
    if (!state.done) {
      const when = el("time", "pg-ago", ago(last.at, now));
      when.dataset.ago = last.at;
      when.dateTime = last.at;
      when.title = "最新一步寫於 " + new Date(last.at).toLocaleString();
      line.append(when);
    }
  } else {
    line.append(el("span", "pg-note clip", view.waiting));
    label += "：" + view.waiting;
  }
  if (!state.done && view.queued) {
    const queued = el("span", "state queued");
    queued.append(svgIcon("queue", 13), "排隊中");
    line.append(queued);
  }
  if (!state.done && view.worker) line.append(el("span", "worker clip", view.worker));
  line.title = (view.open ? "收起 " : "展開 ") + label;
  line.setAttribute("aria-label", line.title);
  block.append(line);
  if (!view.open) return block;

  const body = el("div", "pg-body");
  body.id = bodyId;
  const list = el("ol", "pg-steps");
  view.steps.forEach((step, index) => {
    const current = !state.done && index === view.steps.length - 1;
    list.append(stepRow(current ? "now" : "done", step.step, step.note, step.at));
  });
  if (!state.done && last) {
    const todo = Array.from({ length: Math.max(0, state.total - state.at) }, (_, i) => state.at + i + 1);
    for (const number of todo.slice(0, TODO_ROWS)) list.append(stepRow("todo", number + "/" + state.total, ""));
    if (todo.length > TODO_ROWS) list.append(stepRow("todo", "", "還有 " + (todo.length - TODO_ROWS) + " 步"));
  }
  if (!view.steps.length) list.append(stepRow("now", "", view.waiting));
  body.append(list);
  const slot = state.done ? null : liveSlot(view.live, now);
  if (slot) body.append(slot);
  if (!state.done && view.worker) {
    const meta = el("div", "pg-meta");
    meta.append(svgIcon("workers", 13), el("span", "clip", view.worker));
    if (view.taskId) {
      const task = el("span", "task clip", view.taskId);
      task.title = "任務識別碼";
      meta.append(task);
    }
    body.append(meta);
  }
  block.append(body);
  return block;
}
