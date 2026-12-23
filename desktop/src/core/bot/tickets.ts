// Ticket mode of one bot: the note each turn gets, filing its reply under a ticket, the app_tickets tool and what chat
// shows. The tickets themselves are the project's (plugin-sdk/tickets), shared with the 研究工單 tab.
import {
  fileReply, reorganise, ticketBoard, undoReorganise, writeChatData, type ReplyLookup, type TicketCard, type TicketOp, type TicketTag,
} from "../../../plugin-sdk/tickets/chat";
import type { TicketsView } from "../../contract/tickets";
import type { Bot } from "../bot";
import type { ToolCaller } from "../note-tools";
import { ticketNote } from "../prompt-arch/words";
import { swiftDateISO, type ChatRecord } from "../store/records";
import type { Turn } from "./types";

const clip = (text: string, limit: number) => text.length > limit ? text.slice(0, limit - 1) + "…" : text;
const firstLine = (text: string) => clip(text.replace(/\s+/g, " ").trim(), 80);
/** Unfiled replies `list` shows, newest last. */
const UNFILED = 60;
const NOTE_TICKETS = 40;

type TicketHost = Readonly<Pick<Bot, "id" | "profile" | "settings" | "records" | "subagents" | "log" | "updated">>;
const BY_BOT = new WeakMap<Bot, BotTickets>();
/** The bot's ticket mode, made on first use. */
export function ticketsOf(bot: Bot): BotTickets {
  let made = BY_BOT.get(bot);
  if (!made) BY_BOT.set(bot, made = new BotTickets(bot));
  return made;
}

export class BotTickets {
  private cache: TicketCard[] | null = null;
  /** The last filing, so a caller (a test, the tool) can wait for it. */
  filed: Promise<void> = Promise.resolve();

  constructor(private readonly bot: TicketHost) {}

  private board(): TicketCard[] {
    if (!this.cache) {
      // A project folder that cannot be read has no tickets to show; filing and the tool report why.
      try { this.cache = ticketBoard(this.bot.profile.folder); }
      catch (error) { this.bot.log(`tickets could not be read: ${(error as Error).message}`); this.cache = []; }
    }
    return this.cache;
  }

  /** Read the tickets again when next asked: a turn ended, or the tab or a worker may have written. */
  forget() { this.cache = null; }

  private newest(card: TicketCard) {
    return card.messages.filter(message => message.bot === this.bot.id).at(-1);
  }

  /** The ticket this bot filed on last. */
  private latest(): string | null {
    let found: { id: string; at: string } | null = null;
    for (const card of this.board()) {
      const at = this.newest(card)?.at;
      if (at && (!found || at > found.at)) found = { id: card.id, at };
    }
    return found?.id ?? null;
  }

  view(): { ticketMode?: true; tickets?: TicketsView } {
    const mode = this.bot.settings.ticketMode;
    // A bot that never used ticket mode reads no ticket files.
    if (!mode && !this.bot.settings.ticketUsed) return {};
    const own = (replies: readonly string[], mine: ReadonlySet<string>) => replies.filter(reply => mine.has(reply)).slice(-40);
    const cards = this.board().length > 150
      ? [...this.board()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 150) : this.board();
    const items = cards.map(card => {
      const mine = new Set(card.messages.filter(message => message.bot === this.bot.id).map(message => message.reply));
      return {
        id: card.id, title: clip(card.title, 200), state: card.state, parent: card.parent,
        conclusion: card.conclusion === null ? null : clip(card.conclusion, 200),
        replies: [...mine].slice(-40),
        parts: card.parts.slice(-40).map(part => ({
          id: part.id, title: clip(part.title, 200), conclusion: part.conclusion === null ? null : clip(part.conclusion, 200), replies: own(part.replies, mine),
        })),
        open: card.open.slice(0, 30).map(text => clip(text, 200)),
      };
    });
    const picked = this.bot.settings.ticketTarget;
    return { ...(mode ? { ticketMode: true as const } : {}), tickets: { items, target: picked ?? this.latest(), picked: picked !== null } };
  }

  /** The composer's choice, taken by the message being sent now (also one that waits in line); none with the mode off. */
  take(): Turn["ticket"] {
    if (!this.bot.settings.ticketMode) return undefined;
    const target = this.bot.settings.ticketTarget;
    if (target !== null) {
      this.bot.settings.setTicketTarget(null);
      this.bot.updated();
    }
    return { target };
  }

  /** Whether this turn's reply is filed: a message sent with ticket mode on, or the app's own turn while it is on. */
  private sent(turn: Turn): Turn["ticket"] {
    return turn.ticket ?? (turn.origin !== "user" && this.bot.settings.ticketMode ? { target: null } : undefined);
  }

  files(turn: Turn) { return this.sent(turn) !== undefined; }

  /** The note a turn gets while ticket mode is on. */
  compose(turn: Turn): string | null {
    if (!this.bot.settings.ticketMode) { delete turn.ticket; return null; }
    this.forget();
    // The composer's choice came with the message (`take`); the app's own turns have none.
    turn.ticket ??= { target: null };
    const rows = [...this.board()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, NOTE_TICKETS)
      .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)))
      .map(card => `${card.id} [${card.state}]${card.parent ? ` under ${card.parent}` : ""} ${card.title}${card.conclusion ? ` — ${clip(card.conclusion, 80)}` : ""}`);
    return ticketNote(rows, turn.ticket.target, this.latest());
  }

  /** Files a finished reply (`record`: its chat line; null when it showed nothing). */
  replied(turn: Turn, record: ChatRecord | null, tag: TicketTag | undefined, ended: readonly string[]) {
    this.forget();
    const sent = this.sent(turn);
    if (!sent) return;
    const started = [...this.bot.subagents.list.filter(row => !row.parentID && row.startedAt >= turn.started).map(row => row.id), ...turn.followed ?? []];
    const ask = this.bot.records.find(row => row.id === turn.userId);
    this.filed = fileReply(this.bot.profile.folder, {
      bot: this.bot.id, ...(record ? { reply: record.id } : {}), ...(turn.userId ? { ask: turn.userId } : {}),
      ...(tag ? { tag } : {}), target: sent.target, started, reports: ended, words: ask?.text || record?.text || "",
    }).then(id => {
      if (!id) return;
      this.bot.settings.markTicketUsed();
      this.changed();
    }, error => this.bot.log(`the reply was not filed under a ticket: ${(error as Error).message}`));
  }

  private changed() {
    this.forget();
    this.bot.updated();
  }

  private replies(): ChatRecord[] {
    return this.bot.records.filter(record => record.role === "bot" && !!record.text);
  }

  private lookup: ReplyLookup = (reply) => {
    const at = this.bot.records.findIndex(record => record.id === reply && record.role === "bot");
    if (at < 0) return null;
    const ask = this.bot.records.slice(0, at).findLast(record => record.role === "user");
    return { bot: this.bot.id, ...(ask ? { ask: ask.id } : {}), at: swiftDateISO(this.bot.records[at]!.date) };
  };

  /** The app_tickets tool: the coordinator reads the tickets, reorganises them, undoes that, or exports their chat. */
  async tool(args: Record<string, unknown>, caller: ToolCaller): Promise<unknown> {
    if (caller !== "coordinator") throw new Error("Only the bot itself reorganises tickets.");
    const folder = this.bot.profile.folder;
    await this.filed;
    const brief = (cards: readonly TicketCard[]) => cards.map(({ id, title, state, conclusion, parent, aliases, open }) =>
      ({ id, title, state, conclusion, ...(parent ? { parent } : {}), ...(aliases.length ? { was: aliases } : {}), ...(open.length ? { open } : {}) }));
    if (args.action === "list") {
      const cards = ticketBoard(folder), filed = new Set(cards.flatMap(card => card.messages.map(message => message.reply)));
      const text = new Map(this.replies().map(record => [record.id, firstLine(record.text)]));
      return {
        tickets: brief(cards).map((row, i) => ({ ...row,
          replies: cards[i]!.messages.map(message => ({ reply: message.reply, at: message.at.slice(0, 16), starts: text.get(message.reply) ?? "" })) })),
        unfiled: this.replies().filter(record => !filed.has(record.id)).slice(-UNFILED)
          .map(record => ({ reply: record.id, at: swiftDateISO(record.date).slice(0, 16), starts: firstLine(record.text) })),
      };
    }
    if (args.action === "change") {
      if (!Array.isArray(args.ops)) throw new Error("change needs ops.");
      const done = await reorganise(folder, args.ops as TicketOp[], this.lookup);
      this.bot.settings.markTicketUsed();
      this.changed();
      return { done: true, undo: "action \"undo\" takes this whole change back", tickets: brief(done.tickets) };
    }
    if (args.action === "undo") {
      const done = await undoReorganise(folder);
      this.changed();
      return { undone: done.undone, tickets: brief(done.tickets) };
    }
    if (args.action === "export") {
      const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
      if (!ids.length) throw new Error("export needs ids.");
      const cards = ticketBoard(folder), records = new Map(this.bot.records.map(record => [record.id, record]));
      const files: string[] = [];
      for (const wanted of ids) {
        const card = cards.find(row => row.id === wanted) ?? cards.find(row => row.aliases.includes(wanted));
        if (!card) throw new Error(`There is no ticket ${wanted}.`);
        const said = card.messages.flatMap(message => {
          const ask = records.get(message.ask ?? ""), reply = records.get(message.reply);
          return reply ? [`## ${message.at.slice(0, 16)}`, ...(ask ? ["", "**User:**", "", ask.text] : []), "", "**Reply:**", "", reply.text, ""] : [];
        });
        const parts = card.parts.map(part => `- ${part.id} ${part.title}: ${part.conclusion ?? ""}`);
        files.push(await writeChatData(folder, card.id, [`# ${card.id} ${card.title}`, "", card.conclusion ?? "", ...(parts.length ? ["", ...parts] : []), "", ...said].join("\n")));
      }
      return { files, next: "For a full report the user asked for, load the research-tickets skill and hand these to the report writer as it says under Ticket mode." };
    }
    throw new Error("action is list, change, undo or export.");
  }
}
