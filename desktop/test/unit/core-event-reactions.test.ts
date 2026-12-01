// CoreEvents.event as a table of named reactions (C12): the order of the side effects, the conditions, and what a throwing reaction does.
// The host is a small typed double of `EventsHost`; every member that a reaction calls writes its name into one shared `order` list.
import { describe, expect, it, vi } from "vitest";
import { CoreEvents, type EventsHost } from "../../src/core/server/events";
import type { Bot } from "../../src/core/bot";
import type { Event } from "../../src/contract";

/** A host with exactly the members of `H`: a missing or an extra member is a type error here, the values are only doubles. */
function hostOf<H>(members: Record<keyof H, unknown>): H { return members as unknown as H; }
const event = (value: object): Event => value as Event;

function setup(options: { copies?: number; pluginEvent?: () => void } = {}) {
  const order: string[] = [];
  const mark = (name: string) => (..._args: unknown[]) => { order.push(name); };
  const reportTurns = new Map<string, { agentId: string; run: number }>();
  const copies = new Map<string, unknown>(Array.from({ length: options.copies ?? 0 }, (_, i) => [String(i), {}]));
  const bots = new Map<string, Bot>([["PARENT", { refresh: mark("parent-refresh") } as unknown as Bot]]);
  const host = hostOf<EventsHost>({
    agentBotName: (id: string) => id,
    agents: { byHostBot: () => undefined, reportDelivered: mark("report-delivered") },
    bots,
    checkWorkspaceSoon: mark("workspace-check"),
    closeCopiesOf: mark("close-copies"),
    closeRelayedCopies: mark("close-relayed-copies"),
    copies,
    epoch: "epoch-1",
    handle: vi.fn(async () => ({})),
    log: vi.fn(),
    maintainerId: "MAINT",
    options: { emit: mark("emit") },
    pluginEvent: options.pluginEvent ? () => { order.push("plugins"); options.pluginEvent!(); } : mark("plugins"),
    removed: new Set<string>(),
    reportStarts: new Set<string>(),
    reportTurns,
    waitingSoon: mark("waiting"),
  });
  const events = new CoreEvents(host);
  events.onChange(mark("change-listener"));
  return { events, order, reportTurns };
}

describe("CoreEvents reactions", () => {
  it("names every reaction once, in the order the old chain ran them", () => {
    const { events } = setup();
    expect(events.reactions.map((reaction) => reaction.name)).toEqual([
      "emit", "plugins", "workspace-check", "owner-view", "parent-row", "change-listeners", "report-delivered", "close-copies", "close-relayed-copies", "waiting",
    ]);
  });

  it("turn.started: emit, plugins, workspace check, listener, then the delivered report", () => {
    const { events, order, reportTurns } = setup();
    reportTurns.set("T1", { agentId: "A1", run: 3 });
    events.event(event({ type: "turn.started", botId: "B1", turnId: "T1" }));
    expect(order).toEqual(["emit", "plugins", "workspace-check", "change-listener", "report-delivered"]);
    expect(reportTurns.has("T1")).toBe(false);
  });

  it("message.updated with an ignored question: copies close before the relayed copies, and the waiting list is told last", () => {
    const { events, order } = setup();
    events.event(event({ type: "message.updated", botId: "B1", message: { id: "M1", ignoredAt: 5 } }));
    expect(order).toEqual(["emit", "plugins", "workspace-check", "change-listener", "close-copies", "close-relayed-copies", "waiting"]);
  });

  it("message.updated with no copies and no ignore skips only the copy close, and a copy count alone is enough to run it", () => {
    const plain = setup();
    plain.events.event(event({ type: "message.updated", botId: "B1", message: { id: "M1" } }));
    expect(plain.order).toEqual(["emit", "plugins", "workspace-check", "change-listener", "close-relayed-copies", "waiting"]);
    const withCopies = setup({ copies: 1 });
    withCopies.events.event(event({ type: "message.updated", botId: "B1", message: { id: "M1" } }));
    expect(withCopies.order).toContain("close-copies");
  });

  it("bot.updated of a sub bot: the parent row follows before the listeners, the waiting list last; a parentless bot skips the row", () => {
    const sub = setup();
    sub.events.event(event({ type: "bot.updated", bot: { id: "SUB", parent: "PARENT" } }));
    expect(sub.order).toEqual(["emit", "plugins", "workspace-check", "parent-refresh", "change-listener", "waiting"]);
    const top = setup();
    top.events.event(event({ type: "bot.updated", bot: { id: "TOP" } }));
    expect(top.order).toEqual(["emit", "plugins", "workspace-check", "change-listener", "waiting"]);
  });

  it("a reaction that throws ends the walk, and the error reaches the caller; what ran before it stays done", () => {
    const { events, order } = setup({ pluginEvent: () => { throw new Error("plugin broke"); } });
    expect(() => events.event(event({ type: "message.updated", botId: "B1", message: { id: "M1", ignoredAt: 5 } }))).toThrow("plugin broke");
    expect(order).toEqual(["emit", "plugins"]);
  });

  it("a change listener that throws does not stop the reactions after it", () => {
    const { events, order } = setup();
    events.onChange(() => { throw new Error("listener broke"); });
    events.event(event({ type: "message.added", botId: "B1", message: { id: "M1" } }));
    expect(order).toEqual(["emit", "plugins", "workspace-check", "change-listener", "waiting"]);
  });
});
