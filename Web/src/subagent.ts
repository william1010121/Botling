import { enhancePlotBlocks } from "./markdown-cards";
import { subagentSpeedElement } from "./subagent-speed";
import { post } from "./bridge";
import { t, type Key } from "./i18n";
import { queuedBadge } from "./util";
import { renderMarkdown } from "./markdown";
import { foldedRun, liveElement, statusWord } from "./steps";
import { iconButton, icon } from "./inline-card";
import type { MessageView, StepView, SubagentHeaderView, SubagentWaitingOn } from "./types";
import { satelliteHostBadge } from "./satellite-host";

/**
 * A subagent's view, read only (there is nothing to type to it): a header with its bot › its
 * title and what runs it; what its bot sent it (its task, later SendMessage messages) as compact
 * boxes "From Main · 15:58", in order; its work one line per step, dense and monospace, each run
 * of steps between what it said folded to one "N steps" line as in the main chat (the run under
 * way stays in sight), a command's output folded until its line is clicked; what it said, and
 * its report at the end, as prose.
 */

/** One line of the subagent's conversation. */
export function subagentMessageElement(message: MessageView): HTMLElement {
  const row = document.createElement("div");
  row.dataset.id = message.id;
  if (message.role === "user") {
    row.className = "row sub-from";
    const label = document.createElement("div");
    label.className = "sub-from-label";
    const who = document.createElement("span");
    who.className = "who";
    who.textContent = message.speaker ?? t("subagent.you");
    // "From {bot}" in the page's language, with the name set apart.
    const [before, after = ""] = t("subagent.from", { bot: "\u0000" }).split("\u0000");
    label.append(before, who, after, message.time ? ` · ${message.time}` : "");
    if (message.queued) label.append(queuedBadge(message.queuedOn ? { label: t("subagent.notDelivered"), hint: t("subagent.notDeliveredOn", { what: waitingWhat(message.queuedOn) }) } : undefined));
    const body = document.createElement("div");
    body.className = "sub-from-body markdown";
    body.innerHTML = renderMarkdown(message.text);
    row.append(label, body);
    return row;
  }
  row.className = `row sub-work${message.role === "error" ? " error" : ""}`;
  if (message.steps?.length) row.append(foldedRun(`subagent:${message.id}`, message.steps, false));
  if (message.text.trim()) row.append(prose(message.text, message.role === "error"));
  return row;
}

/** What its undelivered words wait for: "background command: Write deploy record…". */
export function waitingWhat(on: SubagentWaitingOn): string {
  if (on.kind === "apiRetry") return on.title;
  if (on.kind === "monitorRunning") return t("subagent.wait.monitor", { title: on.title });
  return on.kind === "process" ? t("subagent.wait.process") : t(`subagent.wait.${on.kind}` as Key, { title: on.title });
}

/** The status line or hint for it: words not delivered yet, or (apiRetry) the retry line itself. */
export function waitingNote(on: SubagentWaitingOn): string {
  // Its own Monitor runs: the run is at work, no words wait for anything.
  if (on.kind === "monitorRunning") return t("subagent.monitorRunningNote");
  // Its own background command runs and holds its report (claude-workers.ts `monitorChanged`): no words wait (`queued` 0).
  if (on.kind === "command" && on.queued === 0) return t("subagent.commandRunningNote");
  return on.kind === "apiRetry" ? on.title : t("subagent.notDeliveredOn", { what: waitingWhat(on) });
}

/** How long it has waited: "25 min", "1 h 5 min". */
export function waitedFor(on: SubagentWaitingOn, now = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - on.since) / 60_000);
  if (minutes < 1) return t("subagent.underMinute");
  return minutes < 60 ? t("subagent.minutes", { n: String(minutes) }) : t("subagent.hours", { h: String(Math.floor(minutes / 60)), m: String(minutes % 60) });
}

/** The header's line: "Waiting for background command: Write deploy record… · 25 min". */
export function waitingLine(on: SubagentWaitingOn, now = Date.now()): string {
  // Waiting to try again after an API error: the core's own line ("API 暫時擋住，30 秒後重試（1/3）"), nothing undelivered.
  if (on.kind === "apiRetry") return on.title;
  if (on.kind === "monitorRunning") return `${t("subagent.monitorRunning", { title: on.title })} · ${waitedFor(on, now)}`;
  return `${t("subagent.waitingOn", { what: waitingWhat(on) })} · ${waitedFor(on, now)}`;
}

// The header's waiting time moves with the clock alone: refreshed every 30 s.
let waitingTimer: ReturnType<typeof setInterval> | null = null;
function tickWaiting(element: HTMLElement, on: SubagentWaitingOn) {
  (element as HTMLElement & { waitingOn?: SubagentWaitingOn }).waitingOn = on;
  waitingTimer ??= setInterval(() => {
    const shown = [...document.querySelectorAll<HTMLElement & { waitingOn?: SubagentWaitingOn }>(".waiting-on")];
    if (!shown.length && waitingTimer) { clearInterval(waitingTimer); waitingTimer = null; return; }
    for (const each of shown) if (each.waitingOn) each.textContent = waitingLine(each.waitingOn);
  }, 30_000);
}

/** What it is doing right now, the way the main chat shows a turn under way: its latest steps, the one under way spinning. Its words not delivered yet: what they wait for, instead of the typing dots. */
export function subagentLiveElement(steps: StepView[], waiting?: SubagentWaitingOn | null): HTMLElement {
  const row = document.createElement("div");
  row.className = "row sub-work live";
  if (steps.length) row.append(liveElement(steps));
  if (waiting) {
    const note = document.createElement("div");
    note.className = "sub-waiting";
    note.setAttribute("role", "status");
    note.textContent = waitingNote(waiting);
    row.append(note);
  } else if (!steps.some((step) => !step.done)) {
    const dots = document.createElement("div");
    dots.className = "dots sub-dots";
    dots.setAttribute("aria-label", t("messages.working"));
    dots.innerHTML = "<span></span><span></span><span></span>";
    row.append(dots);
  }
  return row;
}

function prose(text: string, failed: boolean): HTMLElement {
  const words = document.createElement("div");
  words.className = `sub-text markdown${failed ? " error" : ""}`;
  words.innerHTML = renderMarkdown(text);
  enhancePlotBlocks(words);
  return words;
}

/** The header: "Main › Review PR #7  [Claude subagent]   Sonnet · general-purpose · running". */
export function fillSubagentBar(bar: HTMLElement, header: SubagentHeaderView): void {
  const { title, owner, status, type } = header;
  const engine = header.engine === "codex" || header.engine === "agy" ? header.engine : "claude";
  const worker = type?.endsWith("-worker") === true;
  bar.className = status;
  bar.replaceChildren();
  const back = document.createElement("button");
  back.className = "crumb-owner back";
  back.textContent = owner;
  back.title = t("subagent.back", { bot: owner });
  back.setAttribute("aria-label", t("subagent.back", { bot: owner }));
  back.addEventListener("click", () => post({ type: "closeSubagent" }));
  const separator = document.createElement("span");
  separator.className = "crumb-sep";
  separator.setAttribute("aria-hidden", "true");
  separator.textContent = "›";
  const name = document.createElement("span");
  name.className = "title";
  name.textContent = title;
  const badge = document.createElement("span");
  badge.className = `engine-badge ${engine}`;
  badge.textContent = t((worker ? `subagent.engine.${engine}Worker` : `subagent.engine.${engine}`) as Key);
  const meta = document.createElement("span");
  meta.className = "meta";
  const reported = header.runtime?.reasoningEffort?.trim();
  const inherited = !reported ? header.inheritedEffort?.trim() : "";
  const effort = reported || (inherited ? t("subagent.effortInherited", { effort: inherited }) : t("subagent.unknown"));
  const tier = header.runtime?.serviceTier?.trim();
  // Only explicit standard/flex tiers establish Off; null/auto/unrecognized tiers are unknown.
  const fast = tier === "fast" || tier === "priority" ? t("subagent.fastOn")
    : tier === "default" || tier === "flex" ? t("subagent.fastOff")
    : tier === "ultrafast" ? "Ultrafast" : t("subagent.fastUnknown");
  const waiting = status === "running" ? header.waitingOn ?? null : null;
  const parked = status !== "running" ? header.wait ?? null : null;
  // An interrupted worker run with a saved conversation can be resumed, so it is not "watch only".
  const resumeRun = status !== "running" && typeof header.resumeRun === "number" ? header.resumeRun : null;
  meta.textContent = [header.host ? `Host: ${header.host}` : null, header.model, worker ? null : type, t("subagent.effort", { effort }), engine === "codex" ? fast : null,
    waiting || parked ? null : statusWord(status), resumeRun === null ? t("subagent.watchOnly") : null].filter(Boolean).join(" · ");
  meta.title = `${meta.textContent}\n${t("subagent.runtimeHelp")}${engine === "codex" && tier ? ` (${tier})` : ""}`;
  bar.append(back, separator, name, badge);
  // R16: a worker on a satellite: where it runs, after the engine badge.
  const satellite = header.satellite ?? null;
  if (satellite) bar.append(satelliteHostBadge(satellite));
  bar.append(meta);
  if (resumeRun !== null) bar.append(iconButton("play", t("subagent.resume"), () => post({ type: "resumeWorker", id: header.id, run: resumeRun }), "resume-worker"));
  if (parked) {
    const clock = (at: number) => new Date(at).toLocaleString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      ...(new Date(at).toDateString() === new Date().toDateString() ? {} : { month: "numeric", day: "numeric" }) });
    // A clock, the label (cut when narrow) and the deadline (never cut); the last check is in the tooltip.
    const span = (cls: string, text: string) => { const part = document.createElement("span"); part.className = cls; part.textContent = text; return part; };
    const until = t("subagent.parkedUntil", { at: clock(parked.until) });
    const checked = parked.broken ? t("subagent.parkedBroken") : parked.lastCheck === null ? t("subagent.parkedUnchecked") : t("subagent.parkedChecked", { at: clock(parked.lastCheck) });
    const line = span(`waiting-on parked${parked.broken ? " broken" : ""}`, "");
    line.setAttribute("role", "status");
    line.title = [t("subagent.parked", { label: parked.label }), checked, until].join(" · ");
    line.setAttribute("aria-label", line.title);
    const glyph = span("parked-icon", "");
    glyph.innerHTML = icon("clock", 13);
    line.append(glyph, span("parked-label", parked.label), span("parked-until", until));
    bar.append(line, iconButton("stop", t("subagent.stopWait"), () => post({ type: "stopWorkerWait", id: header.id }), "resume-worker"));
  }
  if (satellite?.state === "offline" && status === "running") {
    // R16: its satellite is not linked now. A line is added; nothing shown is cleared (CS-14): the steps so far stay,
    // and the ones it takes meanwhile show once the link is back (they wait in its satellite's stream).
    const line = document.createElement("span");
    line.className = "waiting-on satellite-offline";
    line.setAttribute("role", "status");
    line.textContent = t("subagent.offlineLine", { place: satellite.place });
    bar.append(line);
  }
  if (waiting) {
    // Not "Running": its words have not reached it yet; say what they wait for and for how long.
    const line = document.createElement("span");
    line.className = "waiting-on";
    line.setAttribute("role", "status");
    line.textContent = waitingLine(waiting);
    line.title = waitingNote(waiting);
    tickWaiting(line, waiting);
    bar.append(line);
  }
  bar.append(subagentSpeedElement(header));
}
