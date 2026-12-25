// Remote v1 (docs/remote-v1.md): the components a bot has pinned (botling.board), for a paired device: look and refresh.
//
// What a device gets is copied field by field from the plugin's `chat.pluginData` (as `chat.open` gives it) and from the
// component library (`chat.snapshot`): a pin's id, name, chip, state, the Mac's own time text, its component's template
// and its data. Never its command, folder, detail, error, card, images or the picker's list. A device names a bot and a
// pin id of that bot's list, never a component, path or command.
//
// `widgets.read` gives the list with a hash of each template and data; `widgets.part` gives one of them, gzipped, in
// pieces that fit a frame. `widgets.refresh` asks the plugin to run again what the computer already allowed: with a pin
// id what its ↻ does (`pinCommand`, `force`, no command), without one what opening it on the computer does (`pinShown`,
// with the ids of this list). The plugin's approval request is dropped (it carries the command). At most one refresh per
// pin in 30 s and one at a time per device; nothing is queued while botlingd is away. `pinsVisible` is never sent: it
// would replace the computer's own list of visible pins.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { z } from "zod";
import { guard } from "../contract/guard";
import type { ActLimits, CallResult } from "./gateway";
import { fail } from "./lines";
import {
  MAX_WIDGET_BYTES, MAX_WIDGET_CHUNK, MAX_WIDGETS, type RemoteWidget, type RemoteWidgetPart, type RemoteWidgetRefresh, type RemoteWidgets,
  type RemoteWidgetSummary,
} from "./wire";

const isNumber = guard(z.custom<number>((value) => typeof value === "number"));

export const BOARD_PLUGIN = "botling.board";
/** A pin is not run again from a device sooner than this. */
export const REFRESH_EVERY_MS = 30_000;
/** A refresh botlingd has not answered this soon is given up. */
export const REFRESH_LIFE_MS = 5_000;
/** Gzipped contents kept for the next pieces. */
const KEPT = 8;
const NAME_CHARS = 80;
const CHIP_CHARS = 40;

/** What a device asks of the plugin: a refresh, or a card's pin or unpin (chat-cards.ts). Never with a command. */
export type PinAction =
  | { type: "pinCommand"; id: string; force: true } | { type: "pinShown"; ids: string[] }
  | { type: "pin"; id: string; messageID?: string; index?: number; name?: string; refresh: "shown"; minutes: number }
  | { type: "unpin"; id: string };
/** `unavailable`: never sent. `refused`: botlingd did not apply it. `unconfirmed`: sent, no answer: it may have run. */
export type PinOutcome = { ok: true; result: unknown } | { ok: false; code: "unavailable" | "revoked" | "refused" | "unconfirmed" };

/** What the widgets need of botlingd. */
export interface WidgetDaemon {
  state(): "live" | "connecting" | "offline";
  /** The bot's chat: `board` is botling.board's `chat.pluginData`. Followed, so changes are noticed. `now`: read now. */
  chat(botId: string, now?: boolean): Promise<{ board?: unknown }>;
  /** A component's template, from the library as `bots()` last read it; null: there is none. */
  component(name: string): string | null;
  /** The sizes its about.md hints at, by which the computer picks the one an opened pin is drawn at. */
  componentSizes(name: string): string[];
  pinAction(botId: string, action: PinAction, limits: ActLimits): Promise<PinOutcome>;
}

/** A pin as read from the plugin's data: what may go to a device, and what decides a refresh. */
interface Pin {
  id: string;
  name: string;
  chip: RemoteWidget["chip"];
  state: RemoteWidget["state"];
  ranAt: string | null;
  data: string;
  /** It has a command (never sent), so ↻ applies. */
  command: boolean;
  /** Refreshed "when shown". */
  shown: boolean;
}

export const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null);
export const field = (from: Record<string, unknown>, key: string): unknown => (Object.hasOwn(from, key) ? from[key] : undefined);
export const clean = (text: string, most: number): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, most);

/** The pins in the plugin's data, in its order; anything of another shape is left out. */
export function readPins(board: unknown): Pin[] {
  const list = record(board) ? field(record(board)!, "pins") : undefined;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: Pin[] = [];
  for (const entry of list) {
    const pin = record(entry);
    const display = pin ? record(field(pin, "display")) : null;
    if (!pin || !display) continue;
    const id = field(pin, "id");
    const name = field(pin, "name");
    if (typeof id !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(id) || seen.has(id) || typeof name !== "string" || !name || name.length > 200) continue;
    seen.add(id);
    const chip = record(field(pin, "chip"));
    const text = chip ? field(chip, "text") : undefined;
    const tone = chip ? field(chip, "tone") : undefined;
    const status = field(display, "status");
    const ranAt = field(display, "ranAt");
    const data = field(display, "data");
    out.push({
      id, name,
      chip: typeof text === "string" ? { text: clean(text, CHIP_CHARS), tone: tone === "good" || tone === "warning" || tone === "bad" ? tone : "neutral" } : null,
      state: status === "running" || status === "failed" || status === "approve" ? status : "ok",
      // The Mac's own time text ("10:42", "Dec 3, 14:02"), nothing that is not one.
      ranAt: typeof ranAt === "string" && /^[A-Za-z0-9 ,:\u202f]{1,32}$/.test(ranAt) ? ranAt : null,
      data: typeof data === "string" ? data : "null",
      command: typeof field(display, "command") === "string" && field(display, "command") !== "",
      shown: field(pin, "refresh") === "shown",
    });
  }
  return out;
}

export const hashOf = (content: string): string => createHash("sha256").update(content).digest("base64url").slice(0, 16);
export const fits = (content: string): boolean => Buffer.byteLength(content) <= MAX_WIDGET_BYTES;

export interface WidgetCaller {
  deviceId: string;
  /** Read the bot's pins now rather than from what is kept (a refresh acts on them). */
  now?: boolean;
  /** Whether the device sees this bot now (botlingd read). */
  sees(botId: string): Promise<boolean>;
  /** Whether it is still paired with that bot in its scope, without waiting: asked again after every read. */
  allowed(botId: string): boolean;
}

export class Widgets {
  /** When each pin was last refreshed from a device, by `<botId>/<pinId>`. */
  private readonly ran = new Map<string, number>();
  private readonly busy = new Set<string>();
  private readonly zipped = new Map<string, Buffer>();

  constructor(private readonly daemon: WidgetDaemon, private readonly now: () => number = Date.now) {}

  /** `chat.read`'s `widgets`: the header button. Undefined (no button) when no pin of the bot can be drawn. */
  summary(board: unknown): RemoteWidgetSummary | undefined {
    const pins = readPins(board).slice(0, MAX_WIDGETS);
    if (!pins.some((pin) => this.daemon.component(pin.name) !== null)) return undefined;
    const tones = pins.map((pin) => pin.chip?.tone);
    return { count: pins.length, tone: tones.includes("bad") ? "bad" : tones.includes("warning") ? "warning" : null };
  }

  async read(caller: WidgetCaller, botId: string): Promise<CallResult> {
    const pins = await this.pins(caller, botId);
    if (!Array.isArray(pins)) return pins;
    const items = pins.slice(0, MAX_WIDGETS).map((pin): RemoteWidget => {
      const template = this.daemon.component(pin.name);
      const view: RemoteWidget = {
        id: pin.id, name: clean(pin.name, NAME_CHARS), chip: pin.chip, state: pin.state, ...(pin.ranAt ? { ranAt: pin.ranAt } : {}),
      };
      if (template === null) return { ...view, gone: true };
      if (!fits(template) || !fits(pin.data)) return { ...view, large: true };
      const sizes = this.daemon.componentSizes(pin.name);
      return { ...view, ...(sizes.length ? { sizes } : {}), ...(pin.command ? { refreshable: true as const } : {}), template: hashOf(template), data: hashOf(pin.data) };
    });
    const result: RemoteWidgets = { botId, items, ...(pins.length > MAX_WIDGETS ? { cut: true as const } : {}) };
    return { ok: true, result };
  }

  async part(caller: WidgetCaller, args: { botId: string; id: string; part: "template" | "data"; hash: string; offset: number }): Promise<CallResult> {
    const pins = await this.pins(caller, args.botId);
    if (!Array.isArray(pins)) return pins;
    const pin = pins.slice(0, MAX_WIDGETS).find((one) => one.id === args.id);
    const content = pin ? (args.part === "data" ? pin.data : this.daemon.component(pin.name)) : null;
    if (content === null) return fail("not_found", "That widget is not on this bot any more.");
    if (!fits(content)) return fail("too_large", "This widget is too large to send; open it on the computer.");
    if (hashOf(content) !== args.hash) return fail("changed", "The widget changed; read it again.");
    return this.piece(args.hash, content, args.offset);
  }

  /** One gzipped piece of a template or data whose hash the caller has checked. */
  piece(hash: string, content: string, offset: number): CallResult {
    const whole = this.gzipped(hash, content);
    if (offset >= whole.length) return fail("bad_request", "Past the end.");
    const result: RemoteWidgetPart = { hash, offset, total: whole.length, data: whole.subarray(offset, offset + MAX_WIDGET_CHUNK).toString("base64") };
    return { ok: true, result };
  }

  async refresh(caller: WidgetCaller, botId: string, id: string | undefined): Promise<CallResult> {
    if (this.busy.has(caller.deviceId)) return fail("busy", "A refresh is already under way.");
    this.busy.add(caller.deviceId);
    try {
      return await this.run(caller, botId, id);
    } finally {
      this.busy.delete(caller.deviceId);
    }
  }

  private async run(caller: WidgetCaller, botId: string, id: string | undefined): Promise<CallResult> {
    const offline = () => fail("unavailable", "The Botling server is not connected; nothing was sent.");
    if (this.daemon.state() !== "live") return offline();
    const pins = await this.pins(caller, botId);
    if (!Array.isArray(pins)) return pins;
    const now = this.now();
    for (const [key, at] of this.ran) if (now - at >= REFRESH_EVERY_MS) this.ran.delete(key);
    // Only what the page draws: a pin past the list or without its component is never run from a device.
    const drawn = pins.slice(0, MAX_WIDGETS).filter((pin) => pin.command && this.daemon.component(pin.name) !== null);
    let wanted: Pin[];
    if (id === undefined) wanted = drawn.filter((pin) => pin.shown && !this.ran.has(`${botId}/${pin.id}`));
    else {
      const pin = drawn.find((one) => one.id === id);
      if (!pin) return fail("not_found", "That widget cannot be refreshed.");
      if (this.ran.has(`${botId}/${pin.id}`)) return fail("too_soon", "It was refreshed a moment ago.");
      wanted = [pin];
    }
    const answer = (state: RemoteWidgetRefresh["state"], ids: string[] = []): CallResult => ({ ok: true, result: { state, ids } satisfies RemoteWidgetRefresh });
    if (!wanted.length) return answer("nothing");
    // One waiting to be allowed runs nothing, so it does not take its 30 s (allow.ts runs it once allowed).
    const keys = wanted.filter((pin) => pin.state !== "approve").map((pin) => `${botId}/${pin.id}`);
    for (const key of keys) this.ran.set(key, now);
    const ids = wanted.map((pin) => pin.id);
    const outcome = await this.daemon.pinAction(botId, id === undefined ? { type: "pinShown", ids } : { type: "pinCommand", id, force: true },
      { lifeMs: REFRESH_LIFE_MS, allowed: () => caller.allowed(botId) });
    // Nothing ran: it may be asked again at once. One that may have run keeps its 30 s.
    if (!outcome.ok && outcome.code !== "unconfirmed") for (const key of keys) this.ran.delete(key);
    if (!caller.allowed(botId)) return fail("revoked", "This device is no longer paired with this host.");
    if (!outcome.ok) {
      if (outcome.code === "unconfirmed") return answer("unconfirmed", ids);
      if (outcome.code === "refused") return answer("not_run", ids);
      return outcome.code === "revoked" ? fail("revoked", "This device is no longer paired with this host.") : offline();
    }
    const result = record(outcome.result);
    if (id === undefined) return result && isNumber(result.ran) && result.ran > 0 ? answer("started", ids) : answer("nothing");
    // Its request names the command: dropped here.
    if (result?.needsApproval) return answer("needs_approval", ids);
    return result?.accepted === true ? answer("started", ids) : answer("not_run", ids);
  }

  /** The bot's pins, for a device that sees it, checked again after the reads. */
  private async pins(caller: WidgetCaller, botId: string): Promise<Pin[] | CallResult> {
    if (!(await caller.sees(botId))) return fail("not_found", "No such bot on this host.");
    const chat = await this.daemon.chat(botId, caller.now);
    if (!caller.allowed(botId)) return fail("revoked", "This device is no longer paired with this host.");
    return readPins(chat.board);
  }

  private gzipped(hash: string, content: string): Buffer {
    const kept = this.zipped.get(hash) ?? gzipSync(content);
    this.zipped.delete(hash);
    this.zipped.set(hash, kept);
    while (this.zipped.size > KEPT) this.zipped.delete(this.zipped.keys().next().value!);
    return kept;
  }
}
