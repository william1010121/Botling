// @vitest-environment jsdom
// A botlingd left over from an older release (main/old-server.ts): which one the window replaces and when, what counts
// as work, and what the sidebar and Settings say meanwhile. No window, no server process.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { olderVersion, OldServer, oldServerOf, serverWork, type ServerWork } from "../../src/main/old-server";
import { UpdateButton, useUpdate } from "../../src/renderer/UpdateEntry";
import type { Command, OldServiceView } from "../../src/contract";

const IDLE: ServerWork = { bots: 0, workers: 0, commands: 0 };

function setup(server: string | null = "4.0.0", window = "4.0.1") {
  const at = { server, work: IDLE as ServerWork | null, busy: false, fail: null as string | null };
  const stops: string[] = [];
  const old = new OldServer({
    window,
    attached: () => at.server,
    busy: () => at.busy,
    work: async () => at.work,
    stop: async () => { if (at.fail) throw new Error(at.fail); stops.push(at.server!); at.server = null; },
    note: () => {},
  });
  return { at, old, stops };
}

describe("which server is older", () => {
  it("only a strictly older release; equal, newer and unreadable versions are not", () => {
    expect(olderVersion("4.0.0", "4.0.1")).toBe(true);
    expect(olderVersion("3.0.0-m1", "4.0.0")).toBe(true);
    expect(olderVersion("4.0.1-rc.1", "4.0.1")).toBe(true);
    expect(olderVersion("4.0.1", "4.0.1")).toBe(false);
    expect(olderVersion("4.0.2", "4.0.1")).toBe(false);
    expect(olderVersion("4.0.1", "4.0.1-rc.1")).toBe(false);
    expect(olderVersion("", "4.0.1")).toBe(false);
    expect(olderVersion("nightly", "4.0.1")).toBe(false);
    expect(olderVersion("4.0.0", "nightly")).toBe(false);
  });
});

describe("replacing an older botlingd", () => {
  it("nothing at work: at once", async () => {
    const { old, stops } = setup();
    await old.check();
    expect(stops).toEqual(["4.0.0"]);
    expect(old.view()).toBeNull();
  });

  it("never a newer one, one of the same version, or none", async () => {
    for (const server of ["4.0.1", "4.1.0", null]) {
      const { old, stops } = setup(server);
      await old.check();
      await old.restart();
      expect(stops).toEqual([]);
      expect(old.view()).toBeNull();
    }
  });

  it("work under way is not interrupted; once it is done, after two quiet looks, it restarts by itself", async () => {
    const { at, old, stops } = setup();
    at.work = { bots: 1, workers: 2, commands: 1 };
    await old.check();
    await old.check();
    expect(stops).toEqual([]);
    expect(old.view()).toEqual({ version: "4.0.0", work: at.work, auto: true, error: null });
    at.work = IDLE;
    await old.check();
    expect(stops).toEqual([]);
    await old.check();
    expect(stops).toEqual(["4.0.0"]);
  });

  it.each(["bots", "workers", "commands", "updates"] as const)("%s alone holds the restart", async (kind) => {
    const { at, old, stops } = setup();
    at.work = { ...IDLE, [kind]: 1 };
    await old.check();
    await old.check();
    expect(stops).toEqual([]);
  });

  it("a gap between two turns does not count as done", async () => {
    const { at, old, stops } = setup();
    at.work = { ...IDLE, bots: 1 };
    await old.check();
    for (const work of [IDLE, { ...IDLE, bots: 1 }, IDLE]) { at.work = work; await old.check(); }
    expect(stops).toEqual([]);
  });

  it("work that cannot be read is never taken for none", async () => {
    const { at, old, stops } = setup();
    at.work = null;
    await old.check();
    await old.check();
    await old.check();
    expect(stops).toEqual([]);
    expect(old.view()).toEqual({ version: "4.0.0", work: null, auto: true, error: null });
  });

  it("the user's press restarts with work under way", async () => {
    const { at, old, stops } = setup();
    at.work = { ...IDLE, workers: 3 };
    await old.check();
    await old.restart();
    expect(stops).toEqual(["4.0.0"]);
    expect(old.view()).toBeNull();
  });

  it("by itself only once: an older botlingd that comes back waits for the user, so two windows cannot fight", async () => {
    const { at, old, stops } = setup();
    await old.check();
    at.server = "4.0.0";
    await old.check();
    await old.check();
    expect(stops).toEqual(["4.0.0"]);
    expect(old.view()).toMatchObject({ auto: false });
    await old.restart();
    expect(stops).toEqual(["4.0.0", "4.0.0"]);
  });

  it("a stop that fails says why, is not tried again by itself, and the press can try again", async () => {
    const { at, old, stops } = setup();
    at.fail = "did not stop within 60 s";
    await old.check();
    await old.check();
    expect(old.view()).toEqual({ version: "4.0.0", work: IDLE, auto: false, error: "did not stop within 60 s" });
    await expect(old.restart()).rejects.toThrow("did not stop");
    at.fail = null;
    await old.restart();
    expect(stops).toEqual(["4.0.0"]);
  });

  it("says nothing any more once the server attached is not an older one", async () => {
    const { at, old } = setup();
    at.work = { ...IDLE, bots: 1 };
    await old.check();
    expect(old.view()).not.toBeNull();
    at.server = "4.0.1";
    await old.check();
    expect(old.view()).toBeNull();
  });

  it("one look at a time, and a press waits for the look under way: one stop, nothing stale shown", async () => {
    let server: string | null = "4.0.0";
    let looks = 0;
    let answer = (_work: ServerWork) => {};
    const stops: string[] = [];
    const old = new OldServer({
      window: "4.0.1",
      attached: () => server,
      busy: () => false,
      work: () => { looks += 1; return new Promise<ServerWork>((resolve) => { answer = resolve; }); },
      stop: async () => { stops.push(server!); server = null; },
      note: () => {},
    });
    const first = old.check();
    const second = old.check();
    expect(looks).toBe(1);
    const press = old.restart();
    answer(IDLE);
    await Promise.all([first, second, press]);
    expect(stops).toEqual(["4.0.0"]);
    expect(old.view()).toBeNull();
  });

  it("the window's own: asks the server, stops it through the one-install gate, and lets it start again", async () => {
    const events: string[] = [];
    let server: string | null = "4.0.0";
    let busy = true;
    const old = oldServerOf({
      attachedBotlingd: () => server,
      ask: async (cmd) => { events.push(cmd.type); return { bots: [] }; },
      stopServerForInstall: async () => { events.push("stop"); server = null; return () => { events.push("allow"); }; },
    }, { window: "4.0.1", busy: () => busy, install: async (action) => { events.push("gate"); await action(); }, note: (text) => events.push(text) });
    await old.check();
    expect(events).toEqual([]);
    busy = false;
    await old.check();
    expect(events).toEqual(["chat.snapshot", "doctor.view", "gate", "stop", "allow", "botlingd 4.0.0 stopped: this window is 4.0.1"]);
  });

  it("leaves it alone while a release is being installed", async () => {
    const { at, old, stops } = setup();
    at.busy = true;
    await old.check();
    expect(stops).toEqual([]);
    at.busy = false;
    await old.check();
    expect(stops).toEqual(["4.0.0"]);
  });
});

describe("what counts as work", () => {
  const bot = (id: string, over: object = {}) => ({ id, phase: "awake", working: false, subagents: 0, subagentRows: [], ...over });

  it("bots in a turn or writing notes, running workers, and background commands of bots and finished workers", async () => {
    const asked: unknown[] = [];
    const work = await serverWork(async (cmd) => {
      asked.push(cmd);
      if (cmd.type === "chat.snapshot") return { bots: [bot("A", { working: true, subagents: 1, subagentRows: [{ id: "w1", status: "running" }, { id: "w2", status: "completed" }, { id: "w3", status: "completed", wait: {} }] }), bot("B", { phase: "tidying" }), bot("C", { phase: "asleep" })] };
      if (cmd.type === "waits.view" && cmd.botId === "A") return { waits: [
        { id: "task:1", kind: "command", on: { type: "command" } },
        { id: "w1", kind: "worker", on: { type: "command" } },
        { id: "w2", kind: "worker", on: { type: "monitor" } },
        { id: "w3", kind: "worker", on: { type: "check" } },
      ] };
      return { waits: [] };
    }, "4.0.0");
    expect(work).toEqual({ bots: 2, workers: 1, commands: 2 });
    // The sleeping one too: a worker of its own may have left a command running.
    expect(asked).toContainEqual({ type: "waits.view", botId: "C", peek: true });
  });

  it("a command a reported worker left running counts while its bot sleeps", async () => {
    const work = await serverWork(async (cmd) => {
      if (cmd.type === "chat.snapshot") return { bots: [bot("C", { phase: "asleep", subagentRows: [{ id: "w1", status: "completed" }] })] };
      return { waits: [{ id: "w1", kind: "worker", on: { type: "command" } }] };
    }, "4.0.0");
    expect(work).toEqual({ bots: 0, workers: 0, commands: 1 });
  });

  it("a turn the network cut off is at work, waiting or trying again", async () => {
    const work = await serverWork(async (cmd) => cmd.type === "chat.snapshot"
      ? { bots: [bot("A", { connection: "disconnected" }), bot("B", { connection: "retrying" }), bot("C", { connection: null })] }
      : { waits: [] }, "4.0.0");
    expect(work).toEqual({ bots: 2, workers: 0, commands: 0 });
  });

  it("a 3.x server has no waits.view: its chats' running background tasks are counted", async () => {
    const work = await serverWork(async (cmd) => {
      if (cmd.type === "waits.view") throw new Error("an old server drops the link on this");
      if (cmd.type === "chat.snapshot" && !cmd.botId) return { bots: [bot("A")] };
      return { chat: { messages: [{ backgroundTasks: [{ id: "1", kind: "command", status: "running" }, { id: "2", kind: "command", status: "completed" }] }, { backgroundTasks: [{ id: "1", kind: "command", status: "running" }, { id: "3", kind: "monitor", status: "running" }, { id: "4", kind: "wakeup", status: "running" }] }] } };
    }, "3.0.0-m1");
    expect(work).toEqual({ bots: 0, workers: 0, commands: 2 });
  });

  it("a 3.x server: a sleeping bot's chat is not read, a turn the network cut off still counts", async () => {
    const asked: unknown[] = [];
    const work = await serverWork(async (cmd) => {
      asked.push(cmd);
      if (cmd.type === "chat.snapshot" && !cmd.botId) return { bots: [bot("A", { phase: "asleep", connection: "disconnected" })] };
      return { chat: null };
    }, "3.0.0-m1");
    expect(work).toEqual({ bots: 1, workers: 0, commands: 0 });
    expect(asked).toEqual([{ type: "chat.snapshot" }]);
  });

  it("a bot that is starting or handing over is at work; a worker waiting for its job is not held for", async () => {
    const work = await serverWork(async (cmd) => {
      if (cmd.type === "chat.snapshot") return { bots: [bot("A", { phase: "starting", subagentRows: [{ id: "w4", status: "completed", wait: {} }] }), bot("B", { phase: "switching" })] };
      return { waits: cmd.type === "waits.view" && cmd.botId === "A" ? [{ id: "w4", kind: "worker", on: { type: "command" } }] : [] };
    }, "4.0.0");
    expect(work).toEqual({ bots: 2, workers: 0, commands: 0 });
  });

  it.each([
    ["4.0.1's engine updates", "4.0.1", { updates: { codex: { state: "running" }, claude: { state: "running" }, antigravity: { state: "done" } } }, 2],
    ["4.0.0's one Claude Code update", "4.0.0", { claudeUpdate: { state: "running" } }, 1],
    ["an update that is over", "4.0.1", { updates: { codex: { state: "failed" } } }, undefined],
    ["a 3.x server, which is not asked", "3.2.3", { claudeUpdate: { state: "running" } }, undefined],
  ])("engine programs being updated: %s", async (_, version, doctor, updates) => {
    const work = await serverWork(async (cmd) => cmd.type === "chat.snapshot" ? { bots: [] } : doctor, version);
    expect(work).toEqual({ bots: 0, workers: 0, commands: 0, ...(updates ? { updates } : {}) });
  });

  it("no answer is unknown, not idle", async () => {
    expect(await serverWork(async () => { throw new Error("no link"); }, "4.0.0")).toBeNull();
  });
});

describe("the sidebar while an older botlingd waits for its work", () => {
  let root: Root | null = null;
  afterEach(async () => {
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    vi.useRealTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("shows Restart, says what is at work, and Restart now restarts the service", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    let oldService: OldServiceView | null = null;
    const sent: Command[] = [];
    const client = { request: async (cmd: Command) => {
      sent.push(cmd);
      if (cmd.type === "updates.check") return { current: "4.0.1", enabled: true, newer: null, checkedAt: 1, error: null, oldService };
      if (cmd.type === "devInstall.view") return { pending: null, installing: null, workers: 0, turns: 0 };
      if (cmd.type === "updates.restart") { oldService = null; return { restarting: true }; }
      throw new Error(cmd.type);
    } } as never;
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(() => createElement(UpdateButton, { update: useUpdate(client), lang: "en" }))));
    const button = () => host.querySelector<HTMLButtonElement>(".rail-update-button");
    expect(button()).toBeNull();

    // The window's main notices after the first answer: the next look shows it.
    oldService = { version: "4.0.0", work: { bots: 1, workers: 2, commands: 1, updates: 1 }, auto: true, error: null };
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(button()!.textContent).toBe("Restart");
    expect(sent.filter((cmd) => cmd.type === "updates.restart")).toEqual([]);
    await act(async () => button()!.click());
    const dialog = host.querySelector('[role="dialog"]')!;
    for (const line of ["Finish updating to 4.0.1", "still 4.0.0", "1 bot is in a turn", "2 running workers will be interrupted", "1 background command will be stopped", "1 engine update is under way", "restarts by itself"]) {
      expect(dialog.textContent).toContain(line);
    }
    await act(async () => dialog.querySelector<HTMLButtonElement>("button.go")!.click());
    expect(sent.filter((cmd) => cmd.type === "updates.restart")).toEqual([{ type: "updates.restart", service: true }]);
    expect(button()).toBeNull();
  });

  it.each([["replaced", false], ["still there", true]] as const)("after Restart with no look to be had: the old service %s", async (_, fails) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    let restarted = false;
    const client = { request: async (cmd: Command) => {
      if (cmd.type === "devInstall.view") return { pending: null, installing: null, workers: 0, turns: 0 };
      if (cmd.type === "updates.restart") { restarted = true; if (fails) throw new Error("still running"); return { restarting: true }; }
      // The new service is starting: nothing answers yet.
      if (restarted) throw new Error("not attached");
      return { current: "4.0.1", enabled: true, newer: null, checkedAt: 1, error: null, oldService: { version: "4.0.0", work: null, auto: false, error: null } };
    } } as never;
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(() => createElement(UpdateButton, { update: useUpdate(client), lang: "en" }))));
    const button = () => host.querySelector<HTMLButtonElement>(".rail-update-button");
    await act(async () => button()!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[role="dialog"] button.go')!.click());
    expect(button()?.textContent ?? null).toBe(fails ? "Restart" : null);
  });
});
