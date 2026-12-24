// Remote v1 (docs/remote-v1.md "Component cards"): the components a line shows (`<show>`), for a paired device, and
// pinning one to its bot (botling.board).
//
// A device names a bot, a line and a card's place in it, nothing else. The agent finds the component in that line itself,
// checks the device's scope (again after every await) and copies out what the card is drawn from: its template, data and
// sizes. Never its command, folder, detail, error or pictures. Contents go in pieces bound to a hash, as widgets do.
//
// A pin is the computer's own (`plugins.call` to botling.board, the chat page's `pin` / `unpin`): from the card when the
// card has a command; by the component's name, as the computer's pin picker does, when the card is a snapshot and the
// picker offers that component; none otherwise (there are no snapshot pins). Nothing here sends, changes or allows a
// command: the plugin takes it from the line or the library, and runs it only where the computer's user allowed it.
import { createHash } from "node:crypto";
import type { MessageView } from "../contract";
import type { CallResult, DaemonPort } from "./gateway";
import { MAX_READ_LINES, type RemoteCard, type RemoteCardPin, type RemoteCardRef } from "./wire";
import { clean, field, fits, hashOf, readPins, record, REFRESH_LIFE_MS, type WidgetCaller, type Widgets } from "./widgets";

/** The computer's default for a pin's "every N minutes" (kept, unused while it refreshes when shown). */
const PIN_MINUTES = 15;
/** Cards of a line a device is told of, and done pins remembered by key. */
const MAX_CARDS = 20;
const KEPT_KEYS = 200;
const NAME_CHARS = 200;
/** The app draws `choices` as the line's buttons; these others only the computer can draw. */
const BUTTONS = "choices";
const COMPUTER_ONLY = new Set(["網頁預覽卡片", "inline-chart", "inline-report-block"]);

export interface CardArgs { botId: string; messageId: string; card: number; before?: string }
export interface CardPinArgs extends CardArgs { on: boolean; key: string }

type Display = NonNullable<MessageView["displays"]>[number];
type CardsDaemon = Pick<DaemonPort, "state" | "chat" | "older" | "component" | "componentSizes" | "pinAction">;

const fail = (code: "not_found" | "revoked" | "unavailable" | "bad_request" | "too_large" | "changed" | "busy", message: string): CallResult => ({ ok: false, error: { code, message } });

/** The cards a line shows. One shown with no data and nothing to get it from is drawn nowhere, as on the computer. */
export function remoteCards(message: MessageView, textLength: number): RemoteCardRef[] | undefined {
  if (message.role !== "bot" || !message.displays?.length) return undefined;
  const cards = message.displays.slice(0, MAX_CARDS).flatMap((display, index) => display.name === BUTTONS || (display.status === "empty" && !display.command) ? []
    : [{ index, name: clean(display.name, NAME_CHARS), at: display.at === null || display.at >= textLength ? null : display.at, rev: hashOf(JSON.stringify([display.data, display.status])) }]);
  return cards.length ? cards : undefined;
}

/** The components pinned on a bot, by name, as the computer's card bars mark them. */
export function pinnedCards(board: unknown): Array<{ name: string; waits?: true; id?: string }> {
  const out = new Map<string, { name: string; waits?: true; id?: string }>();
  for (const pin of readPins(board)) {
    const name = clean(pin.name, NAME_CHARS);
    // `id`: the pin a device allows when the component waits (allow.ts).
    if (!out.has(name)) out.set(name, { name, ...(pin.state === "approve" ? { waits: true as const, id: pin.id } : {}) });
  }
  return [...out.values()];
}

/** Whether the computer's pin picker offers this component: it lists only those with a command. */
function offered(board: unknown, name: string): boolean {
  const list = record(board) ? field(record(board)!, "pinChoices") : undefined;
  return Array.isArray(list) && list.some((choice) => !!record(choice) && field(record(choice)!, "name") === name);
}

function pinMode(board: unknown, display: Display): RemoteCard["pin"] {
  if (!record(board)) return "off";
  if (display.command) return "card";
  return offered(board, display.name) ? "live" : "none";
}

export class ChatCards {
  /** Pins and unpins go one at a time: each reads what is pinned, then changes it. */
  private tail: Promise<unknown> = Promise.resolve();
  /** What a key already came to, so a call sent again does nothing again (`<device>:<key>`). */
  private readonly done = new Map<string, { args: string; result: RemoteCardPin }>();

  constructor(private readonly daemon: CardsDaemon, private readonly widgets: Widgets) {}

  async read(caller: WidgetCaller, args: CardArgs): Promise<CallResult> {
    const found = await this.find(caller, args);
    if ("ok" in found) return found;
    const { display, board } = found;
    const name = clean(display.name, NAME_CHARS);
    const pin = pinMode(board, display);
    const answer = (result: Omit<RemoteCard, "name" | "pin">): CallResult => ({ ok: true, result: { name, pin, ...result } satisfies RemoteCard });
    if (COMPUTER_ONLY.has(display.name)) return answer({ state: "computer" });
    const template = this.daemon.component(display.name);
    if (template === null) return answer({ state: "gone" });
    if (!fits(template) || !fits(display.data)) return answer({ state: "large" });
    const status = display.status;
    const state: RemoteCard["state"] = !display.command ? "ok" : status === "approve" || status === "running" || status === "failed" ? status : display.data === "null" ? "empty" : "ok";
    // A command's card with no data yet has nothing to draw.
    if (display.command && display.data === "null") return answer({ state });
    const sizes = this.daemon.componentSizes(display.name);
    return answer({ state, template: hashOf(template), data: hashOf(display.data), ...(sizes.length ? { sizes } : {}), ...(display.images ? { pictures: true as const } : {}) });
  }

  async part(caller: WidgetCaller, args: CardArgs & { part: "template" | "data"; hash: string; offset: number }): Promise<CallResult> {
    const found = await this.find(caller, args);
    if ("ok" in found) return found;
    const content = args.part === "data" ? found.display.data : this.daemon.component(found.display.name);
    if (content === null) return fail("not_found", "That card is not in the chat any more.");
    if (!fits(content)) return fail("too_large", "This card is too large to send; open it on the computer.");
    if (hashOf(content) !== args.hash) return fail("changed", "The card changed; read it again.");
    return this.widgets.piece(args.hash, content, args.offset);
  }

  async pin(caller: WidgetCaller, args: CardPinArgs): Promise<CallResult> {
    const run = this.tail.then(() => this.change(caller, args));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async change(caller: WidgetCaller, args: CardPinArgs): Promise<CallResult> {
    const offline = () => fail("unavailable", "The Botling server is not connected; nothing was sent.");
    if (this.daemon.state() !== "live") return offline();
    const found = await this.find(caller, args);
    if ("ok" in found) return found;
    const key = `${caller.deviceId}:${args.key}`;
    const print = JSON.stringify([args.botId, args.messageId, args.card, args.on]);
    const before = this.done.get(key);
    if (before) return before.args === print ? { ok: true, result: before.result } : fail("bad_request", "That key was used for something else.");
    const { display, message, board } = found;
    const answer = (state: RemoteCardPin["state"]): CallResult => {
      const result: RemoteCardPin = { state };
      if (state === "pinned" || state === "unpinned") {
        this.done.set(key, { args: print, result });
        while (this.done.size > KEPT_KEYS) this.done.delete(this.done.keys().next().value!);
      }
      return { ok: true, result };
    };
    const held = readPins(board).find((pin) => pin.name === display.name);
    if (args.on && held) return answer("pinned");
    if (!args.on && !held) return answer("unpinned");
    let action;
    if (args.on) {
      const mode = pinMode(board, display);
      if ((mode !== "card" && mode !== "live") || this.daemon.component(display.name) === null) return fail("not_found", "That card cannot be pinned.");
      // The plugin upper-cases it; the same key gives the same pin, so it is never made twice.
      const id = uuidOf(key);
      action = mode === "card" ? { type: "pin" as const, id, messageID: message.id, index: args.card, refresh: "shown" as const, minutes: PIN_MINUTES }
        : { type: "pin" as const, id, name: display.name, refresh: "shown" as const, minutes: PIN_MINUTES };
    } else action = { type: "unpin" as const, id: held!.id };
    const outcome = await this.daemon.pinAction(args.botId, action, { lifeMs: REFRESH_LIFE_MS, allowed: () => caller.allowed(args.botId) });
    if (!outcome.ok) {
      if (outcome.code === "revoked") return fail("revoked", "This device is no longer paired with this host.");
      if (outcome.code === "unavailable") return offline();
    }
    // What the computer has now says whether it was done.
    const after = await this.daemon.chat(args.botId, true);
    if (!caller.allowed(args.botId)) return fail("revoked", "This device is no longer paired with this host.");
    const pinned = readPins(after.board).some((pin) => pin.name === display.name);
    if (pinned === args.on) return answer(args.on ? "pinned" : "unpinned");
    return answer(!outcome.ok && outcome.code === "unconfirmed" ? "unconfirmed" : "not_done");
  }

  /** The card in its line, for a device that sees the bot: a line a read can show, or one before `before`. `caller.now`: read now. */
  async find(caller: WidgetCaller, args: CardArgs): Promise<{ display: Display; message: MessageView; board: unknown } | Extract<CallResult, { ok: false }>> {
    const gone = () => fail("not_found", "That card is not in the chat.") as Extract<CallResult, { ok: false }>;
    if (!(await caller.sees(args.botId))) return fail("not_found", "No such bot on this host.") as Extract<CallResult, { ok: false }>;
    const chat = await this.daemon.chat(args.botId, caller.now);
    const named = (message: MessageView) => message.id === args.messageId;
    let message = chat.messages.filter((item) => item.role !== "divider").slice(-MAX_READ_LINES).find(named);
    if (!message && args.before !== undefined) message = (await this.daemon.older(args.botId, args.before))?.messages.find(named);
    if (!caller.allowed(args.botId)) return fail("revoked", "This device is no longer paired with this host.") as Extract<CallResult, { ok: false }>;
    if (!message || message.role !== "bot") return gone();
    const display = message.displays?.[args.card];
    if (!display || display.name === BUTTONS) return gone();
    return { display, message, board: chat.board };
  }
}

/** A UUID made from a text, the same each time. */
function uuidOf(text: string): string {
  const hex = createHash("sha256").update(text).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`.toUpperCase();
}
