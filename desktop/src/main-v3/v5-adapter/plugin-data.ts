import { basename } from "node:path";
import { z } from "zod";
import type { Event, MessageView } from "../../contract";
import type { PilotInput, PilotResult } from "../../contract/pilot";
import { pilotProjectCwd } from "../../contract/pilot";
import { CARDS_ACCESS } from "../../contract/plugin-api-table";
import type { BotInfo } from "../../contract/plugin-events";
import type { BotSummary } from "../../contract/plugin-workspace";
import type { ChatView } from "../../contract/workspace-view";
import { PIN_AREA_PLUGIN, TERMINAL_PLUGIN } from "../../core/plugins/app-features";
import { BotParams, CHAT_DATA_BYTES, ChatDataParams, ChatParams, PluginOnly } from "../../core/plugins/request-params";
import type { BotTrack } from "./sync";
import { programMethod, type PluginPrograms, type ProgramGrant, type ProgramMethod } from "./plugin-programs";
import { noteProgramMethods } from "../v5-note/program";
import { NOTE_FRAME_BYTES, NOTE_PLUGIN } from "../../contract/pilot-note";
import { EMPTY_WAITING } from "./commands";

// The v5 desktop chat forwards this with the program's existing beforeSend hook.
const PIN_AREA_GUIDANCE = [
  "〔Pin Area actions〕 Use these tags outside code at the end of your reply.",
  'For work taking at least ten minutes or waiting for the user, use `<pin-card id="key" title="title" state="run|wait|done" min="25">status</pin-card>`.',
  "Keep at most three cards open. Reuse the id to update or finish a card, or use the id of an existing card the user pinned.",
  'Remove only your own cards with `<pin-card id="key" unpin="yes"/>`.',
  'Answer a message sent into a card with `<pin-say id="p-0001">your answer</pin-say>`.',
].join("\n");

export const SHIPPED_PROGRAM_GRANTS: readonly ProgramGrant[] = [
  { name: NOTE_PLUGIN, caller: "frame", permissions: ["files"], eager: true, maxLineBytes: NOTE_FRAME_BYTES },
  { name: TERMINAL_PLUGIN, caller: "frame", permissions: ["exec"] },
  {
    name: PIN_AREA_PLUGIN, caller: "chat", permissions: ["cards", "messages", "composer"],
    beforeSend: true, replyTags: true, guidance: PIN_AREA_GUIDANCE,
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
}

const Folder = z.strictObject({ folder: pilotProjectCwd });

export function programBot(track: BotTrack): BotInfo {
  const row = track.view();
  return { id: row.id, name: row.name, role: row.role, awake: true };
}

export class ProgramData {
  private readonly byBot = new Map<string, Map<string, unknown>>();

  constructor(private readonly host: ProgramDataHost) {}

  methods(): Map<string, ProgramMethod> {
    const { host } = this;
    return new Map([
      ...noteProgramMethods({
        exists: (id) => !!host.track(id), bots: () => [...host.tracks()].map(programBot),
        post: host.post, sendEngine: host.noteEngine, note: host.note, asset: host.noteAsset,
      }),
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
    ]);
  }

  view(botId: string): Record<string, unknown> {
    return Object.fromEntries(this.byBot.get(botId) ?? []);
  }

  drop(botId: string): void { this.byBot.delete(botId); }

  revoke(plugin: string): void {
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
  if (message.role === "user") return { ...message, text: program.displayUser(message.text) };
  if (message.role === "bot" && message.state === "done") return { ...message, text: program.displayReply(message.text) };
  return message;
}

export function presentProgramEvent(program: PluginPrograms, event: Event): Event {
  switch (event.type) {
    case "message.added":
    case "message.updated": return { ...event, message: presentProgramMessage(program, event.message) };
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
