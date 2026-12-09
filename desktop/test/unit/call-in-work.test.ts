import { describe, expect, it } from "vitest";
import { CALL_IN_WORK_MS, CallInWorkBook, followUpOf, type CallInWork } from "../../src/core/call-in-work";

function book(start = 1_000, initial?: unknown) {
  let saved = initial;
  let now = start;
  const store = { load: () => saved, save: (work: Record<string, CallInWork>) => { saved = JSON.parse(JSON.stringify(work)); } };
  return { store, clock: { set: (t: number) => { now = t; }, get: () => now }, make: () => new CallInWorkBook(store, () => now) };
}

describe("call-in work follow-up route", () => {
  it("a turn on a report tells its reply, or why it ended without one", () => {
    const relay = { until: 10, news: "report" as const };
    expect(followUpOf(relay, { status: "done", visible: true }, 5)).toEqual({ kind: "reply" });
    expect(followUpOf(relay, { status: "done", visible: false }, 5)).toEqual({ kind: "noReply", why: "it said nothing" });
    expect(followUpOf(relay, { status: "stopped", visible: true }, 5)).toEqual({ kind: "noReply", why: "its turn was stopped" });
    expect(followUpOf(relay, { status: "failed", visible: false, error: "boom\nstack" }, 5)).toEqual({ kind: "noReply", why: "its turn failed: boom" });
  });

  it("a turn on a note tells only a reply; an expired or missing route tells nothing", () => {
    const note = { until: 10, news: "note" as const };
    expect(followUpOf(note, { status: "done", visible: true }, 5)).toEqual({ kind: "reply" });
    expect(followUpOf(note, { status: "failed", visible: false }, 5)).toBeNull();
    expect(followUpOf({ ...note, news: "report" }, { status: "done", visible: true }, 10)).toBeNull();
    expect(followUpOf(undefined, { status: "done", visible: true }, 5)).toBeNull();
  });

  it("the route is kept across a restart and runs out after three days", () => {
    const b = book();
    b.make().link("w1", "request", "caller", "asked");
    const again = b.make();
    expect(again.relay("w1", "note")).toMatchObject({ caller: "caller", asked: "asked", news: "note" });
    b.clock.set(1_000 + CALL_IN_WORK_MS);
    expect(again.relay("w1", "report")).toBeUndefined();
    expect(b.make().relay("w1", "report")).toBeUndefined();
  });

  it("consumes every worker route for the request and ignores a queued result after reopening", () => {
    const b = book();
    const first = b.make();
    first.link("w1", "request", "caller", "asked");
    first.link("w2", "request", "caller", "asked");
    const restarted = b.make();
    const a = restarted.relay("w1", "report")!;
    const queued = restarted.relay("w2", "report")!;
    expect(restarted.followUp(a, { status: "stopped", visible: false })).toEqual({ kind: "noReply", why: "its turn was stopped" });
    expect(restarted.followUp(a, { status: "done", visible: true })).toBeNull();
    expect(restarted.followUp(queued, { status: "done", visible: true })).toBeNull();
    const opened = b.make();
    expect(opened.relay("w1", "report")).toBeUndefined();
    expect(opened.relay("w2", "report")).toBeUndefined();

    opened.link("w1", "next-request", "caller", "new question");
    expect(opened.followUp(a, { status: "done", visible: true })).toBeNull();
    expect(opened.followUp(opened.relay("w1", "report")!, { status: "done", visible: true })).toEqual({ kind: "reply" });
  });

  it("does not revive an older saved route with no one-time request identity", () => {
    const b = book(1_000, { w1: { caller: "caller", asked: "asked", until: 2_000 } });
    expect(b.make().relay("w1", "report")).toBeUndefined();
  });
});
