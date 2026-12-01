// Arch-review card P2: the plugin host API's method table (src/contract/plugin-api-table.ts), part 1 = the `cards.*` area.
// The table row is what `requests.ts` checks and routes a request by, and what the host client (Web/host/src/api.ts) takes names and
// types from. This file pins (1) the permission/shipped gate of every row as strictly as before, with a refused call for each guard
// (a guard taken out must fail a test: CS-03, CS-12), (2) bad params and unknown methods are refused before the world is touched,
// (3) the declared result schemas accept what the handlers answer, (4) the client's wire (method and params, in order) did not change.
// `requested` is called directly with a minimal host that uses the real `asked` and `needs`; the whole wire in front of it, and the
// golden of every `cards.*` row through a real `Plugins`, is plugin-requests-table.test.ts.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import * as contract from "../../src/contract/plugin-api-table";
import type { ApiAccess, ApiArgs, ApiResult } from "../../src/contract/plugin-api-table";
import { CARDS_API } from "../../src/contract/plugin-api/cards";
import { FEATURE_AREAS } from "../../src/core/plugins/app-features";
import { HANDLER_AREAS, TABLE_HANDLERS } from "../../src/core/plugins/handlers";
import { asked, needs } from "../../src/core/plugins/host-events";
import type { InstalledPlugin } from "../../src/core/plugins/registry";
import { requested, type RequestHost } from "../../src/core/plugins/requests";
import { createApi } from "../../../Web/host/src/api";
import { clientFor } from "../../../Web/host/src/api-table";
import type { CardLibrary, CardState, ShownCard } from "../../../Web/host/src/api-types";
import { newLoaded } from "../../../Web/host/src/api-types-botling";
import { tempDir } from "../helpers";

const { apiMethod, PLUGIN_API_AREAS, PLUGIN_API_TABLE } = contract;
type CardMethod = keyof typeof CARDS_API;

// ---------------------------------------------------------------------------------------------
// A minimal host: three plugins, the real `asked` / `needs`, a world that records what it was asked.

const SHIPPED = "botling.cards-user"; // shipped, lists "cards"
const NO_PERMISSION = "botling.no-cards"; // shipped, does not list "cards"
const LIBRARY = "lib.cards"; // lists "cards", not shipped
const BARE = "lib.bare"; // neither
const NOTE_OWNER = "botling.note-owner";
const NOTE_CLAIMANT = "lib.note-claimant";
const PLUGINS: Record<string, { permissions: string[]; shipped: boolean; owns?: string[] }> = {
  [SHIPPED]: { permissions: ["cards"], shipped: true },
  [NO_PERMISSION]: { permissions: ["bots", "files", "messages"], shipped: true },
  [LIBRARY]: { permissions: ["cards"], shipped: false },
  [BARE]: { permissions: [], shipped: false },
  [NOTE_OWNER]: { permissions: ["files"], shipped: true, owns: ["note"] },
  [NOTE_CLAIMANT]: { permissions: ["files"], shipped: false, owns: ["note"] },
};

const RUN_STATE = { status: "done" as const, data: "out", error: null, ranAt: 5 };
const CARD_LIBRARY = { botId: "main", names: ["a"], offered: ["a"], pinOnly: [], entries: { a: { command: "ls", detail: null, every: 30, sizes: ["1x1"] } }, readOnly: false, folder: "/home/main" };
const SHOWN = { messageId: "m1", index: 0, name: "a", command: "ls", shownCommand: "ls", data: "x", author: null };
const CARD_STATE = { ...RUN_STATE, folder: "/home/main", detail: null, every: null, images: { a: "u" }, dataImages: {}, lastRan: 5, run: RUN_STATE };
const ASK = { command: "ls", folder: "/home/main", detail: null, card: "x" };

type Call = unknown[];
function setup(options: { cards?: boolean } = {}) {
  const calls: Call[] = [];
  const cards = options.cards === false ? undefined : {
    library: (bot: string) => { calls.push(["library", bot]); return CARD_LIBRARY; },
    shown: (bot: string) => { calls.push(["shown", bot]); return [SHOWN]; },
    states: (bot: string, list: unknown[]) => { calls.push(["states", bot, list]); return [CARD_STATE]; },
    run: (bot: string, card: string, command: string, force: boolean) => { calls.push(["run", bot, card, command, force]); return true; },
    ask: (bot: string, card: string, command: string, component: string) => { calls.push(["ask", bot, card, command, component]); return ASK; },
    setNotes: (bot: string, notes: unknown[]) => { calls.push(["setNotes", bot, notes]); return true; },
    legacyPins: (bot: string) => { calls.push(["legacyPins", bot]); return [{ pin: 1 }]; },
  };
  const world = { cards };
  const plugin = (name: string): InstalledPlugin => {
    const { permissions, shipped, owns } = PLUGINS[name]!;
    return {
      builtIn: shipped, enabled: true, folder: ".", failure: null, installedFrom: null,
      manifest: { name, version: "1.0.0", ccb: { host: "dist/host.mjs", permissions, owns } },
    };
  };
  const host = {
    options: { world },
    codeOf: () => undefined,
    loaded: (name: unknown) => (typeof name === "string" && Object.hasOwn(PLUGINS, name) ? plugin(name) : null),
    shipped: (name: string) => PLUGINS[name]?.shipped === true,
    needs(this: RequestHost, p: InstalledPlugin, capability: string, what: string) { return needs.call(this as never, p, capability, what); },
    asked(this: RequestHost, schema: never, params: unknown, owner?: string) { return asked.call(this as never, schema, params, owner); },
  };
  const ask = (method: string, params: unknown, owner?: string) => requested.call(host as unknown as RequestHost, method, params, owner);
  return { calls, ask };
}

/** The cards fixtures stay with the cards tests. Other areas own their own fixtures. */
const SAMPLE: { [M in CardMethod]: ApiArgs<M> } = {
  "cards.library": { bot: "main" },
  "cards.shown": { bot: "main" },
  "cards.states": { bot: "main", cards: [{ card: "pin/x", command: "ls", name: "x" }] },
  "cards.run": { bot: "main", card: "pin/x", command: "ls", force: true },
  "cards.ask": { bot: "main", card: "pin/x", command: "ls", name: "x" },
  "cards.setNotes": { bot: "main", notes: [{ date: 1, line: "a line" }] },
  "cards.legacyPins": { bot: "main" },
};
/** What the fake world is asked, and what the plugin gets back, for a good call of each method. */
const GOOD: { [M in CardMethod]: { calls: Call[]; reply: unknown } } = {
  "cards.library": { calls: [["library", "main"]], reply: CARD_LIBRARY },
  "cards.shown": { calls: [["shown", "main"]], reply: [SHOWN] },
  "cards.states": { calls: [["states", "main", [{ card: "pin/x", command: "ls", name: "x" }]]], reply: [CARD_STATE] },
  "cards.run": { calls: [["run", "main", "pin/x", "ls", true]], reply: true },
  "cards.ask": { calls: [["ask", "main", "pin/x", "ls", "x"]], reply: ASK },
  "cards.setNotes": { calls: [["setNotes", "main", [{ date: 1, line: "a line" }]]], reply: null },
  "cards.legacyPins": { calls: [["legacyPins", "main"]], reply: [{ pin: 1 }] },
};
const METHODS = Object.keys(CARDS_API) as CardMethod[];

const PERMISSION_REFUSAL = 'Reading and running a chat\'s cards needs the "cards" permission in package.json.';
const SHIPPED_REFUSAL = "Only a plugin shipped with Botling may use a chat's cards.";
const NOT_A_REQUEST = /^Not a request a plugin can make: /;

describe("the table's rows", () => {
  it("has a sample, a golden and a handler-facing row for exactly the methods the table declares", () => {
    expect(Object.keys(SAMPLE).sort()).toEqual([...METHODS].sort());
    expect(Object.keys(GOOD).sort()).toEqual([...METHODS].sort());
    expect([...METHODS].sort()).toEqual(["cards.ask", "cards.legacyPins", "cards.library", "cards.run", "cards.setNotes", "cards.shown", "cards.states"]);
  });

  it("every cards.* row needs the \"cards\" permission and a plugin shipped with Botling, with the words the plugin has always been told", () => {
    for (const method of METHODS) {
      expect(PLUGIN_API_TABLE[method], method).toEqual({
        permission: "cards",
        what: "Reading and running a chat's cards",
        shipped: "Only a plugin shipped with Botling may use a chat's cards.",
      });
    }
  });

  it("looks a name up as an own key only: prototype keys and unknown names are no row", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "cards.nothing", "cards.", ""]) expect(apiMethod(name), name).toBeUndefined();
    for (const [method, row] of Object.entries(PLUGIN_API_TABLE)) expect(apiMethod(method), method).toBe(row);
  });
});

describe("the areas (one table file and one handler file each)", () => {
  const areas = Object.keys(PLUGIN_API_AREAS);

  it("has an area for every host area of app-features.ts, and no other", () => {
    const hostAreas = FEATURE_AREAS.filter((area) => area.side === "host").map((area) => area.id.replace(/^api\./, ""));
    expect([...areas].sort()).toEqual([...hostAreas].sort());
  });

  it("holds each method in exactly one area, named `<area>.<member>`, and the table is all of them", () => {
    let total = 0;
    for (const [area, rows] of Object.entries(PLUGIN_API_AREAS)) {
      for (const method of Object.keys(rows)) expect(method.startsWith(`${area}.`), `${method} in ${area}`).toBe(true);
      total += Object.keys(rows).length;
    }
    expect(Object.keys(PLUGIN_API_TABLE).length).toBe(total);
  });

  it("has a handler for every method of every area, and none for a method that is not a row", () => {
    expect(Object.keys(HANDLER_AREAS).sort()).toEqual([...areas].sort());
    for (const area of areas) {
      expect(Object.keys(HANDLER_AREAS[area as keyof typeof HANDLER_AREAS]).sort(), area).toEqual(Object.keys(PLUGIN_API_AREAS[area as keyof typeof PLUGIN_API_AREAS]).sort());
    }
  });
});

describe("a good call", () => {
  it.each(METHODS)("%s reaches the world with its arguments and answers what the world gave", async (method) => {
    const env = setup();
    expect(await env.ask(method, { plugin: SHIPPED, ...SAMPLE[method] })).toEqual(GOOD[method].reply);
    expect(env.calls).toEqual(GOOD[method].calls);
  });

  it.each(METHODS)("%s: the declared result schema accepts what the handler answers, and refuses another shape", async (method) => {
    const env = setup();
    const reply = await env.ask(method, { plugin: SHIPPED, ...SAMPLE[method] });
    const { result } = TABLE_HANDLERS[method];
    expect(result.safeParse(reply).success).toBe(true);
    expect(result.safeParse({ nothing: "like it" }).success).toBe(false);
  });

  it("strips extra card fields before passing states to the world", async () => {
    const env = setup();
    const { bot, cards } = SAMPLE["cards.states"];
    const request = { plugin: SHIPPED, bot, cards: cards.map((card) => ({ ...card, extra: "discard" })) };
    await expect(env.ask("cards.states", request)).resolves.toEqual([CARD_STATE]);
    expect(env.calls).toEqual([["states", bot, cards]]);
  });

  it("answers as it always did when the world has no cards, or has none for that bot", async () => {
    const none = setup({ cards: false });
    await expect(none.ask("cards.library", { plugin: SHIPPED, bot: "main" })).rejects.toThrow("Cards are not available here.");
    await expect(none.ask("cards.shown", { plugin: SHIPPED, bot: "main" })).rejects.toThrow("Cards are not available here.");
    expect(await none.ask("cards.states", { plugin: SHIPPED, ...SAMPLE["cards.states"] })).toBeNull();
    expect(await none.ask("cards.run", { plugin: SHIPPED, ...SAMPLE["cards.run"] })).toBe(false);
    expect(await none.ask("cards.ask", { plugin: SHIPPED, ...SAMPLE["cards.ask"] })).toBeNull();
    await expect(none.ask("cards.setNotes", { plugin: SHIPPED, ...SAMPLE["cards.setNotes"] })).rejects.toThrow("No such bot.");
    expect(await none.ask("cards.legacyPins", { plugin: SHIPPED, bot: "main" })).toBeNull();
  });
});

describe("cards result schemas", () => {
  it.each(["cards.library", "cards.shown", "cards.states", "cards.ask", "cards.legacyPins"] as const)(
    "%s accepts a null result",
    (method) => expect(TABLE_HANDLERS[method].result.safeParse(null)).toEqual({ success: true, data: null }),
  );

  it.each(["approve", "idle", "running", "done", "failed"])("accepts state %s in both the card and its run", (status) => {
    const run = { status, data: null, error: null, ranAt: null };
    const card = { ...CARD_STATE, ...run, detail: null, every: null, lastRan: null };
    const { result } = TABLE_HANDLERS["cards.states"];
    expect(result.safeParse([{ ...card, run }]).success).toBe(true);
    expect(result.safeParse([{ ...card, run: null }]).success).toBe(true);
  });

  it("rejects unknown statuses on the card and its nested run", () => {
    const { result } = TABLE_HANDLERS["cards.states"];
    expect(result.safeParse([{ ...CARD_STATE, status: "paused" }]).success).toBe(false);
    expect(result.safeParse([{ ...CARD_STATE, run: { ...RUN_STATE, status: "paused" } }]).success).toBe(false);
  });

  it("accepts nulls in library entries, shown cards and ask details", () => {
    const library = { ...CARD_LIBRARY, entries: { a: { command: null, detail: null, every: null, sizes: ["1x1"] } } };
    expect(TABLE_HANDLERS["cards.library"].result.safeParse(library).success).toBe(true);
    const shown = { ...SHOWN, command: null, shownCommand: null, author: null };
    expect(TABLE_HANDLERS["cards.shown"].result.safeParse([shown]).success).toBe(true);
    expect(TABLE_HANDLERS["cards.ask"].result.safeParse({ ...ASK, detail: null }).success).toBe(true);
  });
});

describe("the access guard: each guard has a refused call of its own, and the world is not touched", () => {
  it.each(METHODS)("%s refuses a shipped plugin that does not list the permission", async (method) => {
    const env = setup();
    await expect(env.ask(method, { plugin: NO_PERMISSION, ...SAMPLE[method] })).rejects.toThrow(PERMISSION_REFUSAL);
    expect(env.calls).toEqual([]);
  });

  it.each(METHODS)("%s refuses a plugin that lists the permission but is not shipped", async (method) => {
    const env = setup();
    await expect(env.ask(method, { plugin: LIBRARY, ...SAMPLE[method] })).rejects.toThrow(SHIPPED_REFUSAL);
    expect(env.calls).toEqual([]);
  });

  it.each(METHODS)("%s refuses a plugin with neither, with the permission's words first", async (method) => {
    const env = setup();
    await expect(env.ask(method, { plugin: BARE, ...SAMPLE[method] })).rejects.toThrow(PERMISSION_REFUSAL);
    expect(env.calls).toEqual([]);
  });

  it.each(METHODS)("%s refuses a plugin that is not running, and a plugin name that is a prototype key", async (method) => {
    const env = setup();
    await expect(env.ask(method, { plugin: "ghost", ...SAMPLE[method] })).rejects.toThrow("That plugin is not running.");
    await expect(env.ask(method, { plugin: "constructor", ...SAMPLE[method] })).rejects.toThrow("That plugin is not running.");
    await expect(env.ask(method, { plugin: "__proto__", ...SAMPLE[method] })).rejects.toThrow("That plugin is not running.");
    expect(env.calls).toEqual([]);
  });

  it("lets the plugin through once it has both (the refusals above are not a broken harness)", async () => {
    const env = setup();
    for (const method of METHODS) await expect(env.ask(method, { plugin: SHIPPED, ...SAMPLE[method] }), method).resolves.toBeDefined();
    expect(env.calls.length).toBe(METHODS.length);
  });
});

describe("table access for methods with fewer gates or an ownership gate", () => {
  const name = "cards.library";
  const what = "Changing a bot's note";

  function useAccess(access: ApiAccess) {
    vi.spyOn(contract, "apiMethod").mockImplementation((method) => {
      const row = apiMethod(method);
      return method === name && row ? access : row;
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it("allows a loaded plugin without grants when the row requests none", async () => {
    useAccess({});
    const env = setup();
    await expect(env.ask(name, { plugin: BARE, bot: "main" })).resolves.toEqual(CARD_LIBRARY);
    await expect(env.ask(name, { plugin: "ghost", bot: "main" })).rejects.toThrow("That plugin is not running.");
    expect(env.calls).toEqual([["library", "main"]]);
  });

  it("requires ownership after checking permission and refuses library claims", async () => {
    useAccess({ permission: "files", owns: "note", what });
    const env = setup();
    await expect(env.ask(name, { plugin: BARE, bot: "main" })).rejects.toThrow('needs the "files" permission');
    for (const plugin of [NO_PERMISSION, NOTE_CLAIMANT]) {
      await expect(env.ask(name, { plugin, bot: "main" })).rejects.toThrow("is only for the plugin that owns the notes");
    }
    expect(env.calls).toEqual([]);
    await expect(env.ask(name, { plugin: NOTE_OWNER, bot: "main" })).resolves.toEqual(CARD_LIBRARY);
    expect(env.calls).toEqual([["library", "main"]]);
  });

  it("checks permission, shipped status and ownership in order and uses the row's refusal text", async () => {
    useAccess({ permission: "files", shipped: "Only shipped plugins may change notes.", owns: "note", what });
    const env = setup();
    await expect(env.ask(name, { plugin: BARE, bot: "main" })).rejects.toThrow(
      /^Changing a bot's note needs the "files" permission/,
    );
    await expect(env.ask(name, { plugin: NOTE_CLAIMANT, bot: "main" })).rejects.toThrow(
      /^Only shipped plugins may change notes\.$/,
    );
    await expect(env.ask(name, { plugin: NO_PERMISSION, bot: "main" })).rejects.toThrow(
      /^Changing a bot's note is only for the plugin that owns the notes/,
    );
    expect(env.calls).toEqual([]);
    await expect(env.ask(name, { plugin: NOTE_OWNER, bot: "main" })).resolves.toEqual(CARD_LIBRARY);
    expect(env.calls).toEqual([["library", "main"]]);
  });

  it("checks the host owner against the identity returned by the schema", async () => {
    vi.spyOn(TABLE_HANDLERS[name].params, "safeParse").mockReturnValue({
      success: true,
      data: { plugin: SHIPPED, bot: "main" },
    });
    const env = setup();
    await expect(env.ask(name, { bot: "main" }, NOTE_OWNER)).rejects.toThrow(`This host may only act for "${NOTE_OWNER}".`);
    expect(env.calls).toEqual([]);
    await expect(env.ask(name, { bot: "main" }, SHIPPED)).resolves.toEqual(CARD_LIBRARY);
    expect(env.calls).toEqual([["library", "main"]]);
  });

  it("still enforces ownership when the row has no permission", async () => {
    useAccess({ owns: "note", what });
    const env = setup();
    await expect(env.ask(name, { plugin: BARE, bot: "main" })).rejects.toThrow("is only for the plugin that owns the notes");
    expect(env.calls).toEqual([]);
    await expect(env.ask(name, { plugin: NOTE_OWNER, bot: "main" })).resolves.toEqual(CARD_LIBRARY);
  });
});

describe("params that are not the row's: refused before the permission check and before the world", () => {
  const BAD: [string, unknown][] = [
    ["no params at all", null],
    ["params that are not an object", "cards"],
    ["no plugin", { bot: "main" }],
    ["a plugin that is not text", { plugin: 7, bot: "main" }],
    ["a plugin name past 214 characters", { plugin: "p".repeat(215), bot: "main" }],
    ["no bot", { plugin: SHIPPED }],
    ["a bot that is not text", { plugin: SHIPPED, bot: 7 }],
    ["a bot id past 64 characters", { plugin: SHIPPED, bot: "b".repeat(65) }],
  ];
  it.each(METHODS.flatMap((method) => BAD.map(([name, params]) => [method, name, params] as const)))("%s: %s", async (method, _name, params) => {
    const env = setup();
    await expect(env.ask(method, params)).rejects.toThrow(NOT_A_REQUEST);
    expect(env.calls).toEqual([]);
  });

  it.each(METHODS)("%s: the schema is the first check, so a plugin with no permission and a bad bot hears that the params are bad", async (method) => {
    const env = setup();
    await expect(env.ask(method, { ...SAMPLE[method], plugin: BARE, bot: 7 })).rejects.toThrow(NOT_A_REQUEST);
    await expect(env.ask(method, { ...SAMPLE[method], plugin: LIBRARY, bot: 7 })).rejects.toThrow(NOT_A_REQUEST);
    expect(env.calls).toEqual([]);
  });

  const states = SAMPLE["cards.states"];
  const stateCard = states.cards[0]!;
  const maxCommand = "c".repeat(20_000);
  const maxPinKey = `pin/${"p".repeat(100)}`;
  const maxStateKey = "s".repeat(110);
  const maxStateName = "n".repeat(200);
  const SPECIFIC: [CardMethod, string, Record<string, unknown>, maxLegal?: Record<string, unknown>][] = [
    ["cards.run", "a card key that is not a pin's", { ...SAMPLE["cards.run"], card: "nope" }],
    ["cards.run", "a card key with a path in it", { ...SAMPLE["cards.run"], card: "pin/../x" }],
    ["cards.run", "no force", { bot: "main", card: "pin/x", command: "ls" }],
    ["cards.run", "an empty command", { ...SAMPLE["cards.run"], command: "" }],
    ["cards.run", "a command past 20,000 characters", { ...SAMPLE["cards.run"], command: "c".repeat(20_001) }],
    ["cards.ask", "a card key that is not a pin's", { ...SAMPLE["cards.ask"], card: "x/pin" }],
    ["cards.ask", "a component name past 200 characters", { ...SAMPLE["cards.ask"], name: "n".repeat(201) }],
    ["cards.states", "more than 200 cards", { bot: "main", cards: Array.from({ length: 201 }, () => ({ card: "pin/x", command: null, name: "x" })) }],
    ["cards.states", "a card with no name", { bot: "main", cards: [{ card: "pin/x", command: "ls" }] }],
    ["cards.states", "data past 1,000,000 characters", { bot: "main", cards: [{ card: "pin/x", command: null, name: "x", data: "d".repeat(1_000_001) }] }],
    ["cards.run", "a pin key with 101 characters after the prefix",
      { ...SAMPLE["cards.run"], card: maxPinKey + "p" }, { ...SAMPLE["cards.run"], card: maxPinKey }],
    ["cards.ask", "a command past 20,000 characters",
      { ...SAMPLE["cards.ask"], command: maxCommand + "c" }, { ...SAMPLE["cards.ask"], command: maxCommand }],
    ["cards.ask", "an empty command",
      { ...SAMPLE["cards.ask"], command: "" }, { ...SAMPLE["cards.ask"], command: maxCommand }],
    ["cards.states", "a card key past 110 characters",
      { ...states, cards: [{ ...stateCard, card: maxStateKey + "s" }] }, { ...states, cards: [{ ...stateCard, card: maxStateKey }] }],
    ["cards.states", "a name past 200 characters",
      { ...states, cards: [{ ...stateCard, name: maxStateName + "n" }] }, { ...states, cards: [{ ...stateCard, name: maxStateName }] }],
    ["cards.states", "a command past 20,000 characters",
      { ...states, cards: [{ ...stateCard, command: maxCommand + "c" }] }, { ...states, cards: [{ ...stateCard, command: maxCommand }] }],
    ["cards.states", "an empty card key",
      { ...states, cards: [{ ...stateCard, card: "" }] }, { ...states, cards: [{ ...stateCard, card: maxStateKey }] }],
    ["cards.setNotes", "more than 50 notes", { bot: "main", notes: Array.from({ length: 51 }, () => ({ date: 1, line: "l" })) }],
    ["cards.setNotes", "a note line past 4,000 characters", { bot: "main", notes: [{ date: 1, line: "l".repeat(4_001) }] }],
    ["cards.setNotes", "a note with no date", { bot: "main", notes: [{ line: "l" }] }],
  ];
  it.each(SPECIFIC)("%s refuses %s", async (method, _name, args, maxLegal) => {
    const env = setup();
    await expect(env.ask(method, { plugin: SHIPPED, ...args })).rejects.toThrow(NOT_A_REQUEST);
    expect(env.calls).toEqual([]);
    if (maxLegal) {
      await expect(env.ask(method, { plugin: SHIPPED, ...maxLegal })).resolves.toEqual(GOOD[method].reply);
      expect(env.calls).toHaveLength(1);
    }
  });

  it("accepts the largest legal payloads (the refusals above are the limits, not an off-by-one)", async () => {
    const env = setup();
    const [command, name, data, line] = ["c".repeat(20_000), "n".repeat(200), "d".repeat(1_000_000), "l".repeat(4_000)];
    await env.ask("cards.run", { plugin: SHIPPED, ...SAMPLE["cards.run"], command, bot: "b".repeat(64) });
    await env.ask("cards.states", { plugin: SHIPPED, bot: "main", cards: Array.from({ length: 200 }, () => ({ card: "pin/x", command: null, name, data })) });
    await env.ask("cards.setNotes", { plugin: SHIPPED, bot: "main", notes: Array.from({ length: 50 }, () => ({ date: 1, line })) });
    expect(env.calls.map((call) => call[0])).toEqual(["run", "states", "setNotes"]);
  });
});

describe("a method that is not in the table or the switch", () => {
  it("is refused, whatever it looks like, and the world is not touched", async () => {
    const env = setup();
    for (const method of ["cards.nothing", "cards", "constructor", "__proto__", "toString", "hasOwnProperty"]) {
      await expect(env.ask(method, { plugin: SHIPPED, bot: "main" }), method).rejects.toThrow(`Unknown method "${method}".`);
    }
    expect(env.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// The host client: the same names and params on the wire as before the table (key order included).

it("derives a wire call for every row in every area", async () => {
  const request = vi.fn(async () => null);
  const calls = clientFor(request);
  expect(Object.keys(calls).sort()).toEqual(Object.keys(PLUGIN_API_TABLE).sort());
  for (const [method, call] of Object.entries(calls)) {
    // The host forwards arguments as given. The core validates them once received.
    const args = { marker: "forwarded" };
    await expect(Reflect.apply(call, undefined, [args])).resolves.toBeNull();
    expect(request).toHaveBeenLastCalledWith(method, args);
  }
});

describe("the host client's cards.* wire", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  function client(replies: Record<string, unknown> = {}) {
    const requests: [string, unknown][] = [];
    const root = tempDir("plugin-api-table");
    dirs.push(root);
    const storageDir = join(root, "storage");
    mkdirSync(storageDir, { recursive: true });
    const plugin = newLoaded({ name: "botling.pins", version: "1.0.0", main: join(storageDir, "host.mjs"), dir: storageDir, fingerprint: "fp1", settings: {}, storageDir });
    const api = createApi({
      request: async (method, params) => { requests.push([method, params]); return replies[method] as never; },
      notify: () => {},
      announceLater: () => {},
      announceNow: () => {},
    }, plugin);
    return { api, requests };
  }

  it("sends each call under its method name with the params it always sent, then plugin and code", async () => {
    const { api, requests } = client();
    await api.cards.library("B1");
    await api.cards.shown("B2");
    await api.cards.states("B3", [{ card: "pin/x", command: "ls", name: "x", data: "d" }]);
    await api.cards.run("B4", "pin/x", "ls", false);
    await api.cards.ask("B5", "pin/x", "ls", "comp");
    await api.cards.setNotes("B6", [{ date: 1, line: "l" }]);
    await api.cards.legacyPins("B7");
    expect(requests.map(([method, params]) => `${method} ${JSON.stringify(params)}`)).toEqual([
      'cards.library {"bot":"B1","plugin":"botling.pins","code":"fp1"}',
      'cards.shown {"bot":"B2","plugin":"botling.pins","code":"fp1"}',
      'cards.states {"bot":"B3","cards":[{"card":"pin/x","command":"ls","name":"x","data":"d"}],"plugin":"botling.pins","code":"fp1"}',
      'cards.run {"bot":"B4","card":"pin/x","command":"ls","force":false,"plugin":"botling.pins","code":"fp1"}',
      'cards.ask {"bot":"B5","card":"pin/x","command":"ls","name":"comp","plugin":"botling.pins","code":"fp1"}',
      'cards.setNotes {"bot":"B6","notes":[{"date":1,"line":"l"}],"plugin":"botling.pins","code":"fp1"}',
      'cards.legacyPins {"bot":"B7","plugin":"botling.pins","code":"fp1"}',
    ]);
    // Every method the client sent is a row of the table (a typo here would test nothing).
    for (const [method] of requests) expect(apiMethod(method), method).toBeDefined();
  });

  it("adds generated members including inherited names and preserves hand-written adapters", async () => {
    const preview = "cards.previewFixture";
    const inherited = "cards.toString";
    Object.assign(PLUGIN_API_TABLE, { [preview]: {}, [inherited]: {} });
    try {
      const { api, requests } = client({ [preview]: "preview", [inherited]: "generated", "cards.library": CARD_LIBRARY });
      expect(Object.hasOwn(api.cards, "previewFixture")).toBe(true);
      expect(Object.hasOwn(api.cards, "toString")).toBe(true);
      await expect(Reflect.apply(Reflect.get(api.cards, "previewFixture"), api.cards, [{ bot: "B1" }])).resolves.toBe("preview");
      await expect(Reflect.apply(Reflect.get(api.cards, "toString"), api.cards, [])).resolves.toBe("generated");
      await expect(api.cards.library("B2")).resolves.toEqual(CARD_LIBRARY);
      expect(requests).toEqual([
        [preview, { bot: "B1", plugin: "botling.pins", code: "fp1" }],
        [inherited, { plugin: "botling.pins", code: "fp1" }],
        ["cards.library", { bot: "B2", plugin: "botling.pins", code: "fp1" }],
      ]);
    } finally {
      Reflect.deleteProperty(PLUGIN_API_TABLE, preview);
      Reflect.deleteProperty(PLUGIN_API_TABLE, inherited);
    }
  });

  it("hands back what the core answered, and the same stand-ins for no answer as before", async () => {
    const full = client({
      "cards.library": CARD_LIBRARY, "cards.shown": [SHOWN], "cards.states": [CARD_STATE], "cards.run": true,
      "cards.ask": ASK, "cards.setNotes": null, "cards.legacyPins": [{ pin: 1 }],
    });
    expect(await full.api.cards.library("main")).toEqual(CARD_LIBRARY);
    expect(await full.api.cards.shown("main")).toEqual([SHOWN]);
    expect(await full.api.cards.states("main", [])).toEqual([CARD_STATE]);
    expect(await full.api.cards.run("main", "pin/x", "ls", true)).toBe(true);
    expect(await full.api.cards.ask("main", "pin/x", "ls", "c")).toEqual(ASK);
    expect(await full.api.cards.setNotes("main", [])).toBeUndefined();
    expect(await full.api.cards.legacyPins("main")).toEqual([{ pin: 1 }]);

    const empty = client({ "cards.shown": null, "cards.states": null, "cards.run": 1, "cards.library": null, "cards.ask": null, "cards.legacyPins": null });
    expect(await empty.api.cards.shown("main")).toEqual([]);
    expect(await empty.api.cards.states("main", [])).toEqual([]);
    expect(await empty.api.cards.run("main", "pin/x", "ls", true)).toBe(false);
    expect(await empty.api.cards.library("main")).toBeNull();
    expect(await empty.api.cards.ask("main", "pin/x", "ls", "c")).toBeNull();
    expect(await empty.api.cards.legacyPins("main")).toBeNull();
  });

  it("passes a refusal of the core on as a rejection", async () => {
    const requests: string[] = [];
    const root = tempDir("plugin-api-table");
    dirs.push(root);
    const storageDir = join(root, "storage");
    mkdirSync(storageDir, { recursive: true });
    const plugin = newLoaded({ name: "p", version: "1", main: join(storageDir, "h.mjs"), fingerprint: "f", settings: {}, storageDir });
    const api = createApi({
      request: async (method) => { requests.push(method); throw new Error(SHIPPED_REFUSAL); },
      notify: () => {}, announceLater: () => {}, announceNow: () => {},
    }, plugin);
    await expect(api.cards.library("main")).rejects.toThrow(SHIPPED_REFUSAL);
    await expect(api.cards.setNotes("main", [])).rejects.toThrow(SHIPPED_REFUSAL);
    expect(requests).toEqual(["cards.library", "cards.setNotes"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Types (checked by `remote-test.sh --typecheck-only`): the table's result types are the shapes the host API documents.

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

describe("the table's types match the host API's documented shapes", () => {
  it("results", () => {
    expectTypeOf<Same<ApiResult<"cards.library">, CardLibrary | null>>().toEqualTypeOf<true>();
    expectTypeOf<Same<ApiResult<"cards.shown">, ShownCard[] | null>>().toEqualTypeOf<true>();
    expectTypeOf<Same<ApiResult<"cards.states">, CardState[] | null>>().toEqualTypeOf<true>();
    expectTypeOf<ApiResult<"cards.run">>().toEqualTypeOf<boolean>();
    expectTypeOf<ApiResult<"cards.setNotes">>().toEqualTypeOf<null>();
    expect(true).toBe(true);
  });

  it("arguments leave out plugin and code (the client adds both)", () => {
    expectTypeOf<Same<ApiArgs<"cards.run">, { bot: string; card: string; command: string; force: boolean }>>().toEqualTypeOf<true>();
    expectTypeOf<Same<ApiArgs<"cards.library">, { bot: string }>>().toEqualTypeOf<true>();
    expect(true).toBe(true);
  });
});
