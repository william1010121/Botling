// Remote v1 (docs/remote-v1.md "Allowing a component's command from the phone"): a paired device allows the command a
// pinned component or a component card waits for, as the computer's "Allow and run" sheet does.
//
// A device names a bot and a pin id, or a bot, a line and a card's place. It reads what the sheet would show (component,
// folder, command, Detail command) with a hash of it, and answers with that hash. It never sends a command. The answer is
// read again from botlingd: anything that differs refuses it. What is approved goes through the computer's own commands
// (`component.approve`; for a pin `plugins.approvalAsk` / `plugins.approve`, then the pin's ↻), so the record is the
// computer's approved-commands.json, written by the app. One answer at a time; nothing is kept for later.
import { createHash } from "node:crypto";
import { APPROVAL_MAX_CHARS, cut } from "./approval";
import type { ChatCards } from "./chat-cards";
import type { AllowCommand, CallResult, DaemonPort } from "./gateway";
import { fail } from "./lines";
import { MAX_WIDGETS, type RemoteAllow, type RemoteAllowRun, type RemoteAllowTarget } from "./wire";
import { BOARD_PLUGIN, clean, field, readPins, record, REFRESH_LIFE_MS, type WidgetCaller } from "./widgets";

/** Done answers remembered by key. */
const KEPT_KEYS = 200;
const NAME_CHARS = 80;
/** Only what the computer draws is allowed from here. */
const COMPUTER_ONLY = new Set(["choices", "網頁預覽卡片", "inline-chart", "inline-report-block"]);

export type AllowArgs = RemoteAllowTarget & { hash: string; key: string };
type AllowDaemon = Pick<DaemonPort, "state" | "chat" | "component" | "ownCommand" | "pinAction">;
type Failed = Extract<CallResult, { ok: false }>;
interface Waiting { view: RemoteAllow; approve: AllowCommand }

const refuse = (code: Parameters<typeof fail>[0], message: string) => fail(code, message) as Failed;
const allowedAlready = () => refuse("already_answered", "Its command is allowed already.");
const gone = () => refuse("not_found", "That component is not there any more.");

export class Allow {
  private tail: Promise<unknown> = Promise.resolve();
  /** What a key already came to (`<device>:<key>`), so a call sent again does nothing again. */
  private readonly done = new Map<string, { args: string; result: RemoteAllowRun }>();

  constructor(private readonly daemon: AllowDaemon, private readonly cards: ChatCards) {}

  async read(caller: WidgetCaller, target: RemoteAllowTarget): Promise<CallResult> {
    const found = await this.find(caller, target);
    return "ok" in found ? found : { ok: true, result: found.view };
  }

  run(caller: WidgetCaller, args: AllowArgs): Promise<CallResult> {
    const run = this.tail.then(() => this.answer(caller, args));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async answer(caller: WidgetCaller, args: AllowArgs): Promise<CallResult> {
    const { hash, key: given, ...target } = args;
    const key = `${caller.deviceId}:${given}`;
    const print = JSON.stringify([target, hash]);
    const before = this.done.get(key);
    if (before) return before.args === print ? { ok: true, result: before.result } : fail("bad_request", "That key was used for something else.");
    const found = await this.find(caller, target as RemoteAllowTarget);
    if ("ok" in found) return found;
    if (found.view.hash !== hash) return fail("changed", "What it would run changed; nothing was allowed.");
    const limits = { lifeMs: REFRESH_LIFE_MS, allowed: () => caller.allowed(args.botId) };
    const outcome = await this.daemon.ownCommand(found.approve, limits);
    if (!outcome.ok && outcome.code === "revoked") return fail("revoked", "This device is no longer paired with this host.");
    if (!outcome.ok && outcome.code === "unavailable") return fail("unavailable", "The Botling server is not connected; nothing was sent.");
    if (!caller.allowed(args.botId)) return fail("revoked", "This device is no longer paired with this host.");
    // What the computer has now says whether it was done.
    const after = await this.find(caller, target as RemoteAllowTarget);
    let state: RemoteAllowRun["state"];
    if ("ok" in after && after.error.code === "already_answered") state = "allowed";
    else if ("ok" in after && after.error.code === "revoked") return after;
    else state = !outcome.ok && outcome.code === "unconfirmed" ? "unconfirmed" : "not_done";
    if (state !== "allowed") return { ok: true, result: { state } satisfies RemoteAllowRun };
    // A pin's card is run by its ↻ (the sheet's Allow only allows it); a chat card ran with `component.approve`.
    if ("pin" in args) await this.daemon.pinAction(args.botId, { type: "pinCommand", id: args.pin, force: true }, limits);
    const result: RemoteAllowRun = { state };
    this.done.set(key, { args: print, result });
    while (this.done.size > KEPT_KEYS) this.done.delete(this.done.keys().next().value!);
    return { ok: true, result };
  }

  /** What waits now, read from botlingd now, for a device that sees the bot. */
  private async find(caller: WidgetCaller, target: RemoteAllowTarget): Promise<Waiting | Failed> {
    if (this.daemon.state() !== "live") return refuse("unavailable", "The Botling server is not connected; nothing was sent.");
    const found = "pin" in target ? await this.pin(caller, target) : await this.card(caller, target);
    if ("ok" in found) return found;
    const { name, folder, command, detail, approve } = found;
    // Allowed is only what can be read whole.
    if ([command, folder, detail ?? ""].some(cut) || command.length + folder.length + (detail?.length ?? 0) > APPROVAL_MAX_CHARS) {
      return refuse("too_large", "Its command cannot be shown whole here; allow it on the computer.");
    }
    const hash = createHash("sha256").update(JSON.stringify([target.botId, "pin" in target ? target.pin : [target.messageId, target.card], name, folder, command, detail])).digest("base64url");
    return { view: { name: clean(name, NAME_CHARS), folder, command, detail, hash }, approve };
  }

  private async pin(caller: WidgetCaller, target: Extract<RemoteAllowTarget, { pin: string }>) {
    const { botId, pin: id } = target;
    if (!(await caller.sees(botId))) return refuse("not_found", "No such bot on this host.");
    const chat = await this.daemon.chat(botId, true);
    if (!caller.allowed(botId)) return refuse("revoked", "This device is no longer paired with this host.");
    const pin = readPins(chat.board).slice(0, MAX_WIDGETS).find((one) => one.id === id);
    const raw = pin ? (field(record(chat.board)!, "pins") as unknown[]).map(record).find((one) => one && field(one, "id") === id) : undefined;
    const display = raw ? record(field(raw, "display")) : null;
    const command = display ? field(display, "command") : undefined;
    const folder = display ? field(display, "folder") : undefined;
    if (!pin || typeof command !== "string" || !command || typeof folder !== "string" || !folder || this.daemon.component(pin.name) === null) return gone();
    // What the computer's sheet would ask about this pin now.
    const asked = await this.daemon.ownCommand({ type: "plugins.approvalAsk", name: BOARD_PLUGIN, botId, command, folder, component: pin.name, card: `pin/${id}`, from: "chat" },
      { lifeMs: REFRESH_LIFE_MS, allowed: () => caller.allowed(botId) });
    if (!caller.allowed(botId)) return refuse("revoked", "This device is no longer paired with this host.");
    if (!asked.ok) return asked.code === "refused" ? refuse("changed", "What it would run changed; nothing was allowed.") : refuse("unavailable", "The Botling server did not answer.");
    const answer = record(asked.result);
    if (!answer || field(answer, "needsApproval") === null) return allowedAlready();
    const sheet = record(field(answer, "needsApproval"));
    const detail = sheet ? field(sheet, "detail") : undefined;
    if (!sheet || field(sheet, "command") !== command || typeof field(sheet, "folder") !== "string" || (detail !== null && typeof detail !== "string")) return refuse("changed", "What it would run changed; nothing was allowed.");
    const shownFolder = field(sheet, "folder") as string;
    const approve: AllowCommand = { type: "plugins.approve", name: BOARD_PLUGIN, botId, command, folder: shownFolder, component: pin.name, detail };
    return { name: pin.name, folder: shownFolder, command, detail, approve };
  }

  private async card(caller: WidgetCaller, target: Extract<RemoteAllowTarget, { card: number }>) {
    const found = await this.cards.find(caller, target);
    if ("ok" in found) return found;
    const { display, message } = found;
    const { command, folder, detail } = display;
    if (!command || !folder || COMPUTER_ONLY.has(display.name) || this.daemon.component(display.name) === null) return gone();
    if (display.status !== "approve") return allowedAlready();
    const approve: AllowCommand = { type: "component.approve", botId: target.botId, messageId: message.id, index: target.card, command, folder, ...(detail ? { detail } : {}) };
    return { name: display.name, folder, command, detail: detail ?? null, approve };
  }
}
