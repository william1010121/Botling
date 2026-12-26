import { isHistoricalInline } from "../../../Web/src/historical-inline";
// The chat page from Web/src (the Swift app's chat surface) draws a `ChatState`, which the Swift
// side builds in ChatPayload.swift. Here the same state is built from the contract's views, so the
// page runs unchanged; optional fields it does not receive are treated as absent.
import { readQuotedRow } from "../contract/quoted-row";
import { isMaintainer, type BotView, type ChatDecoration, type ComponentInfoView, type DisplayView, type HeadsView, type MessageView, type PluginsView, type RoutineView, type SubagentView } from "../contract";
import type { ChartOverlayView as WebChartOverlay, ComponentInfo, DisplayView as WebDisplay, PinSize, DecorationView, ChatState, ChoiceView as WebChoice, FileView, HandoffView, MessageView as WebMessage, StepView as WebStep, TaskChipView } from "../../../Web/src/types";
import type { ChatView } from "./store";
import { attachmentURL } from "../contract/attachment-url";
import { TICKET_LINE_WRITING } from "../contract/tickets";
import type { HtmlDraftView } from "../contract/html-render";
import { characterURL, faceURL, type Look } from "./avatars";
import { chatLinkMenu, menuItems, slashMenu } from "./plugin-commands";
import { appSlashCommands } from "./discuss";

/** What the chat frame needs besides the page's own state: turn states. */
export interface FrameExtras {
  botId: string;
  running: boolean;
  /** Each message's turn state, for `data-state` on its row. */
  states: Record<string, string>;
}

const MINUTE = 60_000;

/** Where the chat origin serves a bot's file (`attachment-url.ts`). */
export { attachmentURL };

function timeOfDay(date: Date): string {
  return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/** "Today 8:15 AM" above a message that comes 30+ minutes after the one before it (ChatPayload.stamp). */
export function stamp(messages: MessageView[], index: number, now: Date): string | null {
  const date = new Date(messages[index]!.time);
  if (index > 0 && date.getTime() - new Date(messages[index - 1]!.time).getTime() < 30 * MINUTE) return null;
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(date, now)) return `Today ${timeOfDay(date)}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return `Yesterday ${timeOfDay(date)}`;
  return date.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function step(view: NonNullable<MessageView["steps"]>[number]): WebStep {
  return {
    id: view.id, kind: view.kind === "message" ? "text" : view.kind, tool: view.tool, title: view.title,
    detail: view.detail, output: view.output, failed: view.failed, done: view.done, images: view.images, status: view.status ?? null, count: view.count ?? null,
    ...(view.satellite ? { satellite: view.satellite } : {}),
  };
}

/** Statuses of a routine that will still run. */
const WAITING_ROUTINE = new Set(["pending", "due", "enabled"]);

/**
 * Where a routine's chip sorts among the row's work: before all of it, as it did when its start was the build's clock.
 * A routine has no start of its own and its line shows when it fires, never how long it ran; a fixed value keeps the row
 * the same from one build to the next, so the chat page does not draw that reply again (with any video in it) each time.
 */
export const ROUTINE_CHIP_STARTED = Number.MAX_SAFE_INTEGER;

/** When a routine last ran and how that went, for its chip's tooltip; null: not yet. */
function lastRun(routine: RoutineView): { at: number; result: "sent" | "ok" | "failed" } | null {
  const at = routine.lastRun ? Date.parse(routine.lastRun) : NaN;
  return Number.isFinite(at) ? { at, result: routine.lastResult ?? "sent" } : null;
}

/** The bot's own routines that will still run, as scheduled work in the background-work row (drawn under `messageID`). */
export function routineChips(routines: RoutineView[], messageID: string): TaskChipView[] {
  return routines.filter((routine) => WAITING_ROUTINE.has(routine.status)).map((routine) => ({
    id: `routine:${routine.id}`,
    kind: "cron" as const,
    title: routine.title || routine.task,
    status: "running" as const,
    started: ROUTINE_CHIP_STARTED,
    ended: null,
    detail: routine.task,
    message: messageID,
    fires: routine.next ? Date.parse(routine.next) : null,
    schedule: routine.kind === "once" ? null : routine.cron ?? null,
    recurring: routine.kind !== "once",
    routine: routine.wait
      ? { state: routine.wait.state === "broken" ? "checkBroken" : "waiting", last: lastRun(routine), deadline: Date.parse(routine.wait.until) }
      : { state: routine.status === "due" ? "due" : routine.watch?.state === "failing" ? "failing" : routine.watch ? "watching" : "scheduled", last: lastRun(routine) },
  }));
}

/** Reactions as the page draws them: one per emoji, who put it there, and whether one is yours (`ChatPayload`). */
const PALETTE = ["👍", "❤️", "😂", "🎉", "🤔", "👀"];
function reactions(message: MessageView): WebMessage["reactions"] {
  const all = message.reactions ?? [];
  const shown = PALETTE.flatMap((emoji) => {
    const matching = all.filter((reaction) => reaction.emoji === emoji);
    if (!matching.length) return [];
    const actors = matching.map((reaction) => (reaction.actor === "user" ? "You" : reaction.actor === "head:claude" ? "Claude" : reaction.actor === "head:codex" ? "Codex" : reaction.actor));
    return [{ emoji, actors, own: matching.some((reaction) => reaction.actor === "user") }];
  });
  return shown;
}

export function placeholder(bot: BotView): string {
  return bot.role === "main" ? "Make a wish, or ask how things are going…" : `Message ${bot.name}…`;
}

const headName = (engine: string) => (engine === "agy" ? "Antigravity" : engine === "codex" ? "Codex" : "Claude");
/** `ChatPayload.markLetter`. */
const markLetter = (engine: string) => (engine === "agy" ? "A" : engine === "claude" ? "C" : "X");

/**
 * The head parts of the page (`ChatPayload.AnswerWith`, `Rounds`, `Handoff`). A single configured head gets an
 * `answerWith` for its model/effort menu. It can also have rounds in progress with a temporary peer.
 */
export function headsParts(heads: HeadsView | null | undefined, engines: readonly ("claude" | "codex" | "agy")[] = []): Pick<ChatState, "answerWith" | "rounds" | "handoffs"> {
  if (!heads) {
    const only = engines.length === 1 ? engines[0]! : null;
    return only ? { answerWith: { options: [{ id: only, label: headName(only) }], chosen: only } } : {};
  }
  return {
    answerWith: { options: heads.engines.map((engine) => ({ id: engine, label: headName(engine) })), chosen: heads.engines.includes(heads.answerWith as "claude" | "codex" | "agy") ? heads.answerWith : heads.engines[0]! },
    rounds: heads.rounds ? { text: heads.rounds.text, stop: "Stop now", kind: heads.rounds.kind, round: heads.rounds.round, limit: heads.rounds.limit } : null,
    handoffs: heads.handoffs.length ? heads.handoffs.map((record): HandoffView => ({
      id: record.id, from: record.from, to: record.to, fromName: headName(record.from), toName: headName(record.to), kind: record.kind,
      task: record.task, origin: record.origin, round: record.round, limit: record.limit, state: record.state,
      lines: record.lines.map((line) => ({ who: line.who, name: headName(line.who), text: line.text })),
    })) : null,
  };
}

/** A plugin's decoration as the page draws it (its `tasks`, from before task cards were removed, are left out). */
export function decorationView(decoration: ChatDecoration): DecorationView {
  return {
    plugin: decoration.plugin, key: decoration.key,
    ...(decoration.fold ? { fold: decoration.fold } : {}), ...(decoration.after ? { after: decoration.after } : {}), ...(decoration.under ? { under: decoration.under } : {}),
    data: decoration.data,
  };
}

/** A component in a line as the page draws it (`ChatPayload.Display`). */
export function displayView(view: DisplayView): WebDisplay {
  return {
    ...(view.id ? { id: view.id } : {}),
    name: view.name, data: view.data, at: view.at, command: view.command, folder: view.folder, detail: view.detail, card: view.card,
    status: view.status, error: view.error, ranAt: view.ranAt, images: view.images, every: view.every,
  };
}

function chartOverlayView(overlay: NonNullable<MessageView["chartOverlay"]>): WebChartOverlay {
  return {
    status: overlay.status,
    ...(overlay.error ? { error: overlay.error } : {}),
    charts: overlay.charts.map((chart): WebDisplay => ({
      ...(chart.id ? { id: chart.id } : {}),
      name: chart.name,
      data: chart.data,
      at: chart.at,
    })),
  };
}


/** The library as the page needs it: being changed by Maintainer now, an earlier version to go back to. */
const componentCache = new WeakMap<Record<string, ComponentInfoView>, Record<string, ComponentInfo>>();
export function componentInfos(components: Record<string, ComponentInfoView>): Record<string, ComponentInfo> {
  const cached = componentCache.get(components);
  if (cached) return cached;
  const result = Object.fromEntries(Object.entries(components).map(([name, info]) => [name, {
    template: info.template, version: info.version, working: !!info.working, updated: info.updated, hasPrevious: !!info.hasPrevious,
    sizes: info.sizes as PinSize[], icon: info.icon, title: info.title,
  } satisfies ComponentInfo]));
  componentCache.set(components, result);
  return result;
}

/** What the app's settings change in the page: its language, the avatars' size and look. */
export interface PageLook { lang?: string | null; chatAvatarSize?: number | null; look?: Look; chatStyle?: "bubble" | "board" | null }

/**
 * The `chatStyle` pref ("bubble" | "board", default bubble) from the app's settings. Read loosely on purpose: anything but "board"
 * (an old "flat", a missing value) is the usual Bubble look.
 */
export function chatStyleSetting(settings: unknown): "bubble" | "board" {
  return (settings as { chatStyle?: unknown } | null | undefined)?.chatStyle === "board" ? "board" : "bubble";
}

/** A bot's own components first in the / menu; a chat without a list (a group) has them all. A pin-only component (`pinOnly`) is in neither: only the pin strip offers it. */
export function slashLists(bot: BotView, allNames: string[], pinOnly: readonly string[] = []): { slashComponents: string[]; slashLibrary: string[] } {
  const names = allNames.filter((name) => !isHistoricalInline(name) && !pinOnly.includes(name));
  const list = bot.components;
  if (!list) return { slashComponents: names, slashLibrary: [] };
  const own = new Set(list);
  return { slashComponents: names.filter((name) => own.has(name)), slashLibrary: names.filter((name) => !own.has(name)) };
}

/** The bots the @ menu offers first (`offeredAfterAt`): the main bot and Maintainer. */
const isOffered = (other: BotView) => other.role === "main" || isMaintainer(other);

/**
 * The bots you can @ in `bot`'s chat (`callInView`): the main bot and Maintainer first, then every other bot of the left column. A child
 * chat is never one; a plugin tab's or plugin's chat calls them in too (its project bot as well), a /discuss room none (the core's `callable`).
 */
export function mentionNames(bot: BotView, allBots: BotView[]): { mentions: string[]; allMentions: string[] } {
  const callable = bot.parent && bot.ephemeral ? [] : allBots.filter((other) => !other.parent && !other.ephemeral && other.id !== bot.id);
  const first = callable.filter(isOffered);
  const rest = callable.filter((other) => !isOffered(other));
  return { mentions: first.map((other) => other.name), allMentions: [...first, ...rest].map((other) => other.name) };
}

/**
 * A reply's cards: the attached ones, each with the slot of the draft it took over, then the drafts not on the line yet
 * (still being checked, or attached by html_render a moment before the line says so).
 */
function cardsOf(message: MessageView, drafts: HtmlDraftView[] = []): NonNullable<WebMessage["htmlRenders"]> {
  const attached = message.htmlRenders ?? [];
  if (!drafts.length) return attached;
  const onLine = new Set(attached.map((ref) => ref.id));
  return [
    ...attached.map((ref) => {
      const slot = drafts.find((draft) => draft.adoptedBy === ref.id)?.slot;
      return slot ? { ...ref, slot } : ref;
    }),
    ...drafts.filter((draft) => !draft.adoptedBy || !onLine.has(draft.adoptedBy))
      .map(({ adoptedBy: _taken, ...draft }) => ({ ...draft, draft: true })),
  ];
}

export function chatState(bot: BotView, chat: ChatView, now = new Date(), replyingTo: ChatState["replyingTo"] = null,
  { components = {}, lang = null, chatAvatarSize = null, chatStyle = "bubble", look = "original", bots = [], feedback = false, plugins = null }: { components?: Record<string, ComponentInfoView>; bots?: BotView[]; feedback?: boolean; plugins?: PluginsView | null } & PageLook = {}): { state: ChatState; extras: FrameExtras } {
  const face = faceURL(bot, "original");
  // A line another bot said here (called in with @): its name and face (`speaker`).
  const guestOf = (message: { role: string; sourceId?: string }) => (message.role === "bot" && message.sourceId ? bots.find((other) => other.id === message.sourceId) ?? null : null);
  const guestFace = (other: BotView, engine?: string | null) => (look === "cute" ? faceURL(other, "cute", { engine: engine ?? "claude" }) : faceURL(other, "original"));
  // Cute: each reply shows the character of the head that wrote it, with the bot's face as its hat.
  // Keep the legacy Claude default stable. Changing heads must not relabel that history.
  const faceOf = (engine: string | null | undefined) => (look === "cute" ? faceURL(bot, "cute", { engine: engine ?? "claude" }) : face);
  const running = chat.running;
  const runs = chat.runs?.length ? chat.runs : running ? [{ ...running, live: chat.live }] : [];
  // The typing bubble belongs to this turn, before its reply record (and first token) exists.
  const activeRun = runs.find((run) => run.turnId === running?.turnId) ?? runs[0];
  const activeHead = activeRun?.head ?? chat.messages.find((message) => message.id === activeRun?.messageId)?.engine;
  const two = (chat.heads?.engines.length ?? bot.heads?.length ?? 1) > 1;
  const engines = chat.heads?.engines ?? bot.heads ?? ["claude"];
  const extras: FrameExtras = { botId: bot.id, running: runs.length > 0, states: {} };
  // A running reply shows once it has words or a card; before that the typing bubble shows its steps.
  // A card from html_preview (`run.drafts`) is drawn on the reply line, one made here while the reply has none yet, so the
  // card stays in the same row when the line arrives. Nothing of it is stored; it goes with the run.
  const runningIds = new Set(runs.map((run) => run.messageId));
  const shown = chat.messages.filter((message) => !(runningIds.has(message.id) && !message.text && !message.htmlRenders?.length
    && !runs.some((run) => run.messageId === message.id && run.drafts?.length)));
  const drafted: MessageView[] = runs.filter((run) => run.drafts?.length && !chat.messages.some((message) => message.id === run.messageId))
    .map((run) => ({ id: run.messageId, role: "bot" as const, text: "", time: now.toISOString(), turnId: run.turnId, state: "streaming" as const, ...(run.head ? { engine: run.head } : {}) }));
  const runningShown = !!running && shown.some((message) => message.id === running.messageId && message.text);
  // ChatPayload.shownBackgroundTasks/backgroundRowIndex: one row at the latest bot reply/notice, with
  // source ids. Finished work clears with your next line; an older task finishing after it still appears.
  const lastUser = chat.messages.findLastIndex((message) => message.role === "user");
  const background: TaskChipView[] = chat.messages.flatMap((message, index) => (message.backgroundTasks ?? []).filter((task) =>
    task.status === "running" || (task.monitor && ["pending", "dispatching", "uncertain"].includes(task.monitor.callback)) || lastUser < 0 || index >= lastUser || (task.ended ?? -Infinity) > new Date(chat.messages[lastUser]!.time).getTime()
  ).map((task) => ({ ...task, message: message.id })));
  const lastYours = shown.findLastIndex((message) => message.role === "user");
  const rows = drafted.length ? [...shown, ...drafted] : shown;
  const backgroundRow = rows.findLast((message) => message.role === "bot" || message.role === "notice")?.id;
  if (backgroundRow) {
    // A worker waiting on its own wait (app_wait) ended its run but is not done: the wait's chip stands for it.
    const waiting = new Set((chat.routines ?? []).filter((routine) => WAITING_ROUTINE.has(routine.status)).map((routine) => routine.wait?.worker));
    for (let i = background.length - 1; i >= 0; i--) if (background[i]!.status === "completed" && waiting.has(background[i]!.id)) background.splice(i, 1);
    background.push(...routineChips(chat.routines ?? [], backgroundRow));
  }
  const messages: WebMessage[] = rows.map((message, index) => {
    if (message.state) extras.states[message.id] = message.state;
    const run = runs.find((candidate) => candidate.messageId === message.id);
    const choices: WebChoice[] | null = message.choices?.map((choice) => ({ label: choice.label, detail: choice.detail, recommended: choice.recommended, action: choice.action })) ?? null;
    // A running line without words leaves its steps to the typing bubble.
    const steps = run ? (message.text ? run.live : []) : message.steps;
    const htmlRenders = cardsOf(message, run?.drafts);
    const guest = guestOf(message);
    // A quoted waiting row: your bubble shows the words you typed, the row as a quote above them.
    const quoted = message.role === "user" ? readQuotedRow(message.text) : null;
    if (message.role === "bot" && message.sourceId && !guest) {
      // Said by a bot since removed.
      return { id: message.id, role: message.role, text: message.text, stamp: stamp(rows, index, now), avatar: faceOf(message.engine), choices, chosen: message.chosen ?? null, answer: message.answer ?? null, ignoredAt: message.ignoredAt,
        open: false, attachments: null, replyTo: null, replyPreview: null, openable: false, speaker: "A removed bot", steps: steps?.length ? steps.map(step) : null };
    }
    return {
      id: message.id,
      role: message.role,
      // Ticket mode's filing line is taken out of a finished reply by the core; a streaming one hides it here.
      ...(quoted ? { quotedRow: { name: quoted.name, rows: quoted.rows } } : {}),
      text: quoted ? quoted.words : message.role === "bot" && message.state === "failed" && !message.text ? "(The reply did not finish.)"
        : bot.ticketMode && message.state === "streaming" ? message.text.replace(TICKET_LINE_WRITING, "") : message.text,
      stamp: stamp(rows, index, now),
      avatar: guest ? guestFace(guest, message.engine) : message.role === "bot" ? faceOf(message.engine) : message.role === "notice" ? faceOf(null) : null,
      choices,
      chosen: message.chosen ?? null,
      answer: message.answer ?? null,
      ...(choices && message.questions?.length ? {
        questions: message.questions.map((question) => ({ question: question.question, multiple: question.multiple, options: question.options.map((choice) => ({ label: choice.label, detail: choice.detail, recommended: choice.recommended, action: choice.action })) })),
        picks: message.picks?.map((pick) => ({ options: [...pick.options], other: pick.other, skipped: pick.skipped, ...(pick.notes ? { notes: { ...pick.notes } } : {}) })) ?? null,
      } : {}),
      ignoredAt: message.ignoredAt,
      canIgnoreQuestion: !message.approval,
      open: !!choices && message.chosen == null && message.answer == null && !message.ignoredAt,
      attachments: message.attachments?.map((file): FileView => ({ name: file.name, kind: file.kind, url: file.url.startsWith("file:") ? attachmentURL(bot.id, file.url) : file.url, ...(file.missing ? { missing: true } : {}) })) ?? null,
      replyTo: message.replyTo ?? null,
      replyPreview: message.replyPreview ?? null,
      ...(message.role === "user" && message.via ? { via: message.via } : {}),
      ...((message.role === "user" || choices) && message.queued ? { queued: true } : {}),
      ...(message.notDelivered ? { notDelivered: message.notDelivered } : {}),
      openable: false,
      steps: steps?.length ? steps.map(step) : null,
      // Stopped or cut off: its words so far stay, and it says so.
      interrupted: message.role === "bot" && (message.interrupted || message.state === "stopped" || message.state === "failed") ? true : null,
      ...(message.graphicMode !== undefined ? { graphicMode: message.graphicMode } : {}),
      sourceAuthor: message.role === "bot" ? guest?.name ?? bot.name : null,
      sourceEngine: message.role === "bot" ? message.engine ?? "claude" : null,
      // With two heads: which head said a reply ("garden · Codex"), and who your line was for (`headLabel`).
      speaker: guest ? guest.name : two ? (message.role === "bot" && message.engine ? `${bot.name} · ${headName(message.engine)}` : message.role === "user" && message.to ? `to ${headName(message.to)}` : null) : null,
      seen: two && (message.role === "user" || message.role === "bot") ? engines.map((engine) => ({
        mark: markLetter(engine), name: headName(engine), seen: !!message.seenBy?.includes(engine),
        ...(message.role === "user" ? { recipient: !message.to || message.to === engine } : {}),
      })) : null,
      decisionID: message.decisionId ?? null,
      reactionEnabled: message.role !== "divider",
      reactions: reactions(message),
      tasks: message.id === backgroundRow && background.length ? background : null,
      // Replies before your latest line fold their finished subagents away (still in their steps).
      earlier: index < lastYours && !!steps?.length ? true : null,
      ...(htmlRenders.length ? { htmlRenders } : {}),
      displays: message.displays?.length ? message.displays.map(displayView) : null,
      workerCards: message.workerCards?.length ? message.workerCards.map((card) => ({ id: card.id, title: card.title, status: card.status, run: card.run, ...(card.taskId ? { taskId: card.taskId } : {}), at: card.at ?? null, ...(card.text ? { text: card.text } : {}), ...(card.warning ? { warning: card.warning } : {}), ...(card.waiting ? { waiting: card.waiting } : {}), ...(card.model ? { model: card.model } : {}), ...(card.displays?.length ? { displays: card.displays.map(displayView) } : {}), ...(card.error ? { error: card.error } : {}) })) : null,
      previews: message.previews?.length ? message.previews.map((preview) => ({ name: preview.name, data: preview.data })) : null,
      component: message.component ?? null,
      feedback: message.feedback ?? null,
      ...(message.state === "streaming" ? { streaming: true } : {}),
      ...(message.chartOverlay ? { chartOverlay: chartOverlayView(message.chartOverlay) } : {}),
    };
  });
  // Another bot answering here (called in with @) while the chat's own bot is not at work: its typing bubble.
  const answering = runs.length === 0 && bot.guest ? bots.find((other) => other.id === bot.guest) ?? null : null;
  const appSlash = [...appSlashCommands(bot, lang), { name: "chart", about: lang === "zh-Hant" ? "選擇圖種或繪製圖表" : "Choose or draw a chart" }];
  const state: ChatState = {
    botID: bot.id,
    graphicMode: bot.graphicMode,
    ...(bot.ticketMode ? { ticketMode: true } : {}),
    ...(bot.polishedMode ? { polishedMode: true } : {}),
    ...(bot.slidesMode ? { slidesMode: true } : {}),
    ...(bot.tickets ? { tickets: bot.tickets } : {}),
    ...(bot.graphicModeBlocked ? { graphicModeBlocked: bot.graphicModeBlocked } : {}),
    botName: bot.name,
    messages,
    ...(chat.history?.hasMore ? { history: chat.history } : {}),
    working: runs.length > 0 || !!answering,
    ...(bot.tokenSpeed ? { tokenSpeed: bot.tokenSpeed } : {}),
    // Codex waiting to try a refused request again: the typing bubble says so (`retry-note`).
    retrying: runs.length > 0 && bot.codexRetry ? { ...bot.codexRetry } : null,
    waitingForWorkers: runs.length === 0 && !answering && bot.subagents > 0,
    ...waiting(bot, chat.messages, now),
    // Call-ins not answered yet, by name: shown whether or not the chat's own bot is at work.
    callIns: (bot.callIns ?? []).map((call) => ({ name: bots.find((other) => other.id === call.id)?.name ?? "A bot", state: call.state })),
    answeringIn: bot.answeringIn ? bots.find((other) => other.id === bot.answeringIn)?.name ?? "another bot" : null,
    avatar: answering ? (look === "cute" ? faceURL(answering, "cute", { working: true }) : faceURL(answering, "original"))
      : look === "cute" ? faceURL(bot, "cute", { engine: activeHead, working: runs.length > 0, waiting: bot.approvals > 0 }) : faceURL(bot, "original"),
    ...(bots.length ? mentionNames(bot, bots) : {}),
    placeholder: placeholder(bot),
    ...(lang ? { lang } : {}),
    ...(chatAvatarSize ? { chatAvatarSize } : {}),
    ...(chatStyle === "board" ? { chatStyle } : {}),
    replyingTo,
    pendingFiles: (chat.pendingFiles ?? []).map((file) => ({ id: file.id, name: file.name, kind: file.kind, url: attachmentURL(bot.id, `pending:${file.id}`) })),
    components: componentInfos(components),
    live: running && !runningShown ? chat.live.map(step) : [],
    ...(!answering ? { liveRuns: runs.map((run) => {
      const head = run.head ?? chat.messages.find((message) => message.id === run.messageId)?.engine ?? "claude";
      return { id: run.turnId,
        avatar: look === "cute" ? faceURL(bot, "cute", { engine: head, working: true, waiting: bot.approvals > 0 }) : faceURL(bot, "original"),
        label: two ? `${bot.name} · ${headName(head)}` : bot.name,
        // Reply history may be collapsed; current activity must stay visible independently.
        live: run.live.map(step),
        retrying: head === "codex" ? bot.codexRetry ?? null : null };
    }) } : {}),
    // The / menu: the app's and plugins' commands, then the bot's own components, then the rest of the library (`ChatPayload`).
    slashCommands: [...appSlash, ...slashMenu(plugins, appSlash.map((row) => row.name))],
    messageMenu: menuItems(plugins, "message/context", lang),
    previewMenu: menuItems(plugins, "message/preview", lang),
    linkMenu: chatLinkMenu(plugins, lang),
    ...slashLists(bot, Object.keys(components).sort(), Object.keys(components).filter((name) => components[name]!.pinOnly)),
    ...headsParts(chat.heads, bot.heads),
    // Look Cute with two heads: the seen marks show each head's tiny character, not its letter (1.x `seenHeads`).
    seenHeads: look === "cute" && two ? Object.fromEntries(engines.map((engine) => [markLetter(engine), characterURL(engine)])) : null,
    // What plugins keep for the page to draw from (botling.board's pins).
    pluginData: chat.pluginData ?? {},
    // The "not right" flag on replies (developer mode; every chat but a subagent's).
    feedback,
    // ⋯ → 「這張不好」 on chart cards: a chat that can be used (not one whose chat file cannot be read); the core checks again.
    badChart: !bot.problem,
    decorations: (chat.decorations ?? []).map((decoration) => decorationView(decoration)),
  };
  return { state, extras };
}

const ASK_AFTER_END_MS = 24 * 3_600_000;

/**
 * What the right pane counts (core/bot/waiting-rows.ts lists the same): workers running or waiting and the bot's own
 * running commands and Monitors; `real`: those that wait for something, which alone open the pane by itself. A worker
 * that reported may have left a command running, which only the answer knows: with nothing else to count, a day after a
 * worker ended still counts as "ask" (0 rows).
 */
function waiting(bot: BotView, messages: readonly MessageView[], now: Date): { waits?: { rows: number; real: number } } {
  const workers = bot.subagentRows.filter((row) => !row.subBot && (row.status === "running" || row.wait));
  const listed = new Set(workers.map((row) => row.id));
  const commands = messages.flatMap((message) => message.backgroundTasks ?? []).filter((task) =>
    task.status === "running" && (task.kind === "command" || task.kind === "monitor") && !(task.owner && listed.has(task.owner.id))).length;
  const rows = workers.length + commands;
  const ask = rows > 0 || bot.subagentRows.some((row) => !row.subBot && row.endedAt !== null && now.getTime() - row.endedAt < ASK_AFTER_END_MS);
  return ask ? { waits: { rows, real: commands + workers.filter((row) => row.status !== "running"
    || (row.waitingOn && row.waitingOn.kind !== "apiRetry" && row.waitingOn.kind !== "process")).length } } : {};
}

function clock(iso: string | null): string | null {
  return iso ? new Date(iso).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false }) : null;
}

/**
 * A subagent's own conversation, read only (`ChatPayload.make(subagent:)`): its task as a line from
 * its bot, what it said with the tool calls before each, and its report at the end.
 */
export function subagentState(bot: BotView, subagent: SubagentView): { state: ChatState; extras: FrameExtras } {
  const face = faceURL(bot, "original");
  const extras: FrameExtras = { botId: bot.id, running: false, states: {} };
  const line = (id: string, role: "user" | "bot" | "error", text: string, steps: WebStep[], time: string | null = null, said?: { you?: boolean; queued?: boolean }): WebMessage => ({
    id: `${subagent.id}-${id}`, role, text, stamp: null, avatar: role === "bot" ? face : null, choices: null, chosen: null, answer: null, open: false,
    attachments: null, replyTo: null, replyPreview: null, openable: false, speaker: role === "user" && !said?.you ? bot.name : null,
    ...(said?.queued ? { queued: true } : {}),
    steps: steps.length ? steps.map((s) => (subagent.status !== "running" && s.kind === "tool" ? { ...s, done: true } : s)) : null, time,
  });
  const messages: WebMessage[] = [];
  messages.push(line("task", "user", subagent.prompt, [], clock(subagent.startedAt)));
  let pending: WebStep[] = [];
  let said = "";
  for (const view of subagent.steps) {
    if (view.kind === "text") {
      messages.push(line(view.id, "bot", view.title, pending));
      pending = [];
      said = view.title;
    } else if (view.kind === "message") {
      if (pending.length) messages.push(line(`${view.id}-before`, "bot", "", pending));
      pending = [];
      // Words put into the run under way (a steer) say who spoke and when; a waiting one is marked queued.
      messages.push(line(view.id, "user", view.title, [], view.from ? clock(view.time ?? null) : null, view.from ? { you: view.from === "user", queued: view.queued } : undefined));
      said = "";
    } else {
      pending.push(step(view));
    }
  }
  const running = subagent.status === "running";
  // Its words not delivered yet (its process still finishing background work): the last ones it was sent say so.
  const waiting = running ? subagent.waitingOn ?? null : null;
  if (waiting) {
    let left = waiting.queued;
    for (let i = messages.length - 1; i >= 0 && left > 0; i--) {
      if (messages[i]!.role !== "user") continue;
      messages[i] = { ...messages[i]!, queued: true, queuedOn: waiting };
      left -= 1;
    }
  }
  if (!running) {
    const result = subagent.result?.trim() ?? "";
    if (pending.length || (result && result !== said)) {
      const words = result || (subagent.status === "completed" ? "Finished." : subagent.status === "failed" ? "It failed." : "It was stopped.");
      messages.push(line("result", subagent.status === "completed" ? "bot" : "error", words, pending));
    }
    pending = [];
  }
  const state: ChatState = {
    botID: `${bot.id}/${subagent.id}`,
    botName: subagent.title,
    messages,
    working: running,
    avatar: faceURL(bot, "original"),
    placeholder: "",
    replyingTo: null,
    pendingFiles: [],
    components: {},
    live: running ? pending : [],
    slashCommands: [],
    subagent: {
      id: subagent.id, title: subagent.title, owner: subagent.owner, ...(subagent.host ? { host: subagent.host } : {}), status: subagent.status, type: subagent.type,
      engine: subagent.engine ?? (subagent.type === "codex-worker" || subagent.type === "codex" ? "codex" : subagent.type === "agy-worker" ? "agy" : subagent.type === "claude-worker" ? "claude" : bot.heads[0] ?? "claude"), model: subagent.model,
      runtime: subagent.runtime ?? null, outputTokens: subagent.outputTokens ?? null, tokenSpeed: subagent.tokenSpeed ?? null,
      startedAt: new Date(subagent.startedAt).getTime(), endedAt: subagent.endedAt ? new Date(subagent.endedAt).getTime() : null,
      ...(waiting ? { waitingOn: waiting } : {}),
      resumeRun: subagent.resumeRun ?? null,
      ...(subagent.wait ? { wait: subagent.wait } : {}),
      // R16: a worker on a satellite: the header's host badge, offline / gone (its transcript is drawn like a local one's).
      ...(subagent.satellite ? { satellite: subagent.satellite } : {}),
    },
  };
  return { state, extras };
}
