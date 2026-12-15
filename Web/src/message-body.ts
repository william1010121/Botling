import { workflowCard } from "./workflow-card";
import { htmlRenderCard } from "./html-render-card";
import { htmlRenderMarkers } from "./html-render-placement";
import { inlineCard } from "./inline-card";
import { findMessageRow } from "./message-navigation";
import { isRestartHold, restartHoldCard } from "./restart-hold";
import { chartOverlaySlot, precedingTableBlock } from "./chart-overlays";
import { artifactCard } from "./artifacts";
import { historicalInlineComponent } from "./historical-inline";
import { longReply } from "./long-reply";
import { enhanceMarkdownCards, historicalDiagramCard } from "./markdown-cards";
import { isReportEntry, reportButtonData, reportCard } from "./report-button";
import { post } from "./bridge";
import { t } from "./i18n";
import { answerAction, answerImages, choicesData, choicesDrawGroups, commandCard, componentElement, detailTarget, fallbackChoices, questionGroupData } from "./components";
import { groupSummary, questionGroupElement } from "./question-group";
import type { ComponentAnswer } from "./components";
import { mediaHTML, mediaSrc, renderMarkdown } from "./markdown";
import { replaceFailedMedia } from "./media-gone";
import { avatar, extensions, messageMenu, quickIcon } from "./messages";
import { liveElement, stepsElement } from "./steps";
import type { ChatState, ComponentInfo, DisplayView, FileView, MessageView, StepView } from "./types";
import { escapeHTML, queuedBadge } from "./util";

// Notice labels identify the app's install confirmation presentation.
function installConfirmation(message: MessageView): boolean {
  if (message.role !== "notice" || message.choices?.length !== 2) return false;
  const [primary, secondary] = message.choices;
  return primary?.label === "Install" && secondary?.label === "Don't install";
}

// Antigravity can echo the coordinator's worker report as assistant text. Keep the
// stored message and its component offsets intact; clip just the rendered slices.
function echoedReportRange(message: MessageView) {
  if (message.role !== "bot" || message.sourceEngine !== "agy" || !message.text.startsWith("user\n<USER_REQUEST>\n")) return null;
  const header = /^user\n<USER_REQUEST>\n<app_task_result task_id="[\da-f-]{36}" run="\d+" engine="(?:agy|claude|codex)" status="(?:completed|failed|stopped|interrupted)">\n/i.exec(message.text);
  if (!header) return null;
  // workerReportText escapes every literal '<' in the report, including code fences.
  const start = header[0].length;
  const closing = "\n</app_task_result>";
  const end = message.text.indexOf(closing, start);
  if (end < 0) {
    if (!message.streaming) return null;
    const lastLine = message.text.lastIndexOf("\n");
    return { start, end: closing.startsWith(message.text.slice(lastLine)) ? lastLine : message.text.length };
  }
  const tail = message.text.slice(end + closing.length);
  if (!message.streaming && !/^\nWorker completion is execution evidence,[^\n]*app_task_checkpoint[^\n]*\n<\/USER_REQUEST>\n<ADDITIONAL_METADATA>\n[^<]*<\/ADDITIONAL_METADATA>\s*$/.test(tail)) return null;
  return { start, end };
}

export function botBody(message: MessageView, components: Record<string, ComponentInfo>, botId: string | null = null): HTMLElement {
  const bubble = document.createElement("div");
  bubble.className = message.role === "notice" ? `bubble notice-bubble${message.open ? " open" : ""}` : "bubble bot-bubble";
  if (message.workflow && botId) {
    const view = message.workflow;
    bubble.classList.add("workflow-bubble");
    const act = (action: "open" | "stop" | "continue" | "remove") => post({ type: "workflowCard", botID: botId, messageID: message.id, action });
    bubble.append(workflowCard(view, {
      open: () => act("open"),
      reconcile: planId => post({ type: "workflowControl", botID: botId, coordinatorID: view.subBotId, action: "reconcile", planId }),
      begin: planId => post({ type: "workflowControl", botID: botId, coordinatorID: view.subBotId, action: "begin", planId }),
      stop: () => {
        if (!view.confirmation) return act("stop");
        post({ type: "workflowControl", botID: botId, coordinatorID: view.subBotId, action: "stop", planId: view.confirmation.plan.id });
      },
      resume: () => act("continue"),
      remove: () => act("remove"),
    }));
    return bubble;
  }
  const confirmation = installConfirmation(message);
  const restartHold = isRestartHold(message);
  if (message.fromSubagent) bubble.append(fromSubagent(message.fromSubagent));
  if (message.steps?.length) bubble.append(stepsElement(message.id, message.steps, message.earlier === true));
  const displays = (message.displays ?? (message.display ? [message.display] : []))
    .map((display, index) => ({ display, index, at: typeof display.at === "number" ? Math.min(Math.max(display.at, 0), message.text.length) : null }));
  // Historical chat.json compatibility: render saved displays from legacy workerCards read-only, with zero redo/reply chrome.
  const legacyCardDisplays = (message.workerCards ?? []).flatMap((card, cardIndex) => {
    if (!card.displays?.length) return [];
    const at = typeof card.at === "number" ? Math.min(Math.max(card.at, 0), message.text.length) : null;
    return card.displays.map((display, displayIndex) => ({
      display,
      index: displayIndex,
      at,
      order: 1_000 + cardIndex * 100 + displayIndex,
      keyId: `${message.id}:card-${cardIndex}`,
    }));
  });
  const renders = new Map((message.htmlRenders ?? []).map(ref => [ref.id, ref]));
  const overlays = message.chartOverlay?.status === "ready" ? message.chartOverlay.charts : [];
  // The text in pieces, with components and stored charts at their saved offsets.
  const report = echoedReportRange(message);
  let from = 0;
  let pieces = 0;
  const appendText = (to: number) => {
    const piece = report
      ? message.text.slice(Math.max(from, report.start), Math.min(to, report.end)).replaceAll("&lt;", "<")
      : message.text.slice(from, to);
    from = Math.max(from, to);
    if (!piece.trim()) return;
    const text = document.createElement("div");
    text.className = "markdown";
    text.innerHTML = renderMarkdown(piece, message.id);
    enhanceMarkdownCards(text, message.streaming === true && to === message.text.length);
    // A long bot reply folds behind an expand control (long-reply.ts); one with a chart card in it is read whole.
    bubble.append(message.role === "bot" ? longReply(text, `${message.id}/${pieces++}`, !!message.htmlRenders?.length || overlays.length > 0 || text.querySelector(".md-plot-card") !== null) : text);
  };
  // A component in it spans the reply edge to edge, and the reply the whole message column: the
  // bubble is its frame, as a tile is on the Board (a plugin's own component keeps its place).
  const appendWide = (element: HTMLElement) => {
    if (!element.matches(".plugin-component") && !element.querySelector(".plugin-component")) {
      element.classList.add("wide-part");
      bubble.classList.add("wide");
    }
    bubble.append(element);
  };
  const appendComponent = ({ display, index, keyId, readOnly = false }: { display: DisplayView; index: number; keyId?: string; readOnly?: boolean }) => {
    const element = componentView(message, display, index, components, botId, { keyId, readOnly });
    if (!element) return;
    appendWide(element);
    // A figure: the part the Flat style frames and `gridFigures` lays out (a plugin's own component keeps its place, see appendWide).
    if (!element.classList.contains("wide-part")) return;
    element.classList.add("figure");
    if (isWideFigure(display.name)) element.classList.add("figure-wide");
  };
  const drawRender = (ref: NonNullable<MessageView["htmlRenders"]>[number]) => {
    if (botId) appendWide(htmlRenderCard(botId, message.id, ref));
  };
  const markers = message.role === "bot" ? htmlRenderMarkers(message.text) : [];
  const renderParts = markers.map(({ at, end, id }, index) => {
    const ref = renders.get(id);
    renders.delete(id);
    return { at, end, order: 3_000 + index, draw: () => { if (ref) drawRender(ref); } };
  });
  for (const ref of renders.values()) drawRender(ref);
  const parts: { at: number | null; end?: number; order: number; draw: () => void }[] = [
    ...renderParts,
    ...overlays.map((chart, index) => ({
      at: typeof chart.at === "number" ? Math.min(Math.max(chart.at, 0), message.text.length) : null,
      order: 2_000 + index,
      draw: () => appendWide(chartOverlaySlot(message, chart, index, components, precedingTableBlock(bubble), unknownComponentCard)),
    })),
    ...displays.map((shown) => ({ at: shown.at, order: shown.index, draw: () => appendComponent(shown) })),
    ...legacyCardDisplays.map((shown) => ({ at: shown.at, order: shown.order, draw: () => appendComponent({ display: shown.display, index: shown.index, keyId: shown.keyId, readOnly: true }) })),
  ];
  // One written at the very end goes after the question, as a single component always has.
  const inline = parts.filter((part) => part.at !== null && part.at < message.text.length).sort((x, y) => x.at! - y.at! || x.order - y.order);
  for (const shown of inline) {
    appendText(shown.at!);
    shown.draw();
    from = Math.max(from, shown.end ?? from);
  }
  appendText(message.text.length);
  // Cut off before it answered: its words and steps so far stay, and it says so.
  if (message.interrupted) {
    const note = document.createElement("div");
    note.className = "interrupted-note";
    note.textContent = t("messages.interrupted");
    bubble.append(note);
  }
  if (message.choices && message.ignoredAt) {
    bubble.append(ignoredQuestion(message));
  } else if (restartHold) {
    // Its ways out are the card's own icon buttons (restart-hold.ts), drawn around the text below.
  } else if (message.choices) {
    // Loose: the app leaves out a nil chosen or answer (undefined), not only null.
    const answered = message.chosen != null || message.answer != null;
    // Your answer waits to reach the bot that asked (it is at work): shown as given, "Queued" until it gets there.
    if (message.queued) bubble.append(queuedBadge({ label: t("messages.queued"), hint: t("messages.answerQueuedHint") }));
    // The last answer did not reach it: the card is open again and says so.
    if (message.notDelivered && message.open) {
      const note = document.createElement("div");
      note.className = "interrupted-note";
      note.textContent = t("messages.answerNotDelivered", { name: message.notDelivered });
      bubble.append(note);
    }
    bubble.append(answered && !unfolded.has(message.id) ? foldedChoices(message, components) : choicesElement(message, components));
  }
  // Ones at the end, or with no place (saved before places were kept), come after the text.
  parts.filter((part) => !inline.includes(part)).forEach((part) => part.draw());
  // Result pages it links to, as preview cards under the text (the links stay chips too).
  message.previews?.forEach((preview, index) => {
    // A linked .md/.html report is a button the user may press, never a preview (report-button.ts).
    if (isReportEntry(preview.data)) {
      const button = reportButtonData(preview.data);
      if (button) bubble.append(reportCard(button));
      return;
    }
    const card = componentElement(preview.name, components[preview.name], preview.data, null, `${message.id}/preview-${index}`, null, null, undefined, "chat", false, null, true);
    if (!card) return;
    card.classList.add("page-preview");
    const quick = message.role === "bot" ? messageMenu.previews.filter((entry) => entry.quick) : [];
    if (!quick.length) {
      appendWide(card);
      return;
    }
    // Its hover toolbar: make the page into a component (the component studio's `message/preview` entry).
    const holder = document.createElement("div");
    holder.className = "preview-holder";
    const bar = document.createElement("div");
    bar.className = "preview-bar";
    for (const item of quick) {
      const make = document.createElement("button");
      make.className = "preview-make";
      make.dataset.command = item.command;
      make.innerHTML = `${quickIcon(item.icon)}<span></span>`;
      make.querySelector("span")!.textContent = item.title;
      make.addEventListener("click", (event) => {
        event.stopPropagation();
        post({ type: "runCommand", id: item.command, via: "menu", menu: "message/preview", messageID: message.id, preview: index });
      });
      bar.append(make);
    }
    holder.append(card, bar);
    appendWide(holder);
  });
  // claude.ai Artifacts it links to, as cards under the text (the links stay chips too).
  message.artifacts?.forEach((card) => bubble.append(artifactCard(card)));
  if (message.openable) {
    const open = document.createElement("button");
    open.className = "open-source";
    open.textContent = t("steps.openSubagent");
    open.addEventListener("click", () => post({ type: "openSource", messageID: message.id }));
    bubble.append(open);
  }
  if (restartHold && !message.ignoredAt) {
    const pick = message.open ? (index: number) => { const action = answerAction(message.id, { index }); if (action) post(action); } : null;
    bubble.append(restartHoldCard(message, [...bubble.childNodes], pick));
  }
  if (confirmation) {
    bubble.append(inlineCard({
      kind: "install", icon: "puzzle", title: t("card.install"),
      state: message.open ? "pending" : "idle", body: [...bubble.childNodes],
    }));
  }
  gridFigures(bubble);
  return bubble;
}

/**
 * Figure kinds that read across the whole row (a drawing or a table with many columns): in a grid of figures they take a row of their own.
 * Matched as whole words of the component's name (`gantt-chart`, `project_table`), so `stable-diffusion` is not a table. A short, explicit list:
 * the app only decides where a figure's frame goes, never what is inside it (L-018).
 */
const WIDE_FIGURES = new Set(["flowchart", "gantt", "timeline", "roadmap", "table", "diagram"]);
const isWideFigure = (name: string): boolean => name.toLowerCase().split(/[^a-z0-9]+/).some((word) => WIDE_FIGURES.has(word));

/**
 * Two or more figures one after the other (no text or other part between them) go into one `.figure-grid`: side by side where the reply is wide
 * (columns of at least 340px, see the CSS), one under the other where it is narrow. A figure on its own stays where it was, as wide as the reply.
 * Each figure keeps its own element (its pin holder, its frame, its hover bars), so a bar still lands on the figure it belongs to.
 */
function gridFigures(bubble: HTMLElement): void {
  let run: HTMLElement[] = [];
  const flush = () => {
    if (run.length >= 2) {
      const grid = document.createElement("div");
      grid.className = "figure-grid";
      run[0]!.before(grid);
      grid.append(...run);
    }
    run = [];
  };
  for (const child of [...bubble.children] as HTMLElement[]) {
    if (child.classList.contains("figure") && child.classList.contains("wide-part")) run.push(child);
    else flush();
  }
  flush();
}

/** Whose call it was: one of the bot's subagents ("Subagent · Fix group B  Open ›"), opening it. */
function fromSubagent(agent: { id: string; title: string }): HTMLElement {
  const button = document.createElement("button");
  button.className = "from-subagent";
  const label = document.createElement("span");
  label.textContent = `${t("steps.subagent")} · ${agent.title}`;
  const open = document.createElement("span");
  open.className = "from-subagent-open";
  open.textContent = t("steps.openSubagent");
  button.append(label, open);
  button.addEventListener("click", () => post({ type: "openSubagent", id: agent.id }));
  return button;
}

/**
 * One component a bot's message shows. Its answers go back as answers to that message; the
 * first keeps the message's id as its key (its height survives a redraw), the rest add their place.
 */
function componentView(
  message: MessageView,
  display: DisplayView,
  index: number,
  components: Record<string, ComponentInfo>,
  botId: string | null,
  options: { keyId?: string; readOnly?: boolean } = {},
): HTMLElement | null {
  const targetId = options.keyId ?? message.id;
  const historical = historicalInlineComponent(display.name);
  if (historical) {
    const legacy = () => componentElement(display.name, historical, display.data, null, `${targetId}/historical-${index}`,
      display.images, null, undefined, "chat", false, null, true);
    if (display.name === "inline-report-block") return historicalDiagramCard(display.data, legacy) ?? legacy();
    return legacy();
  }
  // Shown with no data and nothing to get it from: nothing to draw, and no error card in the
  // user's chat (the app tells the bot with the user's next message).
  if (display.status === "empty" && !display.command) return null;
  // Data from a command: the card around it asks to allow it, runs it, or says why it failed.
  const element = display.command || display.status
    ? commandCard(display, targetId, index, () => drawComponent(message, display, index, components, botId, options), { lazy: true, heightKey: `${index === 0 ? targetId : `${targetId}/show-${index}`}/${display.name}` })
    : drawComponent(message, display, index, components, botId, options);
  // A plugin's bars (the Board's pin / ↻ / ⋯, in a chat that can pin) show on hover.
  if (!element || element.classList.contains("unknown-component")) return element;
  const bars = extensions.cardBars.flatMap(({ plugin, make }) => extensions.guard(plugin, () => make(display, targetId, index)) ?? []);
  if (!bars.length) return element;
  const holder = document.createElement("div");
  holder.className = "pin-holder" + (bars.some((bar) => bar.dataset.holder === "pinned") ? " pinned" : "");
  holder.append(element, ...bars);
  return holder;
}

/** What a message shows for a component the library does not have: its name and one line on what to do. Exported for the test. */
export function unknownComponentCard(name: string): HTMLElement {
  const problem = document.createElement("div");
  problem.className = "command-error unknown-component";
  problem.setAttribute("role", "alert");
  const title = document.createElement("strong");
  title.textContent = t("component.notFound", { name: name.slice(0, 100) });
  const hint = document.createElement("div");
  hint.textContent = t("component.notFoundHint");
  problem.append(title, hint);
  return problem;
}

function drawComponent(
  message: MessageView,
  display: DisplayView,
  index: number,
  components: Record<string, ComponentInfo>,
  botId: string | null,
  options: { keyId?: string; readOnly?: boolean } = {},
): HTMLElement | null {
  const targetId = options.keyId ?? message.id;
  const readOnly = options.readOnly === true;
  const answer = (value: ComponentAnswer) => {
    const action = readOnly ? null : answerAction(message.id, value);
    if (action) post(action);
  };
  const pluginComponent = extensions.components.get(display.name);
  if (pluginComponent) {
    const root = document.createElement("div");
    root.className = "plugin-component ic-card";
    root.dataset.card = "component";
    let data: unknown = null;
    try { data = JSON.parse(display.data); } catch { /* left null */ }
    extensions.guard(pluginComponent.plugin, () => pluginComponent.render(root, data, (value) => answer(
      typeof value === "number" ? { index: value }
        : typeof value === "string" ? { text: value }
        : { text: value?.text ?? "", images: answerImages(value?.images) },
    ), { botId, messageId: message.id }));
    return root;
  }
  // ccb.save(data) keeps new data in this message; a command's card shows the command's output.
  const save = message.role === "bot" && !display.command && !readOnly
    ? (data: string) => post({ type: "componentSave", messageID: message.id, index, data })
    : null;
  // A name the library does not have (haiku wrote `name="progress"`): a small error card, never nothing (`Object.hasOwn`: "constructor" is no component).
  const info = Object.hasOwn(components, display.name) ? components[display.name] : undefined;
  if (!info) return unknownComponentCard(display.name);
  return componentElement(display.name, info, display.data, answer,
    index === 0 ? targetId : `${targetId}/show-${index}`, display.images, detailTarget(display), undefined, "chat", false, save, true);
}

/** Answered questions you opened again, by message id; the rest stay folded to one line. */
const unfolded = new Set<string>();

export const chevron = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;

/** App-owned dismissal next to the existing Answer UI; no plugin action is synthesized. */
export function ignoreQuestionButton(messageId: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  // A small icon at the end of the "Other" line (UI-01); the words stay as its name and tooltip.
  button.className = "question-ignore";
  button.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>`;
  button.setAttribute("aria-label", t("messages.ignoreQuestion"));
  button.title = `${t("messages.ignoreQuestion")}: ${t("messages.ignoreQuestionHint")}`;
  button.addEventListener("click", () => post({ type: "ignoreQuestion", messageID: messageId }));
  return button;
}

export function ignoredQuestion(message: MessageView): HTMLElement {
  const notice = document.createElement("details");
  notice.className = "ignored-question";
  const summary = document.createElement("summary");
  summary.textContent = t("messages.ignoredQuestion");
  const options = document.createElement("ul");
  // A question group lists its questions with their options; a plain question its options.
  const lines = message.questions?.length
    ? message.questions.map((question) => `${question.question ? `${question.question}: ` : ""}${question.options.map((option) => option.label).join(" / ")}`)
    : (message.choices ?? []).map((choice) => choice.label + (choice.detail ? ` — ${choice.detail}` : ""));
  for (const line of lines) {
    const item = document.createElement("li");
    item.textContent = line;
    options.append(item);
  }
  notice.append(summary, options);
  return notice;
}

/** The question's options: the 「choices」 component, or plain buttons without one. */
function choicesElement(message: MessageView, components: Record<string, ComponentInfo>): HTMLElement {
  const choices = message.choices!;
  const confirmation = installConfirmation(message);
  const onAnswer = message.open
    ? (answer: ComponentAnswer) => {
        const action = answerAction(message.id, answer);
        if (action) post(action);
      }
    : null;
  const options = message.questions?.length
    ? groupOptions(message, components, onAnswer)
    : componentElement("choices", confirmation ? undefined : components.choices, choicesData(choices, message.chosen ?? null, message.answer ?? null),
      onAnswer, message.id, null, null, undefined, "chat", false, null, true)
      // A tool question (Allow / Deny) takes no words: only a plain question gets the inline "Other" line.
      ?? fallbackChoices(choices, message.chosen ?? null, message.answer ?? null, onAnswer ? (index) => onAnswer({ index }) : null,
        onAnswer && !confirmation && !choices.some((choice) => choice.action) ? (text) => onAnswer({ text }) : null);
  const framed = options.matches(".choices.compact") && !confirmation ? inlineCard({
    kind: "choices", icon: "choices", title: t("card.questions"),
    state: message.open ? "pending" : "idle", body: [options],
  }) : options;
  if (message.open) {
    if (!message.canIgnoreQuestion) return framed;
    // Ignore sits at the end of the "Other" line; a card without one (a template, a tool question) keeps it under the options.
    const lines = options.querySelectorAll<HTMLElement>(".question-other:not([hidden])");
    const line = lines.length === 1 ? lines[0] : null;
    if (line) {
      line.append(ignoreQuestionButton(message.id));
      return framed;
    }
    const wrap = document.createElement("div");
    wrap.append(framed, ignoreQuestionButton(message.id));
    return wrap;
  }
  // Opened again after answering: a way to fold it back.
  const wrap = document.createElement("div");
  wrap.className = "unfolded";
  const fold = document.createElement("button");
  fold.className = "fold";
  fold.innerHTML = `<span>${escapeHTML(t("messages.fold"))}</span>${chevron}`;
  fold.setAttribute("aria-expanded", "true");
  fold.addEventListener("click", () => {
    unfolded.delete(message.id);
    const folded = foldedChoices(message, components);
    // The drawn one, which may be an earlier wrap kept around its frame on a redraw.
    (fold.closest(".unfolded") ?? wrap).replaceWith(folded);
    folded.focus();
  });
  wrap.append(framed, fold);
  return wrap;
}

/**
 * A question group: the 「choices」 template when it draws groups (`data-ccb-questions`), else the app's own card
 * (question-group.ts). Either way one Submit sends every answer as `picks`.
 */
function groupOptions(message: MessageView, components: Record<string, ComponentInfo>, onAnswer: ((answer: ComponentAnswer) => void) | null): HTMLElement {
  const questions = message.questions!;
  const picks = message.picks ?? null;
  if (choicesDrawGroups(components.choices)) {
    const component = componentElement("choices", components.choices, questionGroupData(questions, picks, message.answer ?? null), onAnswer, message.id, null, null, undefined, "chat", false, null, true);
    if (component) return component;
  }
  return questionGroupElement(questions, picks, onAnswer ? (given) => onAnswer({ picks: given }) : null);
}

/**
 * An answered question as one line, what you picked; click to see every option again. No tick:
 * the answer may as well be "Don't allow" or "No longer needed".
 */
export function foldedChoices(message: MessageView, components: Record<string, ComponentInfo>): HTMLElement {
  const picked = message.chosen != null ? message.choices?.[message.chosen]?.label : null;
  // A question group: each answer, in order ("Postgres · Login; Export · Skipped").
  const group = message.questions?.length && message.picks?.length ? groupSummary(message.questions, message.picks) : null;
  const label = group ?? (picked ? picked + (message.answer ? ` — ${message.answer}` : "") : message.answer?.replace(/\s*\n\s*/g, " ") ?? t("messages.answered"));
  const button = document.createElement("button");
  button.className = "folded-choice";
  button.setAttribute("aria-expanded", "false");
  button.innerHTML = `<span class="picked-label"></span>${chevron}`;
  button.querySelector(".picked-label")!.textContent = label;
  button.title = label;
  button.setAttribute("aria-label", t("messages.answeredLabel", { label }));
  button.addEventListener("click", () => {
    unfolded.add(message.id);
    const options = choicesElement(message, components);
    button.replaceWith(options);
    options.querySelector<HTMLElement>(".fold")?.focus();
  });
  return button;
}

export function attachmentStrip(files: FileView[]): HTMLElement {
  const strip = document.createElement("div");
  strip.className = "attachments";
  for (const file of files) {
    if (file.missing) strip.append(missingAttachment(file.name));
    else if (file.kind === "image") {
      strip.insertAdjacentHTML("beforeend", `<img class="thumb" role="button" tabindex="0" aria-haspopup="dialog" aria-label="${escapeHTML(file.name || t("lightbox.picture"))}" src="${escapeHTML(mediaSrc(file.url))}" alt="${escapeHTML(file.name)}" data-url="${escapeHTML(file.url)}" data-label="${escapeHTML(file.name)}">`);
    } else if (file.kind === "video") {
      strip.insertAdjacentHTML("beforeend", mediaHTML(file.url, file.name));
    } else {
      strip.insertAdjacentHTML("beforeend", `<a class="file-chip" href="#" data-url="${escapeHTML(file.url)}" data-label="${escapeHTML(file.name)}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/></svg>${escapeHTML(file.name)}</a>`);
    }
  }
  // A picture or video that will not load: 「檔案已刪除」 when its file was deleted (media-gone.ts), else the missing chip.
  for (const media of strip.querySelectorAll<HTMLImageElement | HTMLVideoElement>("img.thumb, video")) {
    media.addEventListener("error", () => {
      const name = media.getAttribute("alt") || media.getAttribute("aria-label") || "";
      replaceFailedMedia(media, name, () => missingAttachment(name));
    }, { once: true });
  }
  return strip;
}

/** An attachment that is no longer where it was attached: its name, not openable. */
function missingAttachment(name: string): HTMLElement {
  const chip = document.createElement("span");
  chip.className = "file-chip missing";
  chip.textContent = t("messages.attachmentMissing", { name: name || t("lightbox.picture") });
  return chip;
}

/** Scrolls to a message and flashes it, for a reply's quote. */
export function jumpTo(id: string): void {
  const target = findMessageRow(id);
  if (!target) return;
  // Reading back: the chat stops following the bottom.
  document.dispatchEvent(new CustomEvent("ccb-read-back"));
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.classList.add("flash");
  setTimeout(() => target.classList.remove("flash"), 1200);
}

/** The bot at work: what it is doing right now, if it has started on tools, then the dots. */
export function typingElement(avatarSrc: string, live: StepView[] = [], retry: RetryView | null = null): HTMLElement {
  const row = document.createElement("div");
  row.className = "row bot typing";
  row.dataset.avatar = avatarSrc;
  row.append(avatar(avatarSrc));
  updateTypingElement(row, live, retry);
  return row;
}

export type RetryView = NonNullable<ChatState["retrying"]>;

/** "Codex is rate limited · retrying in about 40 s (attempt 1/5)": once its time is past or unknown, "retrying (attempt 1/5)". */
export function retryText(retry: RetryView, now = Date.now()): string {
  const left = retry.retryAt === null ? 0 : Math.ceil((retry.retryAt - now) / 1000);
  const values = { attempt: retry.attempt, max: retry.max };
  const limited = retry.reason === "rateLimited";
  if (left <= 0) return t(limited ? "messages.retryLimited" : "messages.retryConnection", values);
  const wait = left < 60 ? t("messages.retrySeconds", { n: left }) : t("messages.retryMinutes", { n: Math.round(left / 60) });
  return t(limited ? "messages.retryLimitedIn" : "messages.retryConnectionIn", { ...values, wait });
}

/** The retry note's words now (they count down while it waits). */
export function refreshRetryNote(row: HTMLElement | null, retry: RetryView | null | undefined, now = Date.now()): void {
  const note = row?.querySelector<HTMLElement>(".retry-note");
  if (note && retry) note.textContent = retryText(retry, now);
}

/** "Thinking · 12 s" / "Thinking · 1:35": how long the turn has gone without new output. Hidden for the first few seconds. */
export function refreshThinkNote(row: HTMLElement | null, now = Date.now()): void {
  const note = row?.querySelector<HTMLElement>(".think-note");
  if (!row || !note) return;
  const seconds = Math.floor((now - Number(row.dataset.since)) / 1000);
  note.hidden = !(seconds >= 3);
  if (note.hidden) return;
  const time = seconds < 60 ? t("messages.retrySeconds", { n: seconds }) : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  note.textContent = t("messages.thinking", { time });
}

/** Updates the live content while keeping the active avatar's animation and DOM node. */
export function updateTypingElement(row: HTMLElement, live: StepView[] = [], retry: RetryView | null = null): void {
  const key = JSON.stringify([live, retry]);
  if (row.dataset.live === key) return;
  row.dataset.live = key;
  // The "thinking N s" count restarts whenever the steps change (new output).
  const steps = JSON.stringify(live);
  if (row.dataset.steps !== steps || !row.dataset.since) {
    row.dataset.steps = steps;
    row.dataset.since = String(Date.now());
  }
  while (row.children.length > 1) row.lastElementChild!.remove();
  const dots = document.createElement("div");
  dots.className = "dots";
  dots.setAttribute("aria-label", t("messages.working"));
  dots.innerHTML = "<span></span><span></span><span></span><em class=\"think-note\" hidden></em>";
  if (!live.length && !retry) {
    dots.classList.add("bubble", "bot-bubble");
    row.append(dots);
    return;
  }
  const bubble = document.createElement("div");
  bubble.className = "bubble bot-bubble working";
  if (live.length) bubble.append(liveElement(live));
  if (retry) {
    // Codex waiting on a refused request: why the dots go on so long.
    const note = document.createElement("div");
    note.className = "retry-note";
    note.setAttribute("role", "status");
    note.textContent = retryText(retry);
    bubble.append(note);
  }
  bubble.append(dots);
  row.append(bubble);
}
