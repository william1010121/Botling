import { describe, expect, it, vi } from "vitest";
import { WorkspaceStore } from "../../src/renderer/store";
import { EventEnvelope as EventEnvelopeSchema, type BotView, type EventEnvelope, type MessageView, type PluginsView, type ResultOf } from "../../src/contract";

const botA: BotView = { id: "A", name: "A", role: "main", avatar: "circle", folder: "/a", phase: "awake", working: true, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const botB: BotView = { ...botA, id: "B", name: "B", role: "bot", working: false };
const reply: MessageView = { id: "m1", role: "bot", text: "", time: "t", turnId: "t1", state: "streaming" };
const snap = (epoch: string, seq: number, text = "", botId = "A"): ResultOf<"chat.snapshot"> => ({
  epoch, seq, bots: [botA, botB], imported: null, components: {}, plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
  chat: { botId, messages: [{ ...reply, text }], running: { turnId: "t1", messageId: "m1" }, live: [], runs: [], heads: null },
});
const delta = (epoch: string, seq: number, text: string, botId = "A"): EventEnvelope =>
  ({ v: 10, epoch, seq, event: { type: "turn.delta", botId, turnId: "t1", messageId: "m1", text } });

describe("WorkspaceStore", () => {
  it("publishes the selected rail bot before the next chat is available", async () => {
    let finish!: (value: ResultOf<"chat.snapshot">) => void;
    const store = new WorkspaceStore((id) => id ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(snap("e1", 1)));
    await store.resync();
    const seen = vi.fn(() => [store.selected, store.getView().chat?.botId, store.getView()]);
    store.subscribe(seen);
    const oldView = store.getView();
    const result = store.select("B");
    expect(seen.mock.results[0]?.value?.slice(0, 2)).toEqual(["B", "A"]);
    expect(store.getView()).not.toBe(oldView);
    finish(snap("e1", 1, "", "B"));
    await result;
  });

  it("applies events in order after a snapshot, and only the shown bot's chat events", async () => {
    const store = new WorkspaceStore(async () => snap("e1", 5));
    await store.resync();
    store.receive(delta("e1", 5, "old")); // Already in the snapshot: ignored.
    store.receive(delta("e1", 6, "Hel"));
    store.receive(delta("e1", 7, "lo"));
    store.receive(delta("e1", 8, "!!", "B")); // Another bot's chat: not this one's.
    store.receive({ v: 10, epoch: "e1", seq: 9, event: { type: "bot.updated", bot: { ...botB, approvals: 2 } } });
    expect(store.getView().chat!.messages[0]!.text).toBe("Hello");
    expect(store.getView().bots.find((bot) => bot.id === "B")!.approvals).toBe(2);
  });

  it("re-syncs on a gap or a new epoch instead of guessing", async () => {
    const snapshot = vi.fn(async () => snap("e1", 1));
    const store = new WorkspaceStore(snapshot);
    await store.resync();
    store.receive(delta("e1", 3, "skipped one"));
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2));
    store.receive(delta("e2", 1, "core restarted"));
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(3));
    expect(store.getView().chat!.messages[0]!.text).toBe("");
  });

  it("buffers events that arrive during a snapshot and replays the newer ones", async () => {
    let release!: () => void;
    const store = new WorkspaceStore(() => new Promise((resolve) => { release = () => resolve(snap("e1", 2, "ab")); }));
    const syncing = store.resync();
    store.receive(delta("e1", 2, "b")); // Covered by the snapshot.
    store.receive(delta("e1", 3, "c"));
    release();
    await syncing;
    expect(store.getView().chat!.messages[0]!.text).toBe("abc");
  });

  it("selecting a bot fetches its chat; steps and the end of the turn apply", async () => {
    const snapshot = vi.fn(async (botId?: string) => snap("e1", 1, "", botId ?? "A"));
    const store = new WorkspaceStore(snapshot);
    await store.resync();
    await store.select("B");
    expect(snapshot).toHaveBeenLastCalledWith("B", undefined, expect.any(String));
    expect(store.getView().chat!.botId).toBe("B");
    const step = { id: "s1", kind: "tool" as const, tool: "Bash", title: "Run ls", detail: "ls", output: null, failed: false, done: false };
    store.receive({ v: 10, epoch: "e1", seq: 2, event: { type: "turn.steps", botId: "B", turnId: "t1", messageId: "m1", steps: [step] } });
    expect(store.getView().chat!.live).toEqual([step]);
    store.receive({ v: 10, epoch: "e1", seq: 3, event: { type: "turn.finished", botId: "B", turnId: "t1", messageId: "m1", status: "stopped", text: "so far" } });
    expect(store.getView().chat).toMatchObject({ running: null, live: [], messages: [{ text: "so far", state: "stopped" }] });
  });
});


describe("selected chat subscriptions", () => {
  it("keeps selected-bot worker progress in the sidebar without rebuilding chat history", async () => {
    const store = new WorkspaceStore(async () => snap("e1", 1));
    await store.resync();
    const changed = vi.fn(), sidebar = vi.fn();
    store.subscribeChat(changed); store.subscribe(sidebar);
    const first = store.getChatView();
    for (let i = 0; i < 20; i++) {
      store.receive({ v: 10, epoch: "e1", seq: i + 2, event: { type: "bot.updated", bot: {
        ...botA, heads: [...botA.heads], unread: i,
        lastActivity: new Date(i * 1000).toISOString(),
        subagentRows: [{ id: "worker", title: `Step ${i}`, status: "running", head: "codex", startedAt: 0, endedAt: null, unsettledAt: null, settled: false, prompt: "work" }],
      } } });
    }
    expect(sidebar).toHaveBeenCalledTimes(20);
    expect(store.getView().bots[0].subagentRows[0].title).toBe("Step 19");
    expect(changed).not.toHaveBeenCalled();
    expect(store.getChatView()).toBe(first);
    store.receive(delta("e1", 22, "new token"));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(store.getChatView().chat!.messages[0].text).toBe("new token");
  });

  it.each([
    { name: "Renamed" }, { avatar: "square" }, { approvals: 1 }, { subagents: 1 },
    { guest: "B" }, { heads: ["codex"] }, { components: ["report"] }, { members: ["B"] },
    { codexRetry: { attempt: 1, max: 5, reason: "rateLimited", retryAt: null } },
  ] as Partial<BotView>[])("still delivers selected chat metadata %j", async (change) => {
    const store = new WorkspaceStore(async () => snap("e1", 1));
    await store.resync();
    const changed = vi.fn(); store.subscribeChat(changed);
    store.receive({ v: 10, epoch: "e1", seq: 2, event: { type: "bot.updated", bot: { ...botA, ...change } } });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(store.getChatView().bots[0]).toMatchObject(change);
  });

  it("ignores other bots' activity while keeping the sidebar current and mention metadata fresh", async () => {
    const store = new WorkspaceStore(async () => snap("e1", 1));
    await store.resync();
    const changed = vi.fn(), sidebar = vi.fn();
    store.subscribeChat(changed); store.subscribe(sidebar);
    const first = store.getChatView();
    store.receive({ v: 10, epoch: "e1", seq: 2, event: { type: "bot.updated", bot: { ...botB, unread: 2, working: true } } });
    store.receive(delta("e1", 3, "background", "B"));
    expect(changed).not.toHaveBeenCalled();
    expect(store.getChatView()).toBe(first);
    expect(store.getView().bots[1].unread).toBe(2);
    expect(sidebar).toHaveBeenCalledTimes(1);
    store.receive({ v: 10, epoch: "e1", seq: 4, event: { type: "bot.updated", bot: { ...botB, name: "New name" } } });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(store.getChatView().bots[1].name).toBe("New name");
    store.receive(delta("e1", 5, "visible"));
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("keeps library identity/version for equivalent snapshots and invalidates changed templates or flags", async () => {
    const components = { demo: { template: "<p>one</p>", version: 1, updated: false, working: false, hasPrevious: false, sizes: ["2x2"], icon: null, title: null } };
    const store = new WorkspaceStore(async () => ({ ...snap("e1", 1), components: structuredClone(components) }));
    await store.resync();
    const first = store.getChatView();
    await store.resync();
    expect(store.getChatView().libraryVersion).toBe(first.libraryVersion);
    expect(store.getChatView().components).toBe(first.components);
    expect(store.getChatView().resyncs).toBe(first.resyncs + 1);
    store.receive({ v: 10, epoch: "e1", seq: 2, event: { type: "components.updated", components: { demo: { ...components.demo, template: "<p>two</p>", version: 2 } } } });
    expect(store.getChatView().libraryVersion).toBe(first.libraryVersion + 1);
    store.receive({ v: 10, epoch: "e1", seq: 3, event: { type: "components.updated", components: { demo: { ...components.demo, working: true } } } });
    expect(store.getChatView().libraryVersion).toBe(first.libraryVersion + 2);
  });
});


describe("a partial components.updated", () => {
  const info = (template: string) => ({ template, version: 1, updated: false, sizes: ["s"], icon: null, title: null });
  const start = async () => {
    const store = new WorkspaceStore(async () => ({ ...snap("e1", 1), components: { big: info("<big/>"), small: info("<small/>") } }));
    await store.resync();
    return store;
  };

  it("updates the components it names and keeps the ones it left out", async () => {
    const store = await start();
    store.receive({ v: 10, epoch: "e1", seq: 2, event: { type: "components.updated", partial: true, components: { small: info("<small2/>"), extra: info("<x/>") } } });
    const shown = store.getView().components;
    expect(Object.keys(shown).sort()).toEqual(["big", "extra", "small"]);
    expect(shown.big.template).toBe("<big/>");
    expect(shown.small.template).toBe("<small2/>");
  });

  it("a whole list (no partial) replaces them, as before", async () => {
    const store = await start();
    store.receive({ v: 10, epoch: "e1", seq: 2, event: { type: "components.updated", components: { small: info("<small2/>") } } });
    expect(Object.keys(store.getView().components)).toEqual(["small"]);
  });

  it("a snapshot after it brings the whole list back", async () => {
    let call = 0;
    const store = new WorkspaceStore(async (): Promise<ResultOf<"chat.snapshot">> => (call++ === 0 ? { ...snap("e1", 1), components: { big: info("<big/>"), small: info("<small/>") } } : { ...snap("e1", 3), components: { small: info("<small3/>") } }));
    await store.resync();
    store.receive({ v: 10, epoch: "e1", seq: 2, event: { type: "components.updated", partial: true, components: { small: info("<small2/>") } } });
    expect(Object.keys(store.getView().components).sort()).toEqual(["big", "small"]);
    await store.resync();
    expect(Object.keys(store.getView().components)).toEqual(["small"]);
  });

  it("the contract accepts partial: true only", () => {
    const envelope = (partial: unknown) => ({ v: 10, epoch: "e1", seq: 1, event: { type: "components.updated", components: {}, partial } });
    expect(EventEnvelopeSchema.safeParse(envelope(true)).success).toBe(true);
    expect(EventEnvelopeSchema.safeParse(envelope(false)).success).toBe(false);
    expect(EventEnvelopeSchema.safeParse({ v: 10, epoch: "e1", seq: 1, event: { type: "components.updated", components: {} } }).success).toBe(true);
  });
});

describe("chat selection during an outstanding snapshot", () => {
  it.each(["resolve", "reject"] as const)("opens the latest selection before the old request settles (%s)", async (outcome) => {
    let resolveOld!: (value: ResultOf<"chat.snapshot">) => void;
    let rejectOld!: (error: Error) => void;
    const fetch = vi.fn((id?: string) => id === "B" ? Promise.resolve(snap("e1", 4, "B reply", "B"))
      : new Promise<ResultOf<"chat.snapshot">>((resolve, reject) => { resolveOld = resolve; rejectOld = reject; }));
    const store = new WorkspaceStore(fetch);
    const old = store.select("A").catch(() => {});
    await store.select("B");
    expect(store.getView().chat?.botId).toBe("B");
    store.receive(delta("e1", 5, "!", "B"));
    if (outcome === "resolve") resolveOld(snap("e1", 1, "stale", "A"));
    else rejectOld(new Error("old request failed"));
    await old;
    expect(store.getView().chat?.botId).toBe("B");
    expect(store.getView().chat?.messages[0].text).toBe("B reply!");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps events buffered for the new selection when an obsolete snapshot finishes", async () => {
    const pending: Array<(value: ResultOf<"chat.snapshot">) => void> = [];
    const store = new WorkspaceStore(() => new Promise(resolve => pending.push(resolve)));
    const old = store.select("A");
    const latest = store.select("B");
    expect(pending).toHaveLength(2);
    pending[0](snap("e1", 1));
    await old;
    store.receive(delta("e1", 3, " live", "B"));
    pending[1](snap("e1", 2, "B", "B"));
    await latest;
    expect(store.getView().chat?.messages[0].text).toBe("B live");
  });
});

it("restores the visible rail selection and replays chat events when a switch is refused", async () => {
  const store = new WorkspaceStore(async (id) => {
    if (id === "B") throw new Error("gone");
    return snap("e1", 5, "old");
  });
  await store.resync();
  const picked = store.select("B");
  expect(store.selected).toBe("B");
  store.receive(delta("e1", 6, " + live"));
  await expect(picked).rejects.toThrow("gone");
  expect(store.selected).toBe("A");
  expect(store.getView().chat?.messages[0].text).toBe("old + live");
});

describe("a plugin's panel (ui.openView)", () => {
  const library = (enabled: boolean | null): PluginsView => ({ broken: [], host: { running: false, problem: null }, secretsProblem: null,
    plugins: enabled === null ? [] : [{ name: "x", title: "X", version: "1", description: null, enabled, failure: null, installedFrom: null } as PluginsView["plugins"][number]] });

  it.each(["turned off", "removed"] as const)("closes when its plugin is %s, by the event and by a resync", async (way) => {
    const gone = library(way === "removed" ? null : false), open = { type: "plugins.open" as const, plugin: "x", panel: "p", title: "Panel" };
    let plugins = library(true);
    const store = new WorkspaceStore(async () => ({ ...snap("e1", 1), plugins }));
    await store.resync();
    store.receive({ v: 10, epoch: "e1", seq: 2, event: open });
    store.receive({ v: 10, epoch: "e1", seq: 3, event: { type: "plugins.updated", plugins: library(true) } });
    expect(store.getView().pluginPanel).toBeTruthy();
    store.receive({ v: 10, epoch: "e1", seq: 4, event: { type: "plugins.updated", plugins: gone } });
    expect(store.getView().pluginPanel).toBeNull();
    store.receive({ v: 10, epoch: "e1", seq: 5, event: open });
    plugins = gone;
    await store.resync();
    expect(store.getView().pluginPanel).toBeNull();
  });

  it("stays through a bot switch and a resync, and stays closed once closed", async () => {
    const store = new WorkspaceStore(async (botId?: string) => ({ ...snap("e1", 1, "", botId ?? "A"), plugins: library(true) }));
    await store.resync();
    store.receive({ v: 10, epoch: "e1", seq: 2, event: { type: "plugins.open", plugin: "x", panel: "p", title: "Panel" } });
    const panel = { plugin: "x", panel: "p", title: "Panel" };
    await store.select("B");
    expect(store.getView().pluginPanel).toEqual(panel);
    await store.resync();
    expect(store.getView().pluginPanel).toEqual(panel);
    store.closePluginPanel();
    await store.resync();
    expect(store.getView().pluginPanel ?? null).toBeNull();
  });
});
