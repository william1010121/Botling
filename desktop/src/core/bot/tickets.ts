// Ticket mode of one bot: the note each turn gets, filing its reply under a ticket, the app_tickets tool and what chat
// shows. The tickets themselves are the project's (plugin-sdk/tickets), shared with the 研究工單 tab; what is running
// (在跑) is running.ts.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { pathToFileURL } from "node:url";
import {
  fileReply, mergedKeys, partReports, reorganise, ticketBoard, undoReorganise, unfileReply, writeChatData, type ReplyLookup, type TicketCard, type TicketOp, type TicketTag,
} from "../../../plugin-sdk/tickets/chat";
import { askFocus, beginFullReport, partFolders } from "../../../plugin-sdk/tickets/full-report";
import { findReport } from "../../../plugin-sdk/tickets/store";
import type { Command, ResultOf } from "../../contract";
import { liveApprovalCommand } from "../../contract/live-source";
import type { PaneCard, TicketsView } from "../../contract/tickets";
import type { Bot } from "../bot";
import type { Engine } from "../heads";
import type { ToolCaller } from "../note-tools";
import { ticketNote } from "../prompt-arch/words";
import { attachedCard, paneCard, PinnedCard } from "./pane-cards";
import { BotRunning, type RunningHost } from "./running";
import { stateFile } from "../state-file";
import { swiftDateISO, type ChatRecord } from "../store/records";
import type { Turn } from "./types";

const clip = (text: string, limit: number) => text.length > limit ? text.slice(0, limit - 1) + "…" : text;
const firstLine = (text: string) => clip(text.replace(/\s+/g, " ").trim(), 80);
/** Unfiled replies `list` shows, newest last. */
const UNFILED = 60;
const NOTE_TICKETS = 40;
const PIN_LIMIT = 20;
const PIN_KEEP = 40;
/** Cards pinned on tickets, in <storeDir>: this bot's, since the attachment is in its chat. */
const PIN_FILE = "ticket-pins.json";
/** Where 4.0.0 kept them. It is the export of the bot's pinned components (server/exports), an array: only read here. */
const OLD_PIN_FILE = "pins.json";
const PIN_BYTES = 128 * 1024;
const Pins = z.object({ pins: z.array(PinnedCard.extend({ key: z.string() })) });
type Pin = z.infer<typeof Pins>["pins"][number];

type TicketHost = RunningHost & Readonly<Pick<Bot, "settings" | "records" | "subagents">>;
const BY_BOT = new WeakMap<Bot, BotTickets>();
/** The bot's ticket mode, made on first use. */
export function ticketsOf(bot: Bot): BotTickets {
  let made = BY_BOT.get(bot);
  if (!made) BY_BOT.set(bot, made = new BotTickets(bot));
  return made;
}

export class BotTickets {
  private cache: TicketCard[] | null = null;
  /** The `key`s merged into a ticket, read when a pin needs them. */
  private readonly merged = new Map<string, string[]>();
  /** Each ticket's report and its merged parts', as file URLs; read with the board. */
  private reports = new Map<string, { own: string | null; parts: (string | null)[] }>();
  /** The last filing, so a caller (a test, the tool) can wait for it. */
  filed: Promise<void> = Promise.resolve();

  readonly running: BotRunning;

  constructor(private readonly bot: TicketHost) {
    this.running = new BotRunning(bot);
  }

  private board(): TicketCard[] {
    if (!this.cache) {
      // A project folder that cannot be read has no tickets to show; filing and the tool report why.
      try { this.cache = ticketBoard(this.bot.profile.folder); }
      catch (error) { this.bot.log(`tickets could not be read: ${(error as Error).message}`); this.cache = []; }
    }
    return this.cache;
  }

  /** The ticket a reply was just filed on: marked in the pane. */
  private fresh: string | null = null;

  /** Read the tickets again when next asked: a turn ended, or the tab or a worker may have written. */
  forget() { this.cache = null; this.reports.clear(); this.merged.clear(); }

  private reportsOf(card: TicketCard) {
    let found = this.reports.get(card.id);
    if (!found) {
      const folder = this.bot.profile.folder, url = (path: string | null) => path ? pathToFileURL(path).href : null;
      const own = card.reportPath ? join(folder, card.reportPath) : null;
      found = { own: url(own && findReport(own) ? own : null), parts: partReports(folder, card.id, card.parts.slice(-40).map(part => part.id)).map(url) };
      this.reports.set(card.id, found);
    }
    return found;
  }

  /** Whether `url` is a report the pane offers to open. */
  isReport(url: string): boolean {
    return this.board().some(card => { const found = this.reportsOf(card); return found.own === url || found.parts.includes(url); });
  }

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
      const reports = this.reportsOf(card);
      return {
        report: reports.own,
        ...(card.id === this.fresh ? { fresh: true as const } : {}),
        filed: card.messages.filter(message => message.bot === this.bot.id && message.was).slice(-40)
          .map(message => ({ reply: message.reply, made: message.was!.made })),
        id: card.id, title: clip(card.title, 200), state: card.state, parent: card.parent,
        conclusion: card.conclusion === null ? null : clip(card.conclusion, 200),
        replies: [...mine].slice(-40),
        parts: card.parts.slice(-40).map((part, i) => ({
          report: reports.parts[i] ?? null,
          id: part.id, title: clip(part.title, 200), conclusion: part.conclusion === null ? null : clip(part.conclusion, 200), replies: own(part.replies, mine),
        })),
        open: card.open.slice(0, 30).map(text => clip(text, 200)),
      };
    });
    const picked = this.bot.settings.ticketTarget;
    const running = mode ? this.running.view() : [];
    return { ...(mode ? { ticketMode: true as const } : {}), tickets: { items, target: picked ?? this.latest(), picked: picked !== null, ...(running.length ? { running } : {}) } };
  }

  /** The composer's choice, taken by the message being sent now (also one that waits in line); none with the mode off. */
  take(): Turn["ticket"] {
    this.fresh = null;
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

  /** The note a turn gets: ticket mode's while it is on, and for a worker report's turn what came due with it. */
  compose(turn: Turn): string | null {
    this.running.resume(turn);
    const due = this.running.reportNote(turn);
    if (!this.bot.settings.ticketMode) { delete turn.ticket; return due; }
    this.forget();
    // The composer's choice came with the message (`take`); the app's own turns have none.
    turn.ticket ??= { target: null };
    const rows = [...this.board()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, NOTE_TICKETS)
      .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)))
      .map(card => `${card.id} [${card.state}]${card.parent ? ` under ${card.parent}` : ""} ${card.title}${card.conclusion ? ` — ${clip(card.conclusion, 80)}` : ""}`);
    const note = ticketNote(rows, turn.ticket.target, this.running.lines());
    return due ? `${due}\n\n${note}` : note;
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
      this.fresh = id;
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

  private pinFile() {
    return stateFile<z.infer<typeof Pins>>({ path: join(this.bot.profile.storeDir, PIN_FILE), schema: Pins,
      onCorrupt: this.bot.readOnly ? "fallback" : "keep-and-rename", maxBytes: PIN_BYTES, fallback: () => ({ pins: [] }) });
  }

  private pins(): Pin[] {
    try { return existsSync(join(this.bot.profile.storeDir, PIN_FILE)) ? this.pinFile().read().pins : this.takeOverPins(); }
    catch (error) { this.bot.log(`${PIN_FILE} could not be read: ${(error as Error).message}`); return []; }
  }

  /**
   * The pins 4.0.0 left in pins.json, kept in their own file from now on; anything else there is not ours and stays as it is.
   * The bot asks once while it is built: the exports write their array over pins.json soon after (`BotExports.start`).
   */
  takeOverPins(): Pin[] {
    const { storeDir } = this.bot.profile;
    if (existsSync(join(storeDir, PIN_FILE))) return [];
    const old = stateFile<z.infer<typeof Pins> | null>({ path: join(storeDir, OLD_PIN_FILE), schema: Pins, onCorrupt: "fallback", maxBytes: PIN_BYTES, fallback: () => null }).read();
    if (!old) return [];
    try { if (!this.bot.readOnly) this.pinFile().write(old); }
    catch (error) { this.bot.log(`${PIN_FILE} could not be saved: ${(error as Error).message}`); }
    return old.pins;
  }

  /**
   * The ticket each pin is on now (`id`), by the ticket's `key`, which a renumbering or an undo keeps: `own` when the pin was
   * made on it, else on one since merged into it. No entry: the ticket is gone, and its pin waits for an undo.
   */
  private places(pins: readonly Pin[]) {
    const places = new Map<string, { id: string; own: boolean }>();
    if (!pins.length) return places;
    const cards = this.board();
    for (const card of cards) places.set(card.key, { id: card.id, own: true });
    if (pins.some(pin => !places.has(pin.key))) {
      for (const card of cards) if (card.parts.length) for (const key of this.mergedKeys(card.id)) if (!places.has(key)) places.set(key, { id: card.id, own: false });
    }
    return places;
  }

  private mergedKeys(id: string): string[] {
    let keys = this.merged.get(id);
    if (!keys) this.merged.set(id, keys = mergedKeys(this.bot.profile.folder, id));
    return keys;
  }

  /** One card a ticket: the one pinned on it, else the last pinned on a ticket merged into it. */
  private shownPins() {
    const pins = this.pins(), places = this.places(pins), shown = new Map<string, Pin & { own: boolean }>();
    for (const pin of pins) {
      const place = places.get(pin.key);
      if (place && (place.own || !shown.get(place.id)?.own)) shown.set(place.id, { ...pin, own: place.own });
    }
    return shown;
  }

  private pinned(): PaneCard[] {
    return [...this.shownPins()].map(([id, pin]) => paneCard(id, pin));
  }

  /** The tickets among `cards` with two or more steps (the rows of the pane's step list) and no card of their own (none, or a
   * merged ticket's), for the bot to draw. */
  private needChart(cards: readonly TicketCard[]): { needChart?: string[] } {
    if (!this.bot.settings.ticketMode) return {};
    this.forget();
    const shown = this.shownPins();
    const ids = cards.filter(card => card.parts.length >= 2 && !shown.get(card.id)?.own).map(card => card.id);
    return ids.length ? { needChart: ids } : {};
  }

  /** app_tickets `pin`: keeps a card on a ticket; "" takes it off. */
  private pin(args: Record<string, unknown>): Record<string, unknown> {
    if (!this.bot.settings.ticketMode) throw new Error("Ticket mode is off for this bot: nothing is pinned.");
    this.forget();
    const id = String(args.id ?? "").toUpperCase();
    const ticket = this.board().find(card => card.id === id) ?? this.board().find(card => card.aliases.includes(id));
    if (!ticket) throw new Error(`There is no ticket ${id}.`);
    const asked = z.string().safeParse(args.card).data;
    if (asked === undefined) throw new Error("pin needs card: the id html_render returned (\"\" takes it off).");
    const card = asked === "" ? null : attachedCard(this.bot.store.directory, asked);
    const pins = this.pins(), places = this.places(pins);
    // Taking it off takes what merged tickets left too, or one of those would show in its place.
    const rest = pins.filter(pin => pin.key !== ticket.key && (card !== null || places.get(pin.key)?.id !== ticket.id));
    const others = new Set(rest.flatMap(pin => { const place = places.get(pin.key); return place && place.id !== ticket.id ? [place.id] : []; }));
    if (card && others.size >= PIN_LIMIT) throw new Error(`At most ${PIN_LIMIT} tickets keep a card: take one off first.`);
    const next = card ? [...rest, { key: ticket.key, ...card }] : rest;
    // Those of gone tickets are kept for an undo, the oldest let go first.
    while (next.length > PIN_KEEP) {
      const gone = next.findIndex(pin => !places.has(pin.key) && pin.key !== ticket.key);
      next.splice(Math.max(0, gone), 1);
    }
    if (!this.bot.readOnly) this.pinFile().write({ pins: next });
    return card ? { pinned: ticket.id } : { unpinned: ticket.id };
  }

  /** The pane's own presses and its watch (`tickets.pane`): only the user's page sends them. */
  async pane(cmd: Extract<Command, { type: "tickets.pane" }>): Promise<ResultOf<"tickets.pane">> {
    const none = { needsApproval: null };
    if (cmd.do === "open") await askFocus(this.bot.profile.folder, cmd.row ?? "");
    else if (cmd.do === "watch") {
      if (!this.bot.settings.ticketMode) return none;
      this.running.watch();
      const cards = [...this.running.cards(), ...this.pinned()];
      return cards.length ? { ...none, cards } : none;
    }
    else if (cmd.do === "dismiss") this.running.dismiss(cmd.row ?? "");
    else if (cmd.do === "unfile" || cmd.do === "split") {
      await this.filed;
      await unfileReply(this.bot.profile.folder, cmd.reply ?? "", cmd.do === "split");
      this.changed();
    } else {
      // The once-per-host approval, for a host a registered run reads.
      const host = cmd.host ?? "";
      if (!this.running.view().some(matter => matter.rows.some(row => row.host === host))) return none;
      // A run's script is asked for as the command it is (it has a space, a host never does).
      const command = host.includes(" ") ? host : liveApprovalCommand(host), state = this.bot.cards.commandApproval(command);
      if (!state) return none;
      if (state.approved) return cmd.do === "allow" ? { ...none, accepted: true } : none;
      if (cmd.do === "ask") return { needsApproval: { command, folder: state.folder, detail: null, card: `Ticket mode: ${host}`.slice(0, 100) } };
      if (cmd.command !== command || cmd.folder !== state.folder) throw new Error("That is not what was asked.");
      this.bot.cards.approveCommand(command);
      this.running.watch();
      return { ...none, accepted: true };
    }
    return none;
  }

  /** The app_tickets tool: the coordinator reads and reorganises tickets, and says what is running. */
  async tool(args: Record<string, unknown>, caller: ToolCaller, engine: Engine, turn?: Turn | null): Promise<unknown> {
    if (caller !== "coordinator") throw new Error("Only the bot itself changes tickets and what is running.");
    if (args.action === "run") return this.running.run(args, engine, turn);
    if (args.action === "next") return this.running.after(args, engine);
    if (args.action === "pin") return this.pin(args);
    const folder = this.bot.profile.folder;
    await this.filed;
    const brief = (cards: readonly TicketCard[]) => cards.map(({ id, title, state, conclusion, parent, aliases, open }) =>
      ({ id, title, state, conclusion, ...(parent ? { parent } : {}), ...(aliases.length ? { was: aliases } : {}), ...(open.length ? { open } : {}) }));
    if (args.action === "list") {
      const cards = ticketBoard(folder), filed = new Set(cards.flatMap(card => card.messages.map(message => message.reply)));
      const text = new Map(this.replies().map(record => [record.id, firstLine(record.text)]));
      const running = this.running.lines();
      return {
        ...(running.length ? { running } : {}),
        tickets: brief(cards).map((row, i) => ({ ...row,
          replies: cards[i]!.messages.map(message => ({ reply: message.reply, at: message.at.slice(0, 16), starts: text.get(message.reply) ?? "" })) })),
        unfiled: this.replies().filter(record => !filed.has(record.id)).slice(-UNFILED)
          .map(record => ({ reply: record.id, at: swiftDateISO(record.date).slice(0, 16), starts: firstLine(record.text) })),
        ...this.needChart(cards),
      };
    }
    if (args.action === "change") {
      if (!Array.isArray(args.ops)) throw new Error("change needs ops.");
      const done = await reorganise(folder, args.ops as TicketOp[], this.lookup);
      this.bot.settings.markTicketUsed();
      this.changed();
      return { done: true, undo: "action \"undo\" takes this whole change back", tickets: brief(done.tickets), ...this.needChart(done.tickets) };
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
        const folders = partFolders(folder, card.id, card.parts.map(part => part.id));
        const parts = card.parts.map((part, i) => `- ${part.id} ${part.title}: ${part.conclusion ?? ""}${folders[i] ? ` (its report and data: ${folders[i]})` : ""}`);
        files.push(await writeChatData(folder, card.id, [`# ${card.id} ${card.title}`, "", card.conclusion ?? "", ...(parts.length ? ["", ...parts] : []), "", ...said].join("\n")));
      }
      // Only a full report touches the tickets; an export alone just writes the chat.
      if (args.full !== true) return { files, next: "For a full report the user asked for, export again with full: true." };
      // Writing up: the report it has now is kept, and the tab shows the full one under way.
      const written = ids.map(wanted => (cards.find(row => row.id === wanted) ?? cards.find(row => row.aliases.includes(wanted)))!.id);
      await beginFullReport(folder, [...new Set(written)]);
      this.forget();
      return { files, next: `The full report goes on ${written[0]}. Load the research-tickets skill and hand these files to the report writer as it says under Full report.` };
    }
    throw new Error("action is list, change, undo, export, run or next.");
  }
}
