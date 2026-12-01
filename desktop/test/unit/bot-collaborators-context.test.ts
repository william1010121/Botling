import { describe, expect, it, vi } from "vitest";
import type { Event } from "../../src/contract";
import type { Bot } from "../../src/core/bot";
import { BotContext } from "../../src/core/bot/context";
import { fake } from "../helpers/typed-fakes";

type ContextHost = ConstructorParameters<typeof BotContext>[0];
type TestHost = { -readonly [Key in keyof ContextHost]: ContextHost[Key] };

function contextHost(overrides: Partial<ContextHost> = {}): TestHost {
  return {
    options: fake<ContextHost["options"]>({ emit: vi.fn() }),
    store: fake<ContextHost["store"]>({}),
    engine: "claude",
    subagents: fake<ContextHost["subagents"]>({}),
    owner: fake<Bot>({}),
    members: [],
    partners: new Map(),
    session: { sessionId: "session-1", started: false },
    turn: null,
    deferred: null,
    queue: [],
    claimHold: null,
    ...overrides,
  };
}

describe("BotContext over a narrow host", () => {
  it("reads live turn state across active, deferred, queued, and held turns", () => {
    type Turn = NonNullable<ContextHost["turn"]>;

    const active = fake<Turn>({ id: "active" });
    const deferred = fake<Turn>({ id: "deferred" });
    const queued = fake<Turn>({ id: "queued" });
    const held = fake<Turn>({ id: "held" });
    const host = contextHost({
      turn: active,
      deferred,
      queue: [queued],
      claimHold: fake<NonNullable<ContextHost["claimHold"]>>({ turn: held }),
    });
    const context = new BotContext(host);

    for (const id of ["active", "deferred", "queued", "held"]) {
      expect(context.ownsTurn(id)).toBe(true);
    }
    expect(context.ownsTurn("missing")).toBe(false);

    host.turn = null;
    host.deferred = active;
    host.queue = [];
    host.claimHold = null;
    expect(context.ownsTurn("active")).toBe(true);
    for (const id of ["deferred", "queued", "held"]) {
      expect(context.ownsTurn(id)).toBe(false);
    }
  });

  it("emits directly for an owner and forwards a peer event with the emitting Bot", () => {
    const event: Event = { type: "message.removed", botId: "bot-1", messageId: "line-1" };
    const emit = vi.fn();
    const fromPartner = vi.fn();
    const owner = fake<Bot>({ fromPartner });
    const partner = fake<Bot>({ engine: "codex" });

    new BotContext(contextHost({ options: fake<ContextHost["options"]>({ emit }) })).emit(event);
    expect(emit).toHaveBeenCalledExactlyOnceWith(event);

    const context = new BotContext(contextHost({
      options: fake<ContextHost["options"]>({ primary: owner, emit }),
      engine: "codex",
      owner,
      members: [partner],
    }));
    context.emit(event);

    expect(fromPartner).toHaveBeenCalledExactlyOnceWith(partner, event);
    expect(fromPartner.mock.calls[0]?.[0]).toBe(partner);
    expect(emit).toHaveBeenCalledTimes(1);
  });
});
