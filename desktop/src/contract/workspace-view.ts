// The workspace view and the pure reducer that folds core events into it. Both sides use it: the renderer
// store (`renderer/store.ts`, which re-exports these names) and the main process's renderer adapter
// (`main-v3/adapter-*.ts`), so main never imports renderer code. Nothing here may import renderer-only
// modules; keep it pure (no I/O, no clocks).
import type {
  DoctorView, WaitingView, PendingFileView, PluginsView, SettingsView, BotView, ChatDecoration, ComponentInfoView,
  Event, HeadsView, ImportView, MessageView, RoutineView, RunningView, StepView, SubagentView,
} from "./index";

/** A turn under way and its steps so far (with two heads, two can run at once). */
export interface RunState { turnId: string; messageId: string; head?: "claude" | "codex" | "agy"; live: StepView[]; drafts?: import("./html-render").HtmlDraftView[] }

export interface ChatView {
  botId: string;
  messages: MessageView[];
  /** Older lines wait in the core (`chat.history`); absent when `messages` is all of it. */
  history?: { hasMore: boolean; older: number };
  /** The turn the typing bubble shows (the first of `runs`). */
  running: RunningView | null;
  /** The running turn's steps so far. */
  live: StepView[];
  runs?: RunState[];
  /** A bot with two heads: who new messages go to, the rounds line, the hand-offs. */
  heads?: HeadsView | null;
  /** What plugins draw among its messages (`chat.decorate`). */
  decorations?: ChatDecoration[];
  /** What plugins keep for the page to draw from (`chat.setData`), by plugin. */
  pluginData?: Record<string, unknown>;
  /** Files waiting in the input box. */
  pendingFiles?: PendingFileView[];
  /** Its routines, shown with its scheduled work. */
  routines?: RoutineView[];
}

export interface WorkspaceView {
  ready: boolean;
  bots: BotView[];
  imported: ImportView | null;
  chat: ChatView | null;
  /** The subagent being watched in the chat's place (its own conversation), if any. */
  subagent: SubagentView | null;
  /** Times the store re-synced from a snapshot (for tests and diagnostics). */
  resyncs: number;
  /** The component library as the page draws it. */
  components: Record<string, ComponentInfoView>;
  /** The plugin library, once asked for (`plugins.list`) or changed (`plugins.updated`). */
  plugins: PluginsView | null;
  /** The app's settings (language, avatar size, look…). */
  settings: SettingsView | null;
  doctor?: DoctorView | null;
  /** What waits on you across the bots, and managers' "In progress" (the right panel). */
  waiting: WaitingView;
  /** Set while the view was read from disk and the server has not answered yet (main-v3/offline-snapshot.ts): read only. */
  offline?: { lang: "en" | "zh-Hant" };
  /** The core is being replaced by a newer build (a fresh snapshot from the new core clears it). */
  coreSwap?: "draining" | "updating" | null;
  /** A plugin panel its program part opened (`ui.openView`), until closed. */
  pluginPanel?: { plugin: string; panel: string; title: string } | null;
  /** A plugin asked the window to show a bot with one of its tabs (`ui.showTab` with open); `seq` tells asks apart. */
  openTab?: { plugin: string; view: string; botId: string; seq: number } | null;
}

/** A plugin's panel goes with its plugin: none once that is turned off or removed (no plugin list: it stays). */
export function panelFor(panel: WorkspaceView["pluginPanel"], plugins: PluginsView | null | undefined): WorkspaceView["pluginPanel"] {
  return !panel || !plugins || plugins.plugins.some((plugin) => plugin.name === panel.plugin && plugin.enabled) ? panel : null;
}

export function apply(view: WorkspaceView, event: Event): WorkspaceView {
  // The plugin catalog's view goes to the Plugins page itself (PluginStore.tsx `usePluginStore`).
  if (event.type === "plugins.emit" || event.type === "plugins.store") return view;
  // A partial list (the server left out its biggest templates to fit one frame) updates what it names and keeps the rest
  // until a whole list arrives; a deleted component stays until then too (a resync brings the whole list).
  if (event.type === "components.updated") return { ...view, components: event.partial ? { ...view.components, ...event.components } : event.components };
  if (event.type === "plugins.updated") return { ...view, plugins: event.plugins, pluginPanel: panelFor(view.pluginPanel, event.plugins) };
  if (event.type === "plugins.open") return { ...view, pluginPanel: { plugin: event.plugin, panel: event.panel, title: event.title } };
  if (event.type === "plugins.openTab") return { ...view, openTab: { plugin: event.plugin, view: event.view, botId: event.botId, seq: (view.openTab?.seq ?? 0) + 1 } };
  if (event.type === "doctor.updated") return { ...view, doctor: event.doctor };
  if (event.type === "settings.updated") return { ...view, settings: event.settings };
  if (event.type === "waiting.updated") return { ...view, waiting: event.waiting };
  if (event.type === "core.swap") return { ...view, coreSwap: event.phase };
  if (event.type === "bot.removed") return { ...view, bots: view.bots.filter((bot) => bot.id !== event.botId) };
  if (event.type === "bot.updated") {
    const bots = view.bots.some((bot) => bot.id === event.bot.id)
      ? view.bots.map((bot) => (bot.id === event.bot.id ? event.bot : bot))
      : [...view.bots, event.bot];
    return { ...view, bots };
  }
  // A new line moves its chat up the column (`lastActivity`).
  if (event.type === "message.added" && view.bots.some((bot) => bot.id === event.botId && bot.lastActivity !== event.message.time)) {
    view = { ...view, bots: view.bots.map((bot) => (bot.id === event.botId ? { ...bot, lastActivity: event.message.time } : bot)) };
  }
  const chat = view.chat;
  if (!chat || event.botId !== chat.botId) return view;
  const withChat = (next: ChatView): WorkspaceView => ({ ...view, chat: next });
  const update = (id: string, change: (message: MessageView) => MessageView): ChatView => ({
    ...chat,
    messages: chat.messages.map((message) => (message.id === id ? change(message) : message)),
  });
  switch (event.type) {
    case "chat.page": {
      const { history: _history, ...rest } = chat;
      return withChat({ ...rest, messages: event.messages, ...(event.history ? { history: event.history } : {}) });
    }
    case "chat.meta":
      return withChat({ ...chat, ...event.meta });
    case "message.removed":
      return withChat({ ...chat, messages: chat.messages.filter((message) => message.id !== event.messageId) });
    case "routines.updated":
      return withChat({ ...chat, routines: event.routines });
    case "subagent.updated":
      return view.subagent?.id === event.subagent.id ? { ...view, subagent: event.subagent } : view;
    case "message.added":
      if (chat.messages.some((message) => message.id === event.message.id)) return view;
      return withChat({ ...chat, messages: [...chat.messages, event.message] });
    case "message.updated":
      if (!chat.messages.some((message) => message.id === event.message.id)) {
        // A line from an older page that is not loaded: it shows when that page is loaded.
        if (chat.history?.hasMore && chat.messages.length && event.message.time < chat.messages[0]!.time) return view;
        return withChat({ ...chat, messages: [...chat.messages, event.message] });
      }
      return withChat(update(event.message.id, () => event.message));
    case "turn.started": {
      const runs = [...(chat.runs ?? []).filter((run) => run.turnId !== event.turnId), { turnId: event.turnId, messageId: event.messageId, head: event.head, live: [] }];
      return withChat({ ...chat, runs, ...(chat.running ? {} : { running: { turnId: event.turnId, messageId: event.messageId }, live: [] }) });
    }
    case "turn.delta":
      return withChat(update(event.messageId, (message) => ({ ...message, text: message.text + event.text })));
    case "turn.steps": {
      const runs = (chat.runs ?? []).map((run) => (run.turnId === event.turnId ? { ...run, live: event.steps, ...(event.drafts ? { drafts: event.drafts } : {}) } : run));
      if (chat.running?.turnId !== event.turnId) return withChat({ ...chat, runs });
      return withChat({ ...chat, runs, live: event.steps });
    }
    case "turn.finished": {
      const next = update(event.messageId, (message) => ({ ...message, text: event.text, state: event.status }));
      const runs = (chat.runs ?? []).filter((run) => run.turnId !== event.turnId);
      if (chat.running?.turnId !== event.turnId) return withChat({ ...next, runs });
      // The other head's turn, if one runs, is the one shown now.
      const other = runs[0];
      return withChat({ ...next, runs, running: other ? { turnId: other.turnId, messageId: other.messageId } : null, live: other?.live ?? [] });
    }
    case "files.updated":
      return withChat({ ...chat, pendingFiles: event.files });
    case "heads.updated":
      return withChat({ ...chat, heads: event.heads });
    case "chat.pluginData": {
      const { [event.plugin]: _gone, ...rest } = chat.pluginData ?? {};
      return withChat({ ...chat, pluginData: event.data === null || event.data === undefined ? rest : { ...rest, [event.plugin]: event.data } });
    }
    case "chat.decorations":
      return withChat({ ...chat, decorations: event.decorations });
    default:
      return view;
  }
}
