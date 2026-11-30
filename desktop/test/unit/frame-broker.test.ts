// @vitest-environment jsdom
// The frame broker (plan M2): one RPC for every sandboxed plugin frame. Who a frame is comes from
// the frame (`event.source`), never from the message; a frame calls only its own plugin and runs only
// its own commands; a message from a frame nobody registered, from a page with an origin, or that names
// a plugin is refused.
import { afterEach, describe, expect, it, vi } from "vitest";
import { FrameBroker, registerPluginFrame, type PluginFrameHost } from "../../src/renderer/frame-broker";

function frame() {
  const element = document.createElement("iframe");
  document.body.append(element);
  const posted: unknown[] = [];
  element.contentWindow!.postMessage = ((message: unknown) => { posted.push(message); }) as Window["postMessage"];
  return { element, posted };
}

function send(from: HTMLIFrameElement | Window | null, data: unknown, origin = "null") {
  const source = from instanceof HTMLIFrameElement ? from.contentWindow : from;
  window.dispatchEvent(new MessageEvent("message", { data, origin, source: source as MessageEventSource | null }));
}

function host(): PluginFrameHost & { calls: unknown[][]; commands: unknown[][]; builtins: unknown[][] } {
  const calls: unknown[][] = [];
  const commands: unknown[][] = [];
  const builtins: unknown[][] = [];
  return {
    calls, commands, builtins,
    call: async (plugin, method, params) => { calls.push([plugin, method, params]); return `${plugin}:${method}`; },
    command: async (plugin, id, args) => { commands.push(args?.length ? [plugin, id, args] : [plugin, id]); return null; },
    builtin: (plugin, command) => { builtins.push([plugin, command]); },
  };
}

// CS-08: fixed delay kept — a zero-delay macrotask turn that drains pending microtasks/promise chains, not a time wait; callers assert the resulting state right after.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const brokers: FrameBroker[] = [];
function broker(options?: ConstructorParameters<typeof FrameBroker>[1]) {
  const made = new FrameBroker(window, options);
  brokers.push(made);
  return made;
}

afterEach(() => {
  for (const made of brokers.splice(0)) made.dispose();
  document.body.innerHTML = "";
});

describe("the frame broker", () => {
  it("a frame's call goes to its own plugin, and only it gets the answer", async () => {
    const frames = broker();
    const rpc = host();
    const charts = frame();
    const notes = frame();
    registerPluginFrame(frames, rpc, { frame: charts.element, plugin: "charts" });
    registerPluginFrame(frames, rpc, { frame: notes.element, plugin: "notes" });
    send(notes.element, { ccb: "call", id: 7, method: "count", params: { n: 2 } });
    await settle();
    expect(rpc.calls).toEqual([["notes", "count", { n: 2 }]]);
    expect(notes.posted).toEqual([{ ccb: "reply", id: 7, ok: true, value: "notes:count" }]);
    expect(charts.posted).toEqual([]);
  });

  it("a message that names another plugin is refused, not obeyed", async () => {
    const frames = broker();
    const rpc = host();
    const charts = frame();
    registerPluginFrame(frames, rpc, { frame: charts.element, plugin: "charts" });
    send(charts.element, { ccb: "call", id: 1, method: "secret", params: null, plugin: "bank" });
    await settle();
    expect(rpc.calls).toEqual([]);
    expect(frames.refusals.map((refusal) => refusal.reason)).toEqual(["a message that is not a valid ccb call (call)"]);
  });

  it("a frame nobody registered, or one with an origin of its own, is not heard", async () => {
    const frames = broker();
    const rpc = host();
    const charts = frame();
    const stranger = frame();
    registerPluginFrame(frames, rpc, { frame: charts.element, plugin: "charts" });
    send(stranger.element, { ccb: "call", id: 1, method: "count" });
    send(charts.element, { ccb: "call", id: 2, method: "count" }, "https://evil.example");
    await settle();
    expect(rpc.calls).toEqual([]);
    expect(frames.refusals.map((refusal) => refusal.reason)).toEqual([
      "a message from a frame that is not a registered frame",
      "a frame with origin https://evil.example (expected an opaque, sandboxed origin)",
    ]);
  });

  it("strangers can be left to someone else (the app page's chat frame)", () => {
    const frames = broker({ ignore: () => true });
    send(frame().element, { ccb: "call", id: 1, method: "count" });
    send(window, { ccb: "call", id: 1, method: "count" });
    expect(frames.refusals).toEqual([]);
  });

  it("a frame runs only its own plugin's commands", async () => {
    const frames = broker();
    const rpc = host();
    const charts = frame();
    registerPluginFrame(frames, rpc, { frame: charts.element, plugin: "charts" });
    send(charts.element, { ccb: "command", id: "charts.refresh" });
    send(charts.element, { ccb: "command", id: "bank.transfer" });
    await settle();
    expect(rpc.commands).toEqual([["charts", "charts.refresh"]]);
    expect(frames.refusals.map((refusal) => refusal.reason)).toEqual(['a command of another plugin ("bank.transfer")']);
  });

  it("notices and failures go to the page; a refused call is answered", async () => {
    const frames = broker();
    const onNotice = vi.fn();
    const onError = vi.fn();
    const rpc: PluginFrameHost = { call: async () => { throw new Error('Plugin "charts" does not handle "nope".'); }, command: async () => null };
    const charts = frame();
    registerPluginFrame(frames, rpc, { frame: charts.element, plugin: "charts", onNotice, onError });
    send(charts.element, { ccb: "notify", text: "Saved" });
    send(charts.element, { ccb: "error", message: "boom" });
    send(charts.element, { ccb: "call", id: 3, method: "nope" });
    await settle();
    expect(onNotice).toHaveBeenCalledWith("Saved");
    expect(onError).toHaveBeenCalledWith("boom");
    expect(charts.posted).toEqual([{ ccb: "reply", id: 3, ok: false, value: 'Plugin "charts" does not handle "nope".' }]);
  });

  it("paces each frame: 20 at once, then it is told to wait", async () => {
    const frames = broker();
    const rpc = host();
    const charts = frame();
    registerPluginFrame(frames, rpc, { frame: charts.element, plugin: "charts" });
    for (let id = 1; id <= 21; id++) send(charts.element, { ccb: "call", id, method: "count" });
    await settle();
    expect(rpc.calls).toHaveLength(20);
    expect(charts.posted).toContainEqual({ ccb: "reply", id: 21, ok: false, value: "Too many calls; wait a moment." });
  });

  it("hears a bottom panel's ask to be shown or hidden, its ready, and a key it did not use; only with those listeners", async () => {
    const frames = broker();
    const rpc = host();
    const panel = frame();
    const ready = vi.fn(), shown = vi.fn(), keys = vi.fn();
    registerPluginFrame(frames, rpc, { frame: panel.element, plugin: "botling.terminal", onReady: ready, onPanel: shown, onKey: keys });
    send(panel.element, { ccb: "ready" });
    send(panel.element, { ccb: "panel", visible: false });
    const key = { ccb: "key", key: "j", code: "KeyJ", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    send(panel.element, key);
    send(panel.element, { ccb: "panel", visible: "yes" });
    await settle();
    expect(ready).toHaveBeenCalledTimes(1);
    expect(shown).toHaveBeenCalledExactlyOnceWith(false);
    expect(keys).toHaveBeenCalledExactlyOnceWith({ ccb: "key", key: "j", code: "KeyJ", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
    expect(frames.refusals.map((entry) => entry.reason)).toEqual([expect.stringContaining("not a valid ccb call")]);
    // A plain frame that sends them is not refused, and nothing happens.
    const plain = frame();
    registerPluginFrame(frames, rpc, { frame: plain.element, plugin: "charts" });
    send(plain.element, { ccb: "panel", visible: true });
    await settle();
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it("a frame registered with a higher rate (a terminal's keys) may call more than 20 times at once", async () => {
    const frames = broker();
    const rpc = host();
    const streaming = frame(), plain = frame();
    registerPluginFrame(frames, rpc, { frame: streaming.element, plugin: "botling.terminal", rate: { burst: 400, perSecond: 400 } });
    registerPluginFrame(frames, rpc, { frame: plain.element, plugin: "charts" });
    for (let id = 1; id <= 100; id++) { send(streaming.element, { ccb: "call", id, method: "terminal" }); send(plain.element, { ccb: "call", id, method: "count" }); }
    await settle();
    expect(rpc.calls.filter(([plugin]) => plugin === "botling.terminal")).toHaveLength(100);
    expect(rpc.calls.filter(([plugin]) => plugin === "charts")).toHaveLength(20);
  });

  it("a frame taken away is not heard any more", async () => {
    const frames = broker();
    const rpc = host();
    const charts = frame();
    const unregister = registerPluginFrame(frames, rpc, { frame: charts.element, plugin: "charts" });
    unregister();
    send(charts.element, { ccb: "call", id: 1, method: "count" });
    await settle();
    expect(rpc.calls).toEqual([]);
  });
});

describe("ccb.host.status() (hostStatus)", () => {
  it("answers with the state of the frame's own plugin, and the frame cannot name another", async () => {
    const asked: string[] = [];
    const rpc: PluginFrameHost = { call: async () => null, command: async () => null, hostStatus: async (plugin) => { asked.push(plugin); return plugin === "duel" ? "held" : "running"; } };
    const frames = broker();
    const duel = frame();
    registerPluginFrame(frames, rpc, { frame: duel.element, plugin: "duel" });
    send(duel.element, { ccb: "hostStatus", id: 7 });
    send(duel.element, { ccb: "hostStatus", id: 8, plugin: "other" });
    await settle();
    expect(asked).toEqual(["duel"]);
    expect(duel.posted).toEqual([{ ccb: "reply", id: 7, ok: true, value: "held" }]);
    expect(frames.refusals).toHaveLength(1);
  });

  it("a page that does not answer it says so; a failure is the reply; it is paced like any call", async () => {
    const frames = broker();
    const bare = frame();
    registerPluginFrame(frames, { call: async () => null, command: async () => null }, { frame: bare.element, plugin: "duel" });
    send(bare.element, { ccb: "hostStatus", id: 1 });
    await settle();
    expect(bare.posted).toEqual([{ ccb: "reply", id: 1, ok: false, value: "This page does not answer ccb.host.status." }]);
    const broken = frame();
    registerPluginFrame(frames, { call: async () => null, command: async () => null, hostStatus: async () => { throw new Error("list failed"); } }, { frame: broken.element, plugin: "duel" });
    send(broken.element, { ccb: "hostStatus", id: 2 });
    await settle();
    expect(broken.posted).toEqual([{ ccb: "reply", id: 2, ok: false, value: "list failed" }]);
    const busy = frame();
    registerPluginFrame(frames, { call: async () => null, command: async () => null, hostStatus: async () => "running" }, { frame: busy.element, plugin: "duel" });
    for (let id = 1; id <= 21; id++) send(busy.element, { ccb: "hostStatus", id });
    await settle();
    expect(busy.posted).toContainEqual({ ccb: "reply", id: 21, ok: false, value: "Too many calls; wait a moment." });
  });
});

describe("Botling's own commands from a plugin frame (plan W2)", () => {
  it("openChat and openResult go to the page, with what they need; another id or wrong arguments are refused", async () => {
    const frames = broker();
    const rpc = host();
    const board = frame();
    registerPluginFrame(frames, rpc, { frame: board.element, plugin: "board" });
    send(board.element, { ccb: "command", id: "botling.openChat", args: ["B1"] });
    send(board.element, { ccb: "command", id: "botling.openResult", args: ["B1", "https://example.com/r"] });
    send(board.element, { ccb: "command", id: "botling.openResult", args: ["B1"] });
    send(board.element, { ccb: "command", id: "botling.settings" });
    send(board.element, { ccb: "command", id: "board.refresh", args: ["fast"] });
    await settle();
    expect(rpc.builtins).toEqual([["board", { id: "botling.openChat", botId: "B1" }], ["board", { id: "botling.openResult", botId: "B1", url: "https://example.com/r" }]]);
    expect(rpc.commands).toEqual([["board", "board.refresh", ["fast"]]]);
    expect(frames.refusals.map((refusal) => refusal.reason)).toEqual(['Botling\'s command "botling.openResult" with the wrong arguments', 'a command of another plugin ("botling.settings")']);
  });

  it("openFile(botId, absolutePath) goes to the page; a relative path or one argument is refused", async () => {
    const frames = broker();
    const rpc = host();
    const duel = frame();
    registerPluginFrame(frames, rpc, { frame: duel.element, plugin: "duel" });
    send(duel.element, { ccb: "command", id: "botling.openFile", args: ["B1", "/p/.bot/artifacts/duel/result.html"] });
    send(duel.element, { ccb: "command", id: "botling.openFile", args: ["B1", "result.html"] });
    send(duel.element, { ccb: "command", id: "botling.openFile", args: ["B1"] });
    await settle();
    expect(rpc.builtins).toEqual([["duel", { id: "botling.openFile", botId: "B1", path: "/p/.bot/artifacts/duel/result.html" }]]);
    expect(frames.refusals).toHaveLength(2);
  });

  it("openChat with a message id goes to the page with it (the chat at that line)", async () => {
    const frames = broker();
    const rpc = host();
    const board = frame();
    registerPluginFrame(frames, rpc, { frame: board.element, plugin: "board" });
    send(board.element, { ccb: "command", id: "botling.openChat", args: ["B1", "M7"] });
    send(board.element, { ccb: "command", id: "botling.openChat", args: ["B1", "M7", "x"] });
    await settle();
    expect(rpc.builtins).toEqual([["board", { id: "botling.openChat", botId: "B1", messageId: "M7" }]]);
    expect(frames.refusals.map((refusal) => refusal.reason)).toEqual(['Botling\'s command "botling.openChat" with the wrong arguments']);
  });

  it("a page that runs none refuses them", async () => {
    const frames = broker();
    const { builtin: _, ...rpc } = host();
    const board = frame();
    registerPluginFrame(frames, rpc, { frame: board.element, plugin: "board" });
    send(board.element, { ccb: "command", id: "botling.openChat", args: ["B1"] });
    await settle();
    expect(frames.refusals.map((refusal) => refusal.reason)).toEqual(['Botling\'s command "botling.openChat" (this page runs none)']);
  });
});
