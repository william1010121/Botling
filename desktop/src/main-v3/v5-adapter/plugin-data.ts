import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { hasBriefing, stripBriefing } from "../../../plugin-sdk/pin-area-briefing";
import { z } from "zod";
import type { Command, Event, MessageView } from "../../contract";
import type { PilotInput, PilotResult } from "../../contract/pilot";
import { pilotProjectCwd } from "../../contract/pilot";
import { CARDS_ACCESS } from "../../contract/plugin-api-table";
import type { BotInfo } from "../../contract/plugin-events";
import type { BotSummary, CurrentChat } from "../../contract/plugin-workspace";
import type { ChatView } from "../../contract/workspace-view";
import { PIN_AREA_PLUGIN, TERMINAL_PLUGIN } from "../../core/plugins/app-features";
import { BotParams, CHAT_DATA_BYTES, ChatDataParams, ChatParams, PluginOnly, SendParams, ShowTabParams } from "../../core/plugins/request-params";
import { ofKind } from "../../core/plugins/contributions";
import { MARKED_BOTS_MAX } from "../../core/plugins/views";
import { hidesProgramMessage, type BotTrack } from "./sync";
import { programMethod, type PluginPrograms, type ProgramGrant, type ProgramMethod, type ProgramMethods } from "./plugin-programs";
import { noteProgramMethods, type NoteCardsBridge } from "../v5-note/program";
import { NOTE_FRAME_BYTES, NOTE_PLUGIN } from "../../contract/pilot-note";
import { BOARD_GRANT } from "./board-cards";
import { EMPTY_WAITING } from "./commands";

// As in v3, only the Pin Area hook's own briefing travels with a message when there are live pins.
const PIN_AREA_GUIDANCE = 'Update a card with `<pin-card id="p-0001" state="run|wait|done">status</pin-card>`. '
  + 'Answer a card with `<pin-say id="p-0001">answer</pin-say>`.';

export const SHIPPED_PROGRAM_GRANTS: readonly ProgramGrant[] = [
  { name: NOTE_PLUGIN, caller: "frame", permissions: ["files"], eager: true, maxLineBytes: NOTE_FRAME_BYTES },
  BOARD_GRANT,
  { name: TERMINAL_PLUGIN, caller: "frame", permissions: ["exec"] },
  {
    name: PIN_AREA_PLUGIN, caller: "chat", permissions: ["cards", "messages", "composer"],
    beforeSend: true, replyTags: true,
    addGuidance: (original, rewrite) => rewrite !== original && hasBriefing(rewrite) ? rewrite + "\n" + PIN_AREA_GUIDANCE : rewrite,
  },
];

export interface ProgramDataHost {
  track(bot: string): BotTrack | undefined;
  tracks(): Iterable<BotTrack>;
  chat(botId: string): ChatView | undefined;
  post(input: PilotInput): Promise<PilotResult>;
  emit(event: Event): void;
  noteEngine: Parameters<typeof noteProgramMethods>[0]["sendEngine"];
  note: Parameters<typeof noteProgramMethods>[0]["note"];
  noteAsset: Parameters<typeof noteProgramMethods>[0]["asset"];
  changed?(): void;
}

const Sent = z.object({ id: z.int().positive() });
const Folder = z.strictObject({ folder: pilotProjectCwd });

export function programBot(track: BotTrack): BotInfo {
  const row = track.view();
  return { id: row.id, name: row.name, role: row.role, awake: true };
}

export class ProgramData {
  private readonly byBot = new Map<string, Map<string, unknown>>();

  private readonly tabs = new Map<string, Set<string>>();
  private shown: Extract<Command, { type: "chat.shown" }> | null = null;

  constructor(private readonly host: ProgramDataHost) {}

  methods(noteCards?: NoteCardsBridge, extras: ReadonlyArray<readonly [string, ProgramMethod]> = []): ProgramMethods {
    const { host } = this;
    const note = new Map(noteProgramMethods({
      exists: (id) => !!host.track(id), bots: () => [...host.tracks()].map(programBot),
      post: host.post, sendEngine: host.noteEngine, note: host.note, asset: host.noteAsset,
    }, noteCards));
    const shared = new Map<string, ProgramMethod>([
      ["bots.list", programMethod(PluginOnly, () => [...host.tracks()].map(programBot))],
      ["workspace.current", programMethod(PluginOnly, (): CurrentChat | null => {
        const shown = this.shown;
        const track = shown?.botId ? host.track(shown.botId) : undefined;
        const engine = track?.heads[0];
        if (!shown || !track || !engine) return null;
        return { botId: track.botId, engine, sessionId: null, heads: [{ engine, sessionId: null }], view: shown.view, tab: shown.tab };
      })],
      ["ui.showTab", programMethod(ShowTabParams, ({ bot, view, on, open }, { plugin, manifest }) => {
        const target = host.track(bot);
        const tab = ofKind(manifest.contributions, "view").find((item) => item.id === view && item.where === "mainTab" && item.forRole === "marked");
        if (!target || !tab || !manifest.web) throw new Error("Unknown bot or marked tab.");
        const key = `${plugin}/${view}`;
        const marked = this.tabs.get(key) ?? new Set<string>();
        if (on && !marked.has(bot) && marked.size >= MARKED_BOTS_MAX) throw new Error("Too many bots are marked for this tab.");
        if (on !== marked.has(bot)) {
          if (on) marked.add(bot);
          else marked.delete(bot);
          if (marked.size) this.tabs.set(key, marked);
          else this.tabs.delete(key);
          host.changed?.();
        }
        if (on && open) host.emit({ type: "plugins.openTab", plugin, view, botId: target.botId });
        return null;
      })],
      ["bots.send", programMethod(SendParams, async ({ bot, text, as }, { plugin, current }) => {
        const target = host.track(bot);
        if (!target || !current()) throw new Error("No such bot.");
        const message = as === "user" ? text : `[${plugin}]
${text}`;
        const result = await host.post({ type: "send", id: target.botId, requestId: randomUUID(), text: message });
        if (!current() || host.track(bot) !== target || !result.ok) throw new Error("The plugin message could not be sent.");
        const sent = Sent.safeParse(result.value);
        if (!sent.success) throw new Error("Core v5 did not return the message ID.");
        return { messageId: target.views.get(sent.data.id) ?? String(sent.data.id) };
      }, "bots")],
      ["bots.folder", programMethod(BotParams, async ({ bot }, { current }) => {
        const track = host.track(bot);
        if (!track) return null;
        const result = await host.post({ type: "executionFolder", id: track.botId });
        if (!current() || host.track(bot) !== track || !result.ok) return null;
        const parsed = Folder.safeParse(result.value);
        return parsed.success ? parsed.data.folder : null;
      }, "exec")],
      ["chat.messages", programMethod(ChatParams, ({ bot, limit }) => {
        const track = host.track(bot);
        if (!track) throw new Error("No such bot.");
        return {
          botId: track.botId, name: track.project.name, unread: track.unread, tasks: [],
          messages: host.chat(track.botId)?.messages.slice(-limit) ?? [],
        };
      }, "messages")],
      ["chat.setData", programMethod(ChatDataParams, ({ bot, data }, { plugin }) => {
        const track = host.track(bot);
        if (!track) throw new Error("No such bot.");
        this.set(track.botId, plugin, data ?? null);
        return null;
      }, CARDS_ACCESS.permission)],
      ["workspace.bots", programMethod(PluginOnly, () => [...host.tracks()].map((track): BotSummary => {
        const row = track.view();
        return {
          ...programBot(track), parent: row.parent ?? null, folder: basename(row.folder), engine: track.heads[0] ?? "claude",
          busy: track.working, asleep: false, avatar: row.avatar, pinned: false, lastActivity: row.lastActivity ?? null,
          job: null, subagents: row.subagents, guest: false, approvals: row.approvals,
          status: { key: row.phase, text: row.phase }, lastReply: null,
        };
      }))],
      ["workspace.waiting", programMethod(PluginOnly, () => EMPTY_WAITING)],
      ...extras,
    ]);
    return (plugin, method) => (plugin === NOTE_PLUGIN ? note.get(method) : undefined) ?? shared.get(method);
  }

  chatShown(cmd: Extract<Command, { type: "chat.shown" }>): void { this.shown = cmd; }

  marked(plugin: string, view: string): string[] { return [...(this.tabs.get(`${plugin}/${view}`) ?? [])]; }

  view(botId: string): Record<string, unknown> {
    return Object.fromEntries(this.byBot.get(botId) ?? []);
  }

  drop(botId: string): void {
    this.byBot.delete(botId);
    for (const [key, bots] of this.tabs) {
      bots.delete(botId);
      if (!bots.size) this.tabs.delete(key);
    }
  }

  revoke(plugin: string): void {
    for (const key of this.tabs.keys()) if (key.startsWith(`${plugin}/`)) this.tabs.delete(key);
    for (const [botId, data] of this.byBot) if (data.has(plugin)) this.set(botId, plugin, null);
  }

  private set(botId: string, plugin: string, data: unknown): void {
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text) > CHAT_DATA_BYTES) throw new Error("Chat plugin data is larger than 1 MB.");
    const byPlugin = this.byBot.get(botId) ?? new Map<string, unknown>();
    if (text === JSON.stringify(byPlugin.get(plugin)) || (data === null && !byPlugin.has(plugin))) return;
    if (data === null) byPlugin.delete(plugin);
    else byPlugin.set(plugin, data);
    if (byPlugin.size) this.byBot.set(botId, byPlugin);
    else this.byBot.delete(botId);
    this.host.emit({ type: "chat.pluginData", botId, plugin, data });
  }
}

export function presentProgramMessage(program: PluginPrograms, message: MessageView): MessageView {
  if (message.role === "user") return { ...message, text: stripBriefing(message.text) };
  if (message.role === "bot" && message.state === "done") return { ...message, text: program.displayReply(message.text) };
  return message;
}

export function presentProgramEvent(program: PluginPrograms, event: Event): Event | null {
  switch (event.type) {
    case "message.added":
    case "message.updated": {
      const message = presentProgramMessage(program, event.message);
      if (event.type === "message.added" && hidesProgramMessage(event.message, message)) return null;
      return { ...event, message };
    }
    case "turn.finished": return { ...event, text: program.displayReply(event.text) };
    default: return event;
  }
}

/** The view's live message/turn events are also the program part's event source. */
export function notifyProgram(program: PluginPrograms, event: Event, track: (botId: string) => BotTrack | undefined): void {
  const tags = (botId: string, text: string) => {
    const bot = track(botId);
    if (bot) program.replyTags(programBot(bot), text);
  };
  switch (event.type) {
    case "message.added": {
      const { id, role, text, state } = event.message;
      if (role === "bot" && state === "done") {
        tags(event.botId, text);
        program.event("messagePosted", { botId: event.botId, role, text: program.displayReply(text), id });
      }
      break;
    }
    case "turn.started":
      program.event("turnStarted", { botId: event.botId, turnId: event.turnId });
      break;
    case "turn.finished":
      if (event.status === "done") {
        tags(event.botId, event.text);
        program.event("messagePosted", { botId: event.botId, role: "bot", text: program.displayReply(event.text), id: event.messageId });
      }
      program.event("turnFinished", { botId: event.botId, ok: event.status === "done", reply: program.displayReply(event.text) });
      break;
    case "subagent.updated": {
      const worker = event.subagent;
      if (worker.status !== "running") program.event("workerDone", {
        botId: event.botId, workerId: worker.id, status: worker.status, report: worker.result ?? "",
      });
      break;
    }
  }
}
