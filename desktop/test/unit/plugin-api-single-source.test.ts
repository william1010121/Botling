// The plugin host API's event names and shared shapes are written once (src/contract/plugin-events.ts); the core
// (core/plugins) and the plugin host (Web/host/src) both take them from there. Runtime checks: the same array, no drift.
// Type checks (assignment both ways, `expectTypeOf`) run in `remote-test.sh --typecheck-only`: a shape that is declared again
// and then differs makes this file fail to compile.
import { describe, expect, expectTypeOf, it } from "vitest";
import { PLUGIN_EVENTS, type BotInfo as ContractBotInfo, type EngineCli as ContractEngineCli, type NoteCardState as ContractNoteCardState, type NoteComponent as ContractNoteComponent, type PluginEvent, type SessionBot as ContractSessionBot } from "../../src/contract/plugin-events";
import type { PluginEventName as CoreEventName } from "../../src/core/plugins/request-params";
import type { BotInfo as CoreBotInfo, EngineCli as CoreEngineCli, NoteCardState as CoreNoteCardState, NoteComponent as CoreNoteComponent, SessionBot as CoreSessionBot } from "../../src/core/plugins/types";
import type { Plugins } from "../../src/core/plugins";
import { EVENT_NAMES, type BotInfo as HostBotInfo, type EngineCli as HostEngineCli, type NoteCardState as HostNoteCardState, type NoteComponent as HostNoteComponent, type PluginEventName as HostEventName, type PluginEvents, type SessionBot as HostSessionBot } from "../../../Web/host/src/api-types";
import { PLUGIN_EVENTS as HOST_PLUGIN_EVENTS } from "../../../Web/host/src/api-events";

describe("plugin events: one list", () => {
  it("names each of the 17 events once, and the host's EVENT_NAMES is that very array", () => {
    expect(PLUGIN_EVENTS).toHaveLength(17);
    expect(new Set(PLUGIN_EVENTS).size).toBe(PLUGIN_EVENTS.length);
    expect(HOST_PLUGIN_EVENTS).toBe(PLUGIN_EVENTS);
    expect(EVENT_NAMES).toBe(PLUGIN_EVENTS);
  });

  it("is the key set of the payload map the host documents, and every event-name type is that one union", () => {
    // Types: `PluginEvents` has a payload for exactly these names, and both sides' event-name types are the one union.
    expectTypeOf<keyof PluginEvents>().toEqualTypeOf<PluginEvent>();
    expectTypeOf<HostEventName>().toEqualTypeOf<PluginEvent>();
    expectTypeOf<CoreEventName>().toEqualTypeOf<PluginEvent>();
    expectTypeOf<Parameters<Plugins["event"]>[0]>().toEqualTypeOf<PluginEvent>();
    expect(PLUGIN_EVENTS.length).toBeGreaterThan(0);
  });

  it("an unknown name is not an event (the guard the host's `events.on` uses reads this list)", () => {
    expect(EVENT_NAMES.includes("messagePosted")).toBe(true);
    expect(EVENT_NAMES.includes("messageposted" as PluginEvent)).toBe(false);
    expect(EVENT_NAMES.includes("" as PluginEvent)).toBe(false);
  });
});

describe("plugin API shapes: one declaration each", () => {
  it("the core and the host see the same BotInfo, EngineCli, SessionBot, NoteComponent and NoteCardState", () => {
    expectTypeOf<CoreBotInfo>().toEqualTypeOf<ContractBotInfo>();
    expectTypeOf<HostBotInfo>().toEqualTypeOf<ContractBotInfo>();
    expectTypeOf<CoreEngineCli>().toEqualTypeOf<ContractEngineCli>();
    expectTypeOf<HostEngineCli>().toEqualTypeOf<ContractEngineCli>();
    expectTypeOf<CoreSessionBot>().toEqualTypeOf<ContractSessionBot>();
    expectTypeOf<HostSessionBot>().toEqualTypeOf<ContractSessionBot>();
    expectTypeOf<CoreNoteComponent>().toEqualTypeOf<ContractNoteComponent>();
    expectTypeOf<HostNoteComponent>().toEqualTypeOf<ContractNoteComponent>();
    expectTypeOf<CoreNoteCardState>().toEqualTypeOf<ContractNoteCardState>();
    expectTypeOf<HostNoteCardState>().toEqualTypeOf<ContractNoteCardState>();
    // `created` is optional: the core's plain bot list still type-checks without it.
    const plain: CoreBotInfo = { id: "main", name: "Main", role: "main", awake: true };
    const made: HostBotInfo = { ...plain, created: true };
    expect(made.created).toBe(true);
    expect(plain.created).toBeUndefined();
  });
});
