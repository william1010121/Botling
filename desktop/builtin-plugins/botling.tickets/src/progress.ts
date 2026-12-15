// One question's progress as a live card, after the research board's 任務線 rows (research-board lanes-view.js / css.js:
// the status chip, the 輪次 / 最佳 / ETA cells with small labels, 「N 分鐘前」, a dot that pulses on news). Folded, the card
// is one line: the chip, step x/y with its bar, the time left and the latest step. Open, it has its live area (the cells
// and the live slot, or a custom card in their place: `custom`) over every step on a timeline (done, now, still to come;
// a step that changed the total says so). A click toggles it; web.ts keeps the choice per ticket (memory.ts
// `progressMemory`). The ages, the time used and the time left keep moving between polls (`tickProgress`).
import type { Ticket } from "./store";
import { el, stamp, svgIcon } from "./dom";
import { type History, chartable, feed } from "./metrics";
import { spark, syncCharts } from "./chart";

export type Step = Ticket["steps"][number];

/**
 * What a live source says about the worker on one open question, for the slot under the steps. Nothing fills it yet
 * (the live source is a separate change); `null`, or no lines, no `reading` and no `best`, hides the slot.
 */
export type LiveTail = Readonly<{
  /** The newest lines of the worker's log, oldest first, one clean line each; the slot shows the last LIVE_LINES. */
  lines: readonly string[];
  /**
   * When these lines were read (ISO), or null: the app's last read of the source (or the push), not the log's last
   * write. The slot says 「N 分鐘前讀取」.
   */
  at: string | null;
  /** What the worker is reading or running now, one line, when known. */
  reading?: string | null;
  /** The most telling number so far, one short phrase (「Paddle CER 10.6%」), shown as the card's 最新 cell. */
  best?: string | null;
  /** A host the user has not allowed the app to read yet: the slot shows an allow button (it sends `pg-allow`). */
  approve?: string | null;
  /** Why the last read failed, when it did (the lines are then the last good read's). */
  error?: string | null;
}>;

/** Lines of the live tail the open card shows. */
export const LIVE_LINES = 6;
/** A running question whose last step is older than this says 久未更新 (the research board's lanes use the same). */
export const STALE_MS = 2 * 3_600_000;
/** Steps still to come drawn one per row; more are summed up in one row. */
const TODO_ROWS = 3;

const MINUTE = 60_000;
const parse = (step: string) => step.split("/").map(Number) as [number, number];
const time = (iso: string | null | undefined) => iso ? Date.parse(iso) : NaN;
const clock = (ms: number) => new Date(ms).toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export type Progress = {
  /** The step the question is on (the last one written) and the total it gave, 0 / 0 before any step. */
  at: number;
  total: number;
  /** How far the bar is, 0 to 1: the last step over its total, 1 once answered. */
  fraction: number;
  done: boolean;
  /** When its first step was written (ms since 1970), or null. */
  since: number | null;
  /**
   * When the question should be done, from the pace of the steps written since the total last changed (a new total
   * restarts the count, so a re-planned run is not timed by the old plan); null when that run has fewer than two steps.
   */
  until: number | null;
  /** From its first step to its answer, ms; null when not answered or unknown. */
  took: number | null;
};

/** The bar, the time used and the time left of a question's steps. */
export function progressOf(steps: readonly Step[], answeredAt: string | null): Progress {
  const first = steps[0], last = steps.at(-1);
  const done = answeredAt !== null;
  if (!first || !last) return { at: 0, total: 0, fraction: done ? 1 : 0, done, since: null, until: null, took: null };
  const [x, y] = parse(last.step);
  let start = steps.length - 1;
  while (start > 0 && parse(steps[start - 1]!.step)[1] === y) start--;
  const [x0] = parse(steps[start]!.step);
  const t0 = time(steps[start]!.at), t = time(last.at), since = time(first.at);
  const pace = x > x0 && t > t0 ? (t - t0) / (x - x0) : NaN;
  const until = !done && y > x && Number.isFinite(pace) ? t + (y - x) * pace : null;
  const took = done && since <= time(answeredAt) ? time(answeredAt) - since : null;
  return { at: x, total: y, fraction: done ? 1 : Math.min(1, x / y), done, since: Number.isFinite(since) ? since : null, until, took };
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

/** The time left before `until` in words (「剩約 8 分」, 「即將完成」), and whether it is already past. */
export function left(until: number, now = Date.now()) {
  const ms = until - now;
  if (ms <= 0) return { text: "超過預估", late: true };
  return { text: ms < MINUTE ? "即將完成" : "剩約 " + span(ms), late: false };
}

/** Brings every age, time used and time left under `root` up to `now` without a redraw (the poll calls it each tick). */
export function tickProgress(root: ParentNode, now = Date.now()) {
  const put = (node: HTMLElement, text: string) => { if (node.textContent !== text) node.textContent = text; };
  for (const node of root.querySelectorAll<HTMLElement>("[data-ago]")) put(node, ago(node.dataset.ago!, now));
  for (const node of root.querySelectorAll<HTMLElement>("[data-since]")) put(node, span(now - Number(node.dataset.since)));
  for (const node of root.querySelectorAll<HTMLElement>("[data-until]")) {
    const { text, late } = left(Number(node.dataset.until), now);
    put(node, text);
    node.classList.toggle("late", late);
  }
}

export type ProgressView = Readonly<{
  /** `T-xx:n`: names the open card for aria-controls. */
  key: string;
  n: number;
  steps: readonly Step[];
  /** When the question was answered, or null while it is open. */
  answeredAt: string | null;
  open: boolean;
  toggle(): void;
  /** A new step came since the last draw: the dot pulses once. */
  pulse: boolean;
  /** What the card says before any step (「已指派，等待首次回報」); the worker and the queue, while open. */
  waiting: string;
  worker: string | null;
  taskId: string | null;
  queued: boolean;
  live: LiveTail | null;
  /** The points kept from every send of the live source (metrics.ts `feed`); absent, read from `live`'s lines alone. */
  history?: History | null;
  /**
   * A card from elsewhere for a running question's live area (later: the worker's own live progress card, its HTML
   * shown by the app in a sandboxed frame). Given, it takes the place of the default area (the cells and the live tail)
   * under the same line and above the same steps; null or absent draws the default.
   */
  custom?: HTMLElement | null;
  now?: number;
}>;

/** Characters a step's short label keeps; the full note is its tooltip and opens under the step on a click. */
export const LABEL_CHARS = 22;

/** How far past LABEL_CHARS a label runs on to end a number or word it would otherwise cut. */
const LABEL_STRETCH = 10;

/**
 * A step's note cut to one short label, whatever its length (workers are not asked to write short notes): its first
 * sentence, about LABEL_CHARS characters. It never cuts inside a number or a Latin word: a number is shown whole, as it
 * was written (「0.11331 bpp」, never 「0.113…」); a word too long to finish is left out.
 */
export function shortNote(note: string) {
  const first = note.split(/[。；;\n]/)[0]!.trim() || note.trim();
  const chars = Array.from(first);
  if (chars.length <= LABEL_CHARS) return first;
  // Part of one token: Latin letters, digits and what joins them (0.11331, 10,000, +0.00012, v3b, zero-init, 45%, 17:04).
  const token = (i: number) => {
    const c = chars[i];
    if (c === undefined) return false;
    if (c === ",") return /\d/.test(chars[i - 1] ?? "") && /\d/.test(chars[i + 1] ?? "");
    return /[A-Za-z0-9._%+\-/:]/.test(c);
  };
  let end = LABEL_CHARS - 1;
  if (token(end - 1) && token(end)) {
    let after = end, before = end;
    while (token(after)) after++;
    while (before > 0 && token(before - 1)) before--;
    end = after - end <= LABEL_STRETCH || before === 0 ? after : before;
  }
  if (end >= chars.length) return first;
  return chars.slice(0, end).join("").replace(/[\s，,、：:（(]+$/u, "") + "…";
}

/** An age that keeps counting: 「3 分鐘前」. */
function agoNode(iso: string, now: number, cls = "pg-ago") {
  const node = el("time", cls, ago(iso, now));
  node.dataset.ago = iso;
  node.dateTime = iso;
  node.title = new Date(iso).toLocaleString();
  return node;
}

/** One cell of the card's strip, as a lane's 輪次 / 最佳 / ETA: a small label over a large value (or —). */
function cell(cls: string, label: string, value: Node | string | null) {
  const node = el("span", "pg-cell " + cls + (value === null ? " nil" : ""));
  const shown = el("span", "v");
  shown.append(value ?? el("i", "pg-nil", "—"));
  node.append(el("em", "", label), shown);
  return node;
}

/** The bar of a step; its tooltip is the step as written (「6/7」), not a percentage. */
function bar(fraction: number, step: string) {
  const node = el("span", "pg-bar"), fill = el("i");
  fill.style.width = fraction * 100 + "%";
  node.append(fill);
  node.title = step;
  return node;
}

function etaNode(state: Progress, now: number) {
  if (state.until === null) return null;
  const { text, late } = left(state.until, now);
  const node = el("span", late ? "pg-eta late" : "pg-eta", text);
  node.dataset.until = String(Math.round(state.until));
  node.title = "依這一輪步驟的速度估計，約 " + clock(state.until) + " 完成";
  return node;
}

/**
 * Questions (`T-xx:n`) whose live slot shows the raw log instead of its charts. Module state: kept for as long as the
 * panel's page is loaded, across its mounts and redraws; a reload forgets it.
 */
const rawKeys = new Set<string>();

/** The text a node shows and its tooltip, set only when they change. */
function show(node: HTMLElement, text: string | null | undefined, title = text) {
  node.hidden = !text;
  if (node.textContent !== (text ?? "")) node.textContent = text ?? "";
  if (node.title !== (title ?? "")) node.title = title ?? "";
}

/**
 * The live slot's first row, built once and brought up to date in place on each reading (so a focused button keeps its
 * focus): 即時, what the worker runs, a read error, when the source was last read (「剛剛讀取」: the app's read, not the
 * log's last write), the allow button while the host is not allowed, and, with charts, the raw-log toggle.
 */
function syncHead(slot: HTMLElement, key: string, live: LiveTail, charts: boolean, now: number) {
  let head = slot.querySelector<HTMLElement>(".pg-live-head");
  if (!head) {
    head = el("div", "pg-live-head");
    const read = el("span", "pg-read");
    read.append(el("time"), "讀取");
    read.title = "Botling 上次讀這個進度來源的時間（不是 log 最後寫入的時間）";
    head.append(el("i", "pg-dot"), el("span", "lbl", "即時"), el("span", "reading clip"), el("span", "pg-err clip"),
      el("span", "gap"), read);
    slot.prepend(head);
  }
  show(head.querySelector<HTMLElement>(".reading")!, live.reading);
  show(head.querySelector<HTMLElement>(".pg-err")!, live.error ? "讀取失敗：" + live.error : null);
  const read = head.querySelector<HTMLElement>(".pg-read")!, time = read.querySelector("time")!;
  read.hidden = !live.at;
  if (live.at) {
    if (time.dataset.ago !== live.at) {
      time.dataset.ago = time.dateTime = live.at;
      time.title = new Date(live.at).toLocaleString();
    }
    const text = ago(live.at, now);
    if (time.textContent !== text) time.textContent = text;
  }
  let allow = head.querySelector<HTMLButtonElement>(".pg-allow");
  if (live.approve) {
    if (!allow) {
      const button = allow = el("button", "pg-allow");
      button.type = "button";
      button.title = "允許 Botling 在工單顯示時唯讀這台主機上的進度檔";
      // The panel (web.ts) asks on the app's sheet; nothing is read before the user allows it.
      button.onclick = () => button.dispatchEvent(new CustomEvent("pg-allow", { bubbles: true, detail: key }));
      head.append(button);
    }
    show(allow, "允許讀取 " + live.approve, allow.title);
  } else allow?.remove();
  let toggle = head.querySelector<HTMLButtonElement>(".pg-raw");
  if (charts && !toggle) {
    const button = toggle = el("button", "pg-raw");
    button.type = "button";
    button.append(svgIcon("doc", 14));
    button.setAttribute("aria-label", "原始紀錄");
    button.onclick = () => {
      const on = !rawKeys.delete(key);
      if (on) rawKeys.add(key);
      rawState(button, on);
      button.closest(".pg-live")?.classList.toggle("raw", on);
    };
    head.append(button);
  } else if (!charts) toggle?.remove();
  if (toggle && charts) rawState(toggle, rawKeys.has(key));
  return head;
}

function rawState(toggle: HTMLElement, on: boolean) {
  toggle.setAttribute("aria-pressed", String(on));
  toggle.title = on ? "回到圖表" : "看原始紀錄";
}

/**
 * Brings `slot` to what the live source says, in place: the head, one chart per repeated number (charts already drawn
 * move to their new points), and the newest lines of the log, shown when nothing repeats or on the raw-log toggle.
 */
function fillLive(slot: HTMLElement, key: string, live: LiveTail, history: History | null, now: number) {
  const series = chartable(history), lines = live.lines.slice(-LIVE_LINES);
  const head = syncHead(slot, key, live, series.length > 0, now);
  let box = slot.querySelector<HTMLElement>(".pg-charts");
  if (series.length) {
    if (!box) {
      box = el("div", "pg-charts");
      head.after(box);
    }
    syncCharts(box, series);
  } else box?.remove();
  let pre = slot.querySelector("pre");
  if (lines.length) {
    if (!pre) slot.append(pre = el("pre"));
    if (pre.textContent !== lines.join("\n")) pre.textContent = lines.join("\n");
  } else pre?.remove();
  slot.classList.toggle("raw", series.length > 0 && rawKeys.has(key));
}

/** Whether the live source says anything the slot shows. */
const says = (live: LiveTail | null): live is LiveTail => !!live && (live.lines.length > 0 || !!live.reading || !!live.approve || !!live.error);

/** The live slot, or null when the live source says nothing. */
function liveSlot(key: string, live: LiveTail | null, history: History | null, now: number) {
  if (!says(live)) return null;
  const slot = el("div", "pg-live");
  fillLive(slot, key, live, history, now);
  return slot;
}

/** The points of `live`'s lines alone, when no history was kept for it. */
const historyOf = (live: LiveTail | null) => live ? feed(null, live.lines) : null;

/** The folded line's sparkline of the first repeated number, or null. */
const sparkOf = (history: History | null) => {
  const first = chartable(history)[0];
  return first ? spark(first) : null;
};

/**
 * Puts `live` (and the points kept from it, `history`) into the card of question `key` (`T-xx:n`) under `root` in place,
 * without a redraw: open, the live slot appears, changes (its charts move to the new points) or goes, and the 最新 cell
 * follows; folded, its sparkline does. An answered card, one with a custom live area, or none, is left alone (its next
 * draw reads the live map).
 */
export function patchLive(root: ParentNode, key: string, live: LiveTail | null, history = historyOf(live), now = Date.now()) {
  const card = [...root.querySelectorAll<HTMLElement>(".pg:not(.done)")].find(node => node.dataset.key === key);
  if (!card) return;
  const put = (old: Element | null, next: HTMLElement | null, into: Element | null) => {
    if (old && next) old.replaceWith(next);
    else if (old) old.remove();
    else if (next) into?.append(next);
  };
  if (!card.classList.contains("open")) {
    const line = card.querySelector(".pg-line"), old = line?.querySelector(".pg-spark") ?? null, next = sparkOf(history);
    if (old && next) old.replaceWith(next);
    else if (old) old.remove();
    else if (next) line?.querySelector(".pg-note")?.before(next);
    return;
  }
  const body = card.querySelector(".pg-body");
  if (!body || body.querySelector(".pg-now.custom")) return;
  let area = body.querySelector(".pg-now");
  if (!area) {
    area = el("div", "pg-now");
    body.prepend(area);
  }
  const slot = area.querySelector<HTMLElement>(".pg-live");
  if (slot && says(live)) fillLive(slot, key, live, history, now);
  else put(slot, liveSlot(key, live, history, now), area);
  // The 最新 cell follows the push as well.
  put(area.querySelector(".pg-kv .c-best"), live?.best ? cell("c-best", "最新", live.best) : null, area.querySelector(".pg-kv"));
}

const ICON = { done: "check", now: null, todo: null } as const;

/** One step on the timeline: its icon, number and short label; a click shows its full note under it. */
function stepRow(cls: "done" | "now" | "todo", number: string, note: string, at?: string, retotal?: string) {
  const row = el("li", "pg-step " + cls);
  const mark = el("span", "pg-ic " + cls);
  mark.setAttribute("aria-label", cls === "done" ? "完成" : cls === "now" ? "進行中" : "還沒開始");
  const icon = ICON[cls];
  if (icon) mark.append(svgIcon(icon, 13));
  const label = shortNote(note);
  const text = el("span", "note clip", label);
  row.append(mark, el("span", "n", number), text);
  if (retotal) {
    const tag = el("span", "pg-retotal");
    tag.append(svgIcon("refresh", 12));
    tag.title = retotal;
    tag.setAttribute("aria-label", retotal);
    row.append(tag);
  } else row.append(el("span"));
  row.append(at ? stamp(at) : el("span"));
  if (label !== note.trim()) {
    row.title = note;
    row.classList.add("more");
    const full = el("p", "full", note);
    full.hidden = true;
    row.append(full);
    row.onclick = () => { full.hidden = !full.hidden; row.classList.toggle("shown", !full.hidden); };
  }
  return row;
}

/** The status chip, as a lane's: 研究中 / 已答 / 等待 / 排隊中. */
function chip(state: Progress, hasSteps: boolean, queued: boolean, pulse: boolean) {
  const kind = state.done ? "done" : queued || !hasSteps ? "waiting" : "running";
  const node = el("span", "pg-chip " + kind);
  // Its dot is the card's live mark: it pulses once on a new step, as a research board card's on a refresh.
  node.append(el("i", "pg-dot" + (kind === "waiting" ? " wait" : "") + (pulse ? " pulse" : "")),
    state.done ? "已答" : queued ? "排隊中" : hasSteps ? "研究中" : "等待");
  return node;
}

/** The progress card of one question: its line (the toggle) and, open, its cells, timeline and live slot. */
export function drawProgress(view: ProgressView) {
  const now = view.now ?? Date.now();
  const steps = view.steps, last = steps.at(-1);
  const state = progressOf(steps, view.answeredAt);
  const stale = !state.done && !!last && now - time(last.at) > STALE_MS;
  const history = state.done ? null : view.history ?? historyOf(view.live);
  const card = el("div", "pg" + (view.open ? " open" : "") + (state.done ? " done" : "") + (stale ? " stale" : ""));
  card.dataset.key = view.key;
  // The line is the toggle; its words are its name (no aria-label over them: the time left and the step are read).
  const head = el("button", "pg-line");
  head.type = "button";
  head.onclick = view.toggle;
  head.setAttribute("aria-expanded", String(view.open));
  const bodyId = "pg-" + view.key.replace(/[^A-Za-z0-9_-]/g, "-");
  head.setAttribute("aria-controls", bodyId);
  head.title = (view.open ? "收起" : "展開") + " Q" + view.n + " 的進度";
  const chev = svgIcon("chevronRight", 13);
  chev.classList.add("chev");
  head.append(chev, chip(state, !!last, view.queued, view.pulse));
  if (!view.open) {
    // Folded: one line, as a lane row: x/y, the bar, the time left (or used), the latest step's short label.
    if (last) {
      head.append(el("span", "pg-num", state.done ? steps.length + " 步" : last.step), bar(state.fraction, last.step));
      const eta = state.done ? null : etaNode(state, now);
      if (eta) head.append(eta);
      else if (state.took !== null) head.append(el("span", "pg-eta", "用時 " + span(state.took)));
      // A live source's first repeated number, as a sparkline with its latest value.
      const line = state.done ? null : sparkOf(history);
      if (line) head.append(line);
      const note = el("span", "pg-note clip", shortNote(last.note));
      note.title = last.note;
      head.append(note);
    } else head.append(el("span", "pg-note clip", view.waiting));
  } else if (!state.done && view.worker) {
    const worker = el("span", "worker clip", view.worker);
    worker.title = view.worker + (view.taskId ? " · task_id " + view.taskId : "");
    head.append(worker);
  }
  head.append(el("span", "gap"));
  if (stale) {
    const mark = el("span", "pg-stale", "久未更新");
    mark.title = "研究中，但超過 2 小時沒有新步驟";
    head.append(mark);
  }
  if (last && !state.done) head.append(agoNode(last.at, now));
  card.append(head);
  if (!view.open) return card;

  const body = el("div", "pg-body");
  body.id = bodyId;
  // The live area: what the question is doing now. The card's own (the cells and the live tail) by default, or a custom
  // card in its place; the line above (fold, chip, time) and the steps below stay the panel's.
  const area = el("div", "pg-now");
  body.append(area);
  if (view.custom && !state.done) {
    area.classList.add("custom");
    area.append(view.custom);
  } else if (last) {
    // Numbers as cells, not sentences: 步驟 (with its bar), 已用 / 用時, 預估 (running), 最新 (from a live source only).
    const strip = el("div", "pg-kv");
    const stepCell = cell("c-step", "步驟", state.done ? steps.length + " 步" : last.step);
    stepCell.append(bar(state.fraction, last.step));
    let used: HTMLElement | null = null;
    if (state.done && state.took !== null) used = el("span", "", span(state.took));
    else if (!state.done && state.since !== null) {
      used = el("span", "", span(now - state.since));
      used.dataset.since = String(state.since);
    }
    strip.append(stepCell, cell("c-used", state.done ? "用時" : "已用", used));
    if (!state.done) strip.append(cell("c-eta", "預估", etaNode(state, now)));
    const best = state.done ? null : view.live?.best;
    if (best) strip.append(cell("c-best", "最新", best));
    if (state.done) strip.append(cell("c-upd", "答於", stamp(view.answeredAt!)));
    area.append(strip);
  }
  const slot = state.done || area.classList.contains("custom") ? null : liveSlot(view.key, view.live, history, now);
  if (slot) area.append(slot);
  if (!area.childElementCount) area.remove();
  const list = el("ol", "pg-steps");
  steps.forEach((step, index) => {
    const current = !state.done && index === steps.length - 1;
    const before = index ? parse(steps[index - 1]!.step)[1] : null, total = parse(step.step)[1];
    list.append(stepRow(current ? "now" : "done", step.step, step.note, step.at,
      before !== null && before !== total ? "總步數 " + before + " → " + total : undefined));
  });
  if (!state.done && last) {
    const todo = Array.from({ length: Math.max(0, state.total - state.at) }, (_, i) => state.at + i + 1);
    for (const number of todo.slice(0, TODO_ROWS)) list.append(stepRow("todo", number + "/" + state.total, ""));
    if (todo.length > TODO_ROWS) list.append(stepRow("todo", "", "還有 " + (todo.length - TODO_ROWS) + " 步"));
  }
  if (!steps.length) list.append(stepRow("now", "", view.waiting));
  body.append(list);
  card.append(body);
  return card;
}
