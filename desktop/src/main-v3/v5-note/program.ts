import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ASSET_TYPES } from "../../core/note-assets";
import { cellRuns, classifyLines, parseBranches } from "../../core/note-cells";
import { noteCards } from "../../core/note-format";
import {
  BotParams, NoteAssetParams, NoteCardsParams, NoteLocalizeParams, NoteModeParams, NoteOutlineParams,
  NoteParseParams, NoteRefsParams, NoteRunParams, NoteWriteParams, PluginOnly, SendParams,
} from "../../core/plugins/request-params";
import type { PilotInput, PilotResult } from "../../contract/pilot";
import { programMethod, type ProgramContext, type ProgramMethod } from "../v5-adapter/plugin-programs";
import { NOTE_ASK_MAX, NOTE_ASK_PREFIX, NOTE_ASSET_NAME, NOTE_FRAME_BYTES, NOTE_PLUGIN, type NoteRequest } from "../../contract/pilot-note";

interface NoteProgramHost {
  exists(bot: string): boolean;
  bots(): unknown;
  post(input: PilotInput): Promise<PilotResult>;
  sendEngine(bot: string): Partial<Pick<Extract<PilotInput, { type: "send" }>, "engine" | "model" | "effort">>;
  note(input: NoteRequest): Promise<PilotResult>;
  asset(bot: string, name: string, type: string, live: () => boolean): Promise<string | null>;
}

// Board can provide the component inventory, card states and approved command runner here.
// The fallback keeps the source in the Note and lets the existing frame show its static fallback.
export interface NoteCardsBridge {
  components(bot: string, current: () => boolean): unknown;
  cards(bot: string, text: string, current: () => boolean): unknown;
  run(bot: string, key: string, text: string, force: boolean, current: () => boolean): unknown;
}
const staticCards: NoteCardsBridge = {
  components: () => ({ components: [] }),
  cards: (_bot, text) => noteCards(text ?? "").cards.map(({ key, name, command, data }) => ({
    key, name, command, data, exists: true, every: null, status: command || !data ? "unavailable" : "static",
    error: null, ranAt: null, images: {},
  })),
  run: () => { throw new Error("Note card commands are unavailable."); },
};

const parsedRef = z.strictObject({ ref: z.string().max(4096) });
const refs = z.array(z.string().max(4096)).max(500);
const sent = z.object({ id: z.int().positive() });

export function noteProgramMethods(host: NoteProgramHost, cards: NoteCardsBridge = staticCards): [string, ProgramMethod][] {
  function authorize(context: ProgramContext, bot?: string) {
    if (context.plugin !== NOTE_PLUGIN || !context.current() || (bot !== undefined && !host.exists(bot))) {
      throw new Error("The Note program is not authorized for this request.");
    }
  }

  function method<T extends z.ZodType>(schema: T, run: (data: z.infer<T>, context: ProgramContext) => unknown) {
    return programMethod(schema, (data, context) => {
      authorize(context, (data as { bot?: string }).bot);
      return run(data, context);
    }, "files");
  }

  async function call(name: string, { bot, plugin: _plugin, ...input }: { bot: string; plugin: string }, ctx: ProgramContext) {
    authorize(ctx, bot);
    if (Buffer.byteLength(JSON.stringify({ method: name, input })) > NOTE_FRAME_BYTES - 4096) {
      throw new Error("The Note request is too large.");
    }
    const response = await host.note({ id: bot, method: name, input });
    authorize(ctx, bot);
    if (!response.ok) throw new Error(`Note ${name} failed (Core v5: ${response.status}).`);
    if (Buffer.byteLength(JSON.stringify(response.value ?? null)) > NOTE_FRAME_BYTES - 4096) {
      throw new Error("The Note response is too large.");
    }
    return response.value;
  }

  function url(bot: string, ref: string, ctx: ProgramContext) {
    const name = ref.replace(/^(?:\.\/)?note-assets\//, "");
    const ext = name.split(".").at(-1)?.toLowerCase();
    if (name === ref || !NOTE_ASSET_NAME.test(name) || !ext || !Object.hasOwn(ASSET_TYPES, ext)) return null;
    return host.asset(bot, name, ASSET_TYPES[ext]!, () => ctx.current() && host.exists(bot));
  }

  async function cardText(data: { bot: string; plugin: string; text?: string }, ctx: ProgramContext): Promise<string> {
    if (data.text !== undefined) return data.text;
    const loaded = await call("read", { bot: data.bot, plugin: data.plugin }, ctx);
    return z.object({ text: z.string() }).parse(loaded).text;
  }

  return [
    ["notes.read", method(BotParams, (data, ctx) => call("read", data, ctx))],
    ["notes.write", method(NoteWriteParams, (data, ctx) => call("write", data, ctx))],
    ["notes.outline", method(NoteOutlineParams, (data, ctx) => call("outline", data, ctx))],
    ["notes.mode", method(NoteModeParams, (data, ctx) => call("mode", data, ctx))],
    ["notes.localizeImages", method(NoteLocalizeParams, (data, ctx) => call("localizeImages", data, ctx))],
    ["notes.importAsset", method(NoteAssetParams, async (data, ctx) => {
      if (!("data" in data)) throw new Error("Note asset bytes are required.");
      const { ref } = parsedRef.parse(await call("importAsset", data, ctx));
      authorize(ctx, data.bot);
      return { ref, url: await url(data.bot, ref, ctx) };
    })],
    ["notes.assetUrls", method(NoteRefsParams, async (data, ctx) => {
      const available = new Set(refs.parse(await call("assetUrls", data, ctx)));
      const entries: [string, string | null][] = [];
      for (const ref of new Set(data.refs)) {
        authorize(ctx, data.bot);
        entries.push([ref, available.has(ref) ? await url(data.bot, ref, ctx) : null]);
      }
      return Object.fromEntries(entries);
    })],
    ["notes.parse", method(NoteParseParams, ({ text }) => {
      const lines = text.split("\n");
      const info = classifyLines(lines);
      const meta = parseBranches(lines, info);
      return {
        cards: noteCards(text).cards,
        cells: cellRuns(lines, info, meta).runs,
        branches: meta.forks.map((fork) => {
          const parent = fork.parentPath.at(-1);
          return {
            key: fork.key, name: fork.name, start: fork.start, endLine: fork.endLine, depth: fork.depth,
            parent: parent ? { fork: parent.fork.key, route: parent.route.name } : null,
            routes: fork.routes.map(({ name, marker, start, end, implicit }) => ({ name, marker, start, end, implicit })),
          };
        }),
      };
    })],
    ["notes.components", method(BotParams, ({ bot }, ctx) => cards.components(bot, ctx.current))],
    ["notes.cards", method(NoteCardsParams, async (data, ctx) => cards.cards(data.bot, await cardText(data, ctx), ctx.current))],
    ["notes.runCard", method(NoteRunParams, async (data, ctx) => cards.run(data.bot, data.key, await cardText(data, ctx), data.force === true, ctx.current))],
    ["bots.list", method(PluginOnly, host.bots)],
    ["bots.send", method(SendParams, async ({ bot, text, as }, ctx) => {
      if (as !== "plugin" || !NOTE_ASK_PREFIX.test(text)) {
        throw new Error("Only Note margin questions can be sent by this program.");
      }
      if (text.length > NOTE_ASK_MAX) throw new Error(`A Note margin question can contain at most ${NOTE_ASK_MAX} characters.`);
      authorize(ctx, bot);
      const result = await host.post({ type: "send", id: bot, requestId: randomUUID(), text, ...host.sendEngine(bot) });
      if (!result.ok) throw new Error("The Note question could not be sent.");
      const stored = sent.safeParse(result.value);
      return stored.success ? { messageId: String(stored.data.id) } : {};
    })],
  ];
}
