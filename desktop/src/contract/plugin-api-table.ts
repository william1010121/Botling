// The plugin host API's method table (arch-review card P2, part 1): each method a plugin may ask of the core is declared ONCE
// here, with its params, its result and the access it needs. The core (`core/plugins/requests.ts`) checks and routes a request
// from this row, and the plugin host's client (`Web/host/src/api.ts`) takes its method names, argument types and result types
// from it (as types only: the host bundle does not carry zod). The core may not import `Web/`, so the table lives on its side;
// `Web/host/src/api-table.ts` re-exports the types. Part 1 holds ONE area, `cards.*`; the other areas are still the `case`s of
// `requested` and move here one area at a time.
import { z } from "zod";

const str = (max: number) => z.string().max(max);

/** What a method needs before the core touches the world: a permission in the plugin's package.json, and optionally a plugin shipped with Botling. */
export interface ApiAccess {
  /** The `ccb.permissions` entry the plugin must list (a plugin without it is refused). */
  readonly permission: string;
  /** Said first in the refusal: "<what> needs the "<permission>" permission in package.json." */
  readonly what: string;
  /** Present: only a plugin shipped with Botling may ask, and this is the refusal's words. */
  readonly shipped?: string;
}

export interface ApiMethod<P extends z.ZodType = z.ZodType, R extends z.ZodType = z.ZodType> {
  readonly params: P;
  readonly result: R;
  readonly access: ApiAccess;
}

/** Keeps each row's own schema types (a plain annotation would widen them). */
function method<P extends z.ZodType, R extends z.ZodType>(row: ApiMethod<P, R>): ApiMethod<P, R> {
  return row;
}

// ── cards.*: what a chat's cards and their commands show, for the plugins that ship with Botling and say so ──
/** The gate of the chat's cards: the `cards.*` rows and `chat.setData` (host-events.ts `cardsAllowed`) check by it, so its words exist once. */
export const CARDS_ACCESS: ApiAccess = {
  permission: "cards",
  what: "Reading and running a chat's cards",
  shipped: "Only a plugin shipped with Botling may use a chat's cards.",
};

const BotParams = z.object({ plugin: str(214), bot: str(64) });
const CardKey = z.string().min(1).max(110).regex(/^pin\/[A-Za-z0-9-]{1,100}$/);

const CardRunState = z.object({
  status: z.enum(["approve", "idle", "running", "done", "failed"]),
  data: z.string().nullable(), error: z.string().nullable(), ranAt: z.number().nullable(),
});
const CardState = CardRunState.extend({
  folder: z.string(), detail: z.string().nullable(), every: z.number().nullable(),
  images: z.record(z.string(), z.string()), dataImages: z.record(z.string(), z.string()),
  lastRan: z.number().nullable(), run: CardRunState.nullable(),
});
const ShownCard = z.object({
  messageId: z.string(), index: z.number(), name: z.string(),
  command: z.string().nullable(), shownCommand: z.string().nullable(), data: z.string(), author: z.string().nullable(),
});
const CardLibrary = z.object({
  botId: z.string(), names: z.array(z.string()), offered: z.array(z.string()), pinOnly: z.array(z.string()),
  entries: z.record(z.string(), z.object({ command: z.string().nullable(), detail: z.string().nullable(), every: z.number().nullable(), sizes: z.array(z.string()) })),
  readOnly: z.boolean(), folder: z.string(),
});
const CardAsk = z.object({ command: z.string(), folder: z.string(), detail: z.string().nullable(), card: z.string() });

export const CARDS_API = {
  "cards.library": method({ params: BotParams, result: CardLibrary.nullable(), access: CARDS_ACCESS }),
  "cards.shown": method({ params: BotParams, result: z.array(ShownCard).nullable(), access: CARDS_ACCESS }),
  "cards.states": method({
    params: BotParams.extend({
      cards: z.array(z.object({
        card: z.string().min(1).max(110), command: z.string().max(20_000).nullable(), name: str(200), data: z.string().max(1_000_000).optional(),
      })).max(200),
    }),
    result: z.array(CardState).nullable(), access: CARDS_ACCESS,
  }),
  "cards.run": method({ params: BotParams.extend({ card: CardKey, command: z.string().min(1).max(20_000), force: z.boolean() }), result: z.boolean(), access: CARDS_ACCESS }),
  "cards.ask": method({ params: BotParams.extend({ card: CardKey, command: z.string().min(1).max(20_000), name: str(200) }), result: CardAsk.nullable(), access: CARDS_ACCESS }),
  "cards.setNotes": method({
    params: BotParams.extend({ notes: z.array(z.object({ date: z.number(), line: z.string().max(4_000) })).max(50) }),
    result: z.null(), access: CARDS_ACCESS,
  }),
  "cards.legacyPins": method({ params: BotParams, result: z.array(z.unknown()).nullable(), access: CARDS_ACCESS }),
} as const;

/** Every method declared so far. A method is in exactly one place: here, or still a `case` of `requested`. */
export const PLUGIN_API_TABLE = { ...CARDS_API } as const;

export type ApiMethodName = keyof typeof PLUGIN_API_TABLE;
/** What the core's handler receives: the params after the schema (the plugin's name included). */
export type ApiParams<M extends ApiMethodName> = z.output<(typeof PLUGIN_API_TABLE)[M]["params"]>;
/** What a plugin's client passes: the params as typed in, without `plugin` and `code` (the client adds both). */
export type ApiArgs<M extends ApiMethodName> = Omit<z.input<(typeof PLUGIN_API_TABLE)[M]["params"]>, "plugin">;
export type ApiResult<M extends ApiMethodName> = z.output<(typeof PLUGIN_API_TABLE)[M]["result"]>;

/** The row of a method name that came from a plugin (data): an own key of the table only, never `constructor` or `__proto__` (CS-01). */
export function apiMethod(name: string): ApiMethod | undefined {
  return Object.hasOwn(PLUGIN_API_TABLE, name) ? PLUGIN_API_TABLE[name as ApiMethodName] : undefined;
}
