// The startup milestones between core.ready and the first drawn snapshot: the app page's two reports, the check main
// makes on them, and the marks the adapter and the post handler add.
import { describe, expect, it, vi } from "vitest";
import { createStartupMarkHandler } from "../../src/main/commands/startup-report";
import { createPostHandler, type PostEvent } from "../../src/main/commands/post";
import { tableOf } from "../../src/main/commands/table";
import { PROTOCOL_VERSION } from "../../src/contract";
import { reportStartup } from "../../src/renderer/startup-report";

const mainFrame = { url: "app://botling/index.html" };
const event = (frame: unknown = mainFrame, id = 7) => ({
  sender: { id, mainFrame, isDestroyed: () => false, send: () => {} }, senderFrame: frame,
}) as never as PostEvent;

describe("botling:startup-mark", () => {
  it("takes the page's two names from the app page only", () => {
    const mark = vi.fn();
    const handle = createStartupMarkHandler({ appContents: new Set([7]), note: () => {}, mark });
    handle(event(), "snapshot.renderer");
    handle(event(), "snapshot.painted");
    handle(event(), "core.ready");
    handle(event(), { toString: () => "snapshot.painted" });
    handle(event({ url: "app://botling/child.html" }), "snapshot.painted");
    handle(event(mainFrame, 8), "snapshot.painted");
    expect(mark.mock.calls).toEqual([["snapshot.renderer"], ["snapshot.painted"]]);
  });
});

it("marks the first snapshot's arrival in main, its answer and its hand-over, in that order", async () => {
  const order: string[] = [];
  const post = createPostHandler({
    appContents: new Set([7]), note: () => {}, commands: tableOf([]), shotMode: false, shotWebSpecs: () => [],
    core: { cancel: () => {}, request: async (_cmd: unknown, id?: string) => ({ v: PROTOCOL_VERSION, id: id!, ok: true as const, result: {} }) } as never,
    milestone: (name) => order.push(name),
  });
  const sent = { ...event(), sender: { id: 7, mainFrame, isDestroyed: () => false, send: () => order.push("send") } } as never as PostEvent;
  post(sent, { v: PROTOCOL_VERSION, id: "r1", cmd: { type: "chat.snapshot" } });
  await new Promise<void>((done) => setImmediate(done));
  expect(order).toEqual(["snapshot.request", "snapshot.first", "send", "snapshot.replied"]);
});

describe("reportStartup", () => {
  it("reports the first answer once, and painted two frames after the store first shows one", async () => {
    const reports: string[] = [];
    const frames: Array<() => void> = [];
    let ready = false;
    const listeners = new Set<() => void>();
    const store = { getView: () => ({ ready }), subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
    const startup = reportStartup(async (id: string) => id, () => store, (name) => reports.push(name), (run) => frames.push(run));
    startup.watch();
    for (const listener of listeners) listener();
    await expect(startup.fetch("a")).resolves.toBe("a");
    await startup.fetch("b");
    expect(reports).toEqual(["snapshot.renderer"]);
    ready = true;
    for (const listener of [...listeners]) listener();
    expect(listeners.size).toBe(0);
    frames.shift()!();
    expect(reports).toEqual(["snapshot.renderer"]);
    frames.shift()!();
    expect(reports).toEqual(["snapshot.renderer", "snapshot.painted"]);
  });
});
