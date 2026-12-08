import { z } from "zod";
import type { ApprovalAskView, Command, Event, MessageView } from "../../contract";
import { NOTE_PLUGIN } from "../../contract/pilot-note";
import { pilotProjectCwd } from "../../contract/pilot";
import { CARDS_ACCESS } from "../../contract/plugin-api-table";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "./html-renders";
import { detailValues } from "../../core/components/commands";
import { displayCommand } from "../../core/components/service";
import { cardsHandlers } from "../../core/plugins/handlers/cards";
import { BOARD_PLUGIN } from "../../core/plugins/app-features";
import { cardData, PAGE_COMPONENT } from "../../core/page-preview";
import { noteCards, type NoteCard } from "../../core/note-format";
import type { NoteCardsBridge } from "../v5-note/program";
import { projectShows } from "../../core/reply";
import { fail, ok } from "./answer";
import { cardFolder, componentInfos, componentLine, type BoardComponents } from "./board-components";
import type { ProgramDataHost } from "./plugin-data";
import { programMethod, type ProgramContext, type ProgramGrant, type ProgramMethod } from "./plugin-programs";
import type { BotTrack } from "./sync";

export const BOARD = BOARD_PLUGIN;
export const BOARD_GRANT: ProgramGrant = { name: BOARD, caller: "chat", permissions: ["messages", CARDS_ACCESS.permission] };

type BoardHost = Pick<ProgramDataHost, "track" | "post" | "emit"> & {
  active(): boolean;
  servesBoard(): boolean;
  servesNote(): boolean;
  generation(): number;
  published(bot: string): unknown;
  message(bot: string, id: string): MessageView | undefined;
  cardChanged(card: string): void;
  componentsChanged(): void;
};

const Folder = z.strictObject({ folder: pilotProjectCwd });
const PIN_KEY = /^pin\/[A-Za-z0-9-]{1,100}$/;
const PublishedPins = z.object({
  pins: z.array(z.object({ id: z.string(), name: z.string(), display: z.object({ command: z.string().nullable() }) })),
});
const APPROVAL_TTL_MS = 5 * 60_000;
const keyOf = (bot: string, card: string) => `${bot}\0${card}`;
const askKey = (bot: string, ask: Pick<ApprovalAskView, "command" | "folder" | "detail" | "card">) =>
  JSON.stringify([bot, ask.card, ask.folder, ask.command, ask.detail]);

export class BoardCards {
  private readonly folders = new WeakMap<BotTrack, string>();
  private readonly lines = new WeakMap<BotTrack, Map<string, MessageView>>();
  private readonly pending = new Map<string, { pin: string; track: BotTrack; generation: number; expires: number }>();

  private readonly notePending = new Map<string, {
    ask: ApprovalAskView; track: BotTrack; generation: number; expires: number; current(): boolean;
  }>();

  constructor(private readonly components: BoardComponents, private readonly host: BoardHost) {
    components.commands.onChange = (key) => {
      if (!host.active()) return;
      const [bot, card] = key.split("\0") as [string, string];
      if (PIN_KEY.test(card) && host.track(bot)) {
        host.cardChanged(card);
        return;
      }
      const track = host.track(bot);
      const source = track && this.lines.get(track)?.get(card.slice(0, card.lastIndexOf("/")));
      if (!track || !source) return;
      const view = this.project(track, source);
      const current = host.message(bot, source.id) ?? source;
      if (view.displays) host.emit({ type: "message.updated", botId: bot, message: { ...current, displays: view.displays } });
    };
  }

  private async withFolder<T>(bot: string, current: () => boolean, effect: (track: BotTrack, folder: string) => T): Promise<T | null> {
    if (!this.host.active() || !current()) return null;
    const track = this.host.track(bot);
    if (!track) return null;
    const generation = this.host.generation();
    const cwd = track.project.cwd ?? null;
    const result = await this.host.post({ type: "executionFolder", id: track.botId });
    if (!result.ok || !this.host.active() || !current() || this.host.track(bot) !== track ||
      this.host.generation() !== generation || (track.project.cwd ?? null) !== cwd) return null;
    const parsed = Folder.safeParse(result.value);
    const folder = parsed.success ? cardFolder(parsed.data.folder) : null;
    if (!folder || folder !== (parsed.success && parsed.data.folder)) { this.folders.delete(track); return null; }
    this.folders.set(track, folder);
    return effect(track, folder);
  }

  async prepare(track: BotTrack): Promise<void> {
    if (!this.host.active()) return;
    const library = this.components.library;
    const stamp = library.stamp;
    library.rescan();
    if (library.stamp !== stamp) {
      this.host.emit({ type: "components.updated", components: this.infos() });
      this.host.componentsChanged();
    }
    await this.withFolder(track.botId, () => this.host.track(track.botId) === track, () => null);
  }

  infos() {
    return { ...componentInfos(this.components.library), [HTML_RENDER_COMPONENT]: HTML_RENDER_INFO };
  }

  project(track: BotTrack, line: MessageView): MessageView {
    if (!this.host.active() || line.role !== "bot") return line;
    const view = componentLine(this.components, line, this.folders.get(track) ?? null, (index) => keyOf(track.botId, `${line.id}/${index}`));
    if (view === line) this.lines.get(track)?.delete(line.id);
    else {
      const lines = this.lines.get(track) ?? new Map();
      lines.delete(line.id);
      lines.set(line.id, line);
      if (lines.size > 512) lines.delete(lines.keys().next().value!);
      this.lines.set(track, lines);
    }
    return view;
  }

  private shown(line: MessageView) {
    return projectShows(line.text).displays;
  }

  private pin(bot: string, key: string, command: string) {
    const parsed = PublishedPins.safeParse(this.host.published(bot));
    return parsed.success ? parsed.data.pins.find((pin) => `pin/${pin.id}` === key && pin.display.command === command
      && this.components.library.template(pin.name) !== null) : undefined;
  }

  private ask(command: string, folder: string, name: string, detail: string | null): ApprovalAskView | null {
    const { commands } = this.components;
    return commands.isApproved(command, folder) && commands.isDetailApproved(detail, folder) ? null : { command, folder, detail, card: name };
  }

  methods(): ReadonlyArray<readonly [string, ProgramMethod]> {
    const { library, commands, images } = this.components;
    const method = <T extends z.ZodType<{ bot: string }>>(schema: T, effect: (data: z.infer<T>, track: BotTrack, folder: string) => unknown) =>
      programMethod(schema, (data, context: ProgramContext) => {
        if (context.plugin !== BOARD || !this.host.servesBoard()) throw new Error("Cards are available to the shipped Board only.");
        return this.withFolder(data.bot, () => context.current() && this.host.servesBoard(), (track, folder) => ({ value: effect(data, track, folder) }))
          .then((result) => {
            if (!result) throw new Error("This bot's cards are temporarily unavailable.");
            return result.value;
          });
      }, CARDS_ACCESS.permission);
    return [
      ["cards.library", method(cardsHandlers["cards.library"].params, (_data, track, folder) => {
        const names = library.names.filter((name) => library.template(name) !== null);
        const pinOnly = names.filter((name) => library.pinOnly(name));
        return { botId: track.botId, folder, readOnly: false, names, pinOnly, offered: names.filter((name) => !pinOnly.includes(name)),
          entries: Object.fromEntries(names.map((name) => [name, {
            command: library.command(name), detail: library.detailCommand(name), every: library.refreshInterval(name), sizes: library.sizes(name),
          }])) };
      })],
      ["cards.shown", method(cardsHandlers["cards.shown"].params, (_data, track) =>
        [...(this.lines.get(track)?.values() ?? [])].reverse().flatMap((line) => this.shown(line).map((display, index) => ({
          messageId: line.id, index, name: display.name, command: display.command ?? null, data: display.data,
          shownCommand: displayCommand(display, line.role, library), author: track.botId,
        })).reverse()))],
      ["cards.states", method(cardsHandlers["cards.states"].params, ({ cards }, track, folder) => cards.map(({ card, command, name, data }) => {
        const key = keyOf(track.botId, card);
        const detail = library.detailCommand(name);
        const state = command ? commands.state(key, command, detail, folder) : { status: "idle", data: null, error: null, ranAt: null };
        return { folder, detail, every: library.refreshInterval(name), ...state,
          images: state.data !== null ? images.urls(state.data) : {}, dataImages: data !== undefined ? images.urls(data) : {},
          lastRan: command ? commands.runOf(key, command, folder)?.ranAt ?? null : null, run: command ? commands.runOf(key, command, folder) : null };
      }))],
      ["cards.run", method(cardsHandlers["cards.run"].params, ({ card, command, force }, track, folder) => {
        const pin = this.pin(track.botId, card, command);
        if (!pin || this.ask(command, folder, pin.name, library.detailCommand(pin.name))) return false;
        void commands.run(keyOf(track.botId, card), command, folder, force);
        return true;
      })],
      ["cards.ask", method(cardsHandlers["cards.ask"].params, ({ card, command, name }, track, folder) => {
        if (this.pin(track.botId, card, command)?.name !== name) throw new Error("This pin has changed.");
        return this.ask(command, folder, name, library.detailCommand(name));
      })],
      // Core v5 stores no invisible per-send card notes. PinBook still owns the saved data.
      ["cards.setNotes", method(cardsHandlers["cards.setNotes"].params, () => null)],
      ["cards.legacyPins", method(cardsHandlers["cards.legacyPins"].params, () => null)],
    ];
  }

  noteCards(): NoteCardsBridge {
    const { library, commands, images } = this.components;
    const inNote = async <T>(bot: string, current: () => boolean, effect: (track: BotTrack, folder: string) => T): Promise<T> => {
      const result = await this.withFolder(bot, () => current() && this.host.servesNote(), effect);
      if (result === null) throw new Error("This bot's Note cards are unavailable.");
      return result;
    };
    const commandOf = (card: NoteCard) => library.template(card.name) === null ? null
      : displayCommand({ name: card.name, data: card.data, ...(card.command ? { command: card.command } : {}) }, "bot", library);
    return {
      components: (bot, current) => inNote(bot, current, (_track, folder) => ({
        folder, readOnly: false, components: library.names.filter((name) => library.template(name) !== null).map((name) => ({
          name, title: library.shortTitle(name), summary: (library.about(name).trim().split("\n")[0] ?? "").slice(0, 300),
          offered: !library.pinOnly(name), command: library.command(name), every: library.refreshInterval(name),
          sizes: library.sizes(name), icon: library.icon(name), chatData: null,
        })),
      })),
      cards: (bot, text, current) => inNote(bot, current, (_track, folder) => noteCards(text).cards.map((card) => {
        const command = commandOf(card);
        const state = command ? commands.state(keyOf(bot, card.key), command, null, folder) : null;
        const shown = state?.data ?? card.data;
        const data = card.name === PAGE_COMPONENT ? cardData(shown) : shown;
        return {
          key: card.key, name: card.name, exists: library.template(card.name) !== null, command, folder,
          every: command ? card.refresh ?? library.refreshInterval(card.name) : null,
          status: state?.status ?? "static", data, error: state?.error ?? null, ranAt: state?.ranAt ?? null,
          images: images.urls(data), chatData: null,
        };
      })),
      run: (bot, key, text, force, current) => inNote(bot, current, (track, folder) => {
        const card = noteCards(text).cards.find((entry) => entry.key === key);
        if (!card) throw new Error("No such card in the Note.");
        const command = commandOf(card);
        if (!command) return { started: false, needsApproval: null };
        if (!commands.isApproved(command, folder)) {
          const ask = { command, folder, detail: null, card: card.name };
          const generation = this.host.generation();
          const now = Date.now();
          for (const [id, pending] of this.notePending) {
            if (pending.expires <= now || pending.generation !== generation || !pending.current()) this.notePending.delete(id);
          }
          this.notePending.set(keyOf(bot, command), { ask, track, generation, expires: now + APPROVAL_TTL_MS, current });
          if (this.notePending.size > 256) this.notePending.delete(this.notePending.keys().next().value!);
          return { started: false, needsApproval: ask };
        }
        const runKey = keyOf(bot, key);
        const previous = commands.runOf(runKey, command, folder);
        const started = !previous || (previous.status !== "running" && force && previous.ranAt !== null && Date.now() - previous.ranAt >= 2_000);
        if (started) void commands.run(runKey, command, folder, true);
        return { started, needsApproval: null };
      }),
    };
  }

  private noteApproval(cmd: Extract<Command, { type: "plugins.approvalAsk" | "plugins.approve" }>) {
    const stale = () => fail("forbidden", "This Note card, its command or its folder has changed.");
    return this.withFolder(cmd.botId, this.host.servesNote, (track, folder) => {
      const key = keyOf(cmd.botId, cmd.command);
      const pending = this.notePending.get(key);
      if (!pending || !pending.current() || pending.track !== track || pending.generation !== this.host.generation() ||
        pending.expires <= Date.now() || cmd.folder !== folder || pending.ask.folder !== folder || cmd.detail != null) return stale();
      if (cmd.type === "plugins.approvalAsk") {
        if (cmd.card !== pending.ask.card) return stale();
        return ok({ needsApproval: this.components.commands.isApproved(cmd.command, folder) ? null : pending.ask });
      }
      this.notePending.delete(key);
      this.components.commands.allow(cmd.command, null, folder);
      return ok({ accepted: true });
    }).then((answer) => answer ?? stale());
  }

  request(cmd: Command) {
    const { library, commands, images } = this.components;
    switch (cmd.type) {
      case "plugins.approvalAsk": case "plugins.approve": {
        if (cmd.name === NOTE_PLUGIN) return this.noteApproval(cmd);
        if (cmd.name !== BOARD) return null;
        const { botId, command, component } = cmd;
        return this.withFolder(botId, this.host.servesBoard, (track, folder) => {
          if (!component || cmd.folder !== folder) return fail("forbidden", "The pin or its folder has changed.");
          const detail = library.detailCommand(component);
          const key = askKey(botId, { command, folder, detail, card: component });
          if (cmd.type === "plugins.approvalAsk") {
            if (!cmd.card || !PIN_KEY.test(cmd.card) || this.pin(botId, cmd.card, command)?.name !== component) {
              return fail("forbidden", "This pin has changed.");
            }
            const needsApproval = this.ask(command, folder, component, detail);
            if (needsApproval) {
              for (const [id, ask] of this.pending) if (ask.expires <= Date.now() || ask.generation !== this.host.generation()) this.pending.delete(id);
              this.pending.set(key, { pin: cmd.card, track, generation: this.host.generation(), expires: Date.now() + APPROVAL_TTL_MS });
            }
            return ok({ needsApproval });
          }
          const pending = this.pending.get(key);
          if (!pending || pending.track !== track || pending.generation !== this.host.generation() ||
            pending.expires <= Date.now() || (cmd.detail ?? null) !== detail || this.pin(botId, pending.pin, command)?.name !== component) {
            return ok({ accepted: false });
          }
          this.pending.delete(key);
          commands.allow(command, detail, folder);
          return ok({ accepted: true });
        }).then((answer) => answer ?? fail("forbidden", "The Board is unavailable on this machine."));
      }
      case "component.command": case "component.approve":
        return this.withFolder(cmd.botId, () => true, (track, folder) => {
          const line = this.lines.get(track)?.get(cmd.messageId);
          const display = line && this.shown(line)[cmd.index];
          const command = display && displayCommand(display, "bot", library);
          if (!display || !command || cmd.command !== command || cmd.folder !== folder) return ok({ accepted: false });
          const detail = library.detailCommand(display.name);
          const key = keyOf(cmd.botId, `${cmd.messageId}/${cmd.index}`);
          if (cmd.type === "component.approve") {
            if (detail !== (cmd.detail ?? null)) return ok({ accepted: false });
            commands.allow(command, detail, folder);
          } else {
            const needsApproval = this.ask(command, folder, display.name, detail);
            if (needsApproval) return ok({ accepted: false, needsApproval });
            if (cmd.live) {
              const every = display.refresh ?? library.refreshInterval(display.name);
              const last = commands.runOf(key, command, folder)?.ranAt ?? null;
              if (every === null || (last !== null && Date.now() - last < every * 1_000 - 250)) return ok({ accepted: false });
            }
          }
          void commands.run(key, command, folder, cmd.type === "component.command" && cmd.force === true);
          return ok({ accepted: true });
        }).then((answer) => answer ?? ok({ accepted: false }));
      case "component.detail":
        return this.withFolder(cmd.botId, () => true, (track, folder) => {
          const template = library.detailCommand(cmd.name);
          const values = detailValues(cmd.values);
          if (!template || !values || folder !== cmd.folder) return ok({ ok: false, value: "This Detail command is unavailable." });
          let saving: { card: string; command: string } | undefined;
          if (cmd.card && cmd.command) {
            const [lineId, index] = cmd.card.split("/");
            const source = lineId && this.lines.get(track)?.get(lineId);
            const shown = source && index !== undefined && /^\d{1,2}$/.test(index) ? this.shown(source)[Number(index)] : undefined;
            const matching = PIN_KEY.test(cmd.card)
              ? this.host.servesBoard() && this.pin(cmd.botId, cmd.card, cmd.command)?.name === cmd.name
              : shown?.name === cmd.name && displayCommand(shown, "bot", library) === cmd.command;
            if (!matching) return ok({ ok: false, value: "The Detail card has changed." });
            saving = { card: keyOf(cmd.botId, cmd.card), command: cmd.command };
          }
          return commands.runDetail(template, values, folder, saving).then((result) =>
            ok(result.data !== undefined ? { ok: true, value: result.data } : { ok: false, value: result.error ?? "The Detail command failed." }));
        }).then((answer) => answer ?? ok({ ok: false, value: "This Detail command is unavailable." }));
      case "card.image": {
        const file = this.host.active() && images.file(cmd.token);
        return file ? ok(file) : fail("not_found", "No such card image.");
      }
      default: return null;
    }
  }
}
