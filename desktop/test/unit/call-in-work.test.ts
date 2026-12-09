// The follow-up route of a worker a bot started for another bot's @:
// a turn on its report always tells the asking bot something as it ends (its reply, or that it ended without one);
// a turn on a note tells only a reply; nothing goes back once the three days ran out; the route survives a restart.
import { describe, expect, it } from "vitest";
import { CALL_IN_WORK_MS, CallInWorkBook, followUpOf, type CallInWork } from "../../src/core/call-in-work";

function book(start = 1_000) {
  let saved: unknown = undefined;
  let now = start;
  const store = { load: () => saved, save: (work: Record<string, CallInWork>) => { saved = JSON.parse(JSON.stringify(work)); } };
  return { store, clock: { set: (t: number) => { now = t; }, get: () => now }, make: () => new CallInWorkBook(store, () => now) };
}

describe("call-in work follow-up route", () => {
  it("a turn on a report tells its reply, or why it ended without one", () => {
    const relay = { caller: "a", asked: "q", until: 10, news: "report" as const };
    expect(followUpOf(relay, { status: "done", visible: true }, 5)).toEqual({ kind: "reply" });
    expect(followUpOf(relay, { status: "done", visible: false }, 5)).toEqual({ kind: "noReply", why: "it said nothing" });
    expect(followUpOf(relay, { status: "stopped", visible: true }, 5)).toEqual({ kind: "noReply", why: "its turn was stopped" });
    expect(followUpOf(relay, { status: "failed", visible: false, error: "boom\nstack" }, 5)).toEqual({ kind: "noReply", why: "its turn failed: boom" });
  });

  it("a turn on a note tells only a reply; an expired or missing route tells nothing", () => {
    const note = { caller: "a", asked: "q", until: 10, news: "note" as const };
    expect(followUpOf(note, { status: "done", visible: true }, 5)).toEqual({ kind: "reply" });
    expect(followUpOf(note, { status: "failed", visible: false }, 5)).toBeNull();
    expect(followUpOf({ ...note, news: "report" }, { status: "done", visible: true }, 10)).toBeNull();
    expect(followUpOf(undefined, { status: "done", visible: true }, 5)).toBeNull();
  });

  it("the route is kept across a restart and runs out after three days", () => {
    const b = book();
    b.make().link("w1", "caller", "asked", undefined, 1);
    const again = b.make();
    expect(again.relay("w1", "note", 1)).toMatchObject({ caller: "caller", asked: "asked", news: "note" });
    b.clock.set(1_000 + CALL_IN_WORK_MS);
    expect(again.relay("w1", "report", 1)).toBeUndefined();
    expect(b.make().relay("w1", "report", 1)).toBeUndefined();
  });

  it("matches the report's own run and retires that run after the reply", () => {
    const b = book();
    const routes = b.make();
    routes.link("w1", "caller", "asked", undefined, 1);
    expect(routes.relay("w1", "report", 2)).toBeUndefined();
    expect(routes.relay("w1", "report")).toBeUndefined();
    expect(routes.relay("w1", "note", 3)).toBeUndefined();
    const relay = routes.relay("w1", "report", 1)!;
    const end = { status: "done", visible: true } as const;
    expect(routes.followUp(relay, end)).toEqual({ kind: "reply" });
    routes.finishReport(relay);
    expect(routes.followUp(relay, end)).toBeNull();
    expect(b.make().relay("w1", "report", 1)).toBeUndefined();

    routes.link("w1", "another-caller", "asked again", undefined, 2);
    routes.finishReport(relay);
    expect(routes.relay("w1", "report", 2)?.caller).toBe("another-caller");
  });

  it("moves only the matching outstanding bot route and keeps its original expiry", () => {
    const b = book();
    const routes = b.make();
    routes.link("bot", "caller", "asked", undefined, 1);
    routes.link("user", "caller", "asked", "user");
    routes.continueInterrupted("bot", 2, 3);
    expect(routes.relay("bot", "report", 3)).toBeUndefined();
    routes.continueInterrupted("user", 1, 2);
    expect(b.make().relay("user", "report", 3)?.by).toBe("user");

    b.clock.set(2_000);
    routes.continueInterrupted("bot", 1, 2);
    expect(b.make().relay("bot", "report", 1)).toBeUndefined();
    expect(b.make().relay("bot", "report", 2)).toMatchObject({ caller: "caller", asked: "asked", until: 1_000 + CALL_IN_WORK_MS });
    routes.finishReport(routes.relay("bot", "report", 2)!);
    routes.continueInterrupted("bot", 2, 3);
    expect(b.make().relay("bot", "report", 3)).toBeUndefined();
  });

  it("drops old bot @ routes without a run and keeps user @ routes for later runs", () => {
    const b = book();
    const old = { caller: "caller", asked: "asked", until: b.clock.get() + CALL_IN_WORK_MS };
    b.store.save({ bot: old, user: { ...old, by: "user" } });
    const routes = b.make();
    expect(routes.relay("bot", "report")).toBeUndefined();
    expect(routes.relay("bot", "report", 1)).toBeUndefined();
    routes.link("unidentified", "caller", "asked");
    expect(routes.relay("unidentified", "report")).toBeUndefined();
    const relay = routes.relay("user", "report", 1)!;
    expect(relay.by).toBe("user");
    routes.finishReport(relay);
    expect(routes.relay("user", "report", 2)?.by).toBe("user");
    expect(b.make().relay("user", "note", 3)?.by).toBe("user");
  });
});
