// @vitest-environment jsdom
// Verifies that ChatFrame, ShellFrame, and TakeoverPage retry a failed `plugins.web` ask on the next
// chat switch even when WorkspaceStore keeps the same `plugins` reference, and do NOT re-ask on
// subsequent chat switches once `plugins.web` has succeeded.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, type BotView, type PluginsView, type ResultOf, type WebPluginSpecView } from "../../src/contract";
import { settingsView } from "../../src/core/settings";
import { EDITOR_CHANNEL } from "../../src/editor-host-wire";
import { editorBridge } from "../../src/preload/editor-bridge";
import { App } from "../../src/renderer/App";
import { CHAT_ORIGIN } from "../../src/renderer/chat-frame/protocol";
import { Client } from "../../src/renderer/client";
import { TakeoverPage } from "../../src/renderer/TakeoverPage";
import { ShellFrame } from "../../src/renderer/shell/ShellFrame";
import { WorkspaceStore } from "../../src/renderer/store";

const STAMP = { surfaceId: "surface", documentGeneration: "doc-1" };
const SPEC: WebPluginSpecView = { name: "demo", version: "1.0.0", source: "export const ok = 1;", styles: [], settings: {}, commands: [] };

const pluginsView = (): PluginsView => ({
  plugins: [{
    name: "demo", title: "Demo", version: "1.0.0", description: null, enabled: true, failure: null,
    hostState: "none", installedFrom: null, permissions: [], parts: ["web"], settings: [], commands: [], panels: [],
  }],
  broken: [], host: { running: false, problem: null }, secretsProblem: null,
});

function makeClient(shouldFail: () => boolean) {
  let webAsks = 0;
  let respond: (message: unknown) => void = () => {};
  const client = new Client({
    protocol: PROTOCOL_VERSION,
    subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const msg = envelope as { id: string; cmd: { type: string } };
      if (msg.cmd.type === "plugins.web") {
        webAsks += 1;
        const fail = shouldFail();
        queueMicrotask(() => respond(fail
          ? { v: PROTOCOL_VERSION, id: msg.id, ok: false, error: { code: "core_unavailable", message: "offline" } }
          : { v: PROTOCOL_VERSION, id: msg.id, ok: true, result: { specs: [SPEC] } }));
        return;
      }
      queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id: msg.id, ok: true, result: {} }));
    },
  });
  return { client, asks: () => webAsks };
}

afterEach(() => {
  delete (window as { botling?: unknown }).botling;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

describe("plugins.web retry on chat switch after failure", () => {
  it("App (ChatFrame + ShellFrame) retries failed plugins.web on chat switch, then stops asking on later switches", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const send = vi.fn();
    const bridge = editorBridge({ on: (channel, fn) => listeners.set(channel, fn), send }, "shell");
    Object.defineProperty(window, "botling", { value: { editorHost: bridge }, configurable: true });

    const botA: BotView = { id: "main", name: "Main", role: "main", avatar: "square", folder: "/synthetic", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
    const botB: BotView = { ...botA, id: "other", name: "Other", role: "manager" };
    const snapFor = (botId = "main"): ResultOf<"chat.snapshot"> => ({
      epoch: "e1", seq: 1, bots: [botA, botB], imported: null, settings: settingsView({ railCollapsed: true }),
      chat: { botId, messages: [], running: null, live: [], runs: [], heads: null },
      components: {}, plugins: pluginsView(),
    });
    const store = new WorkspaceStore(async (botId) => snapFor(botId ?? "main"));
    await store.resync();
    const initialPluginsRef = store.getView().plugins;

    let failWeb = true;
    const { client, asks } = makeClient(() => failWeb);
    const sentPlugins = () => send.mock.calls.filter(([channel, packet]) => channel === EDITOR_CHANNEL.down && packet.message.botling === "plugins");

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    try {
      await act(async () => { root.render(createElement(App, { client, store })); });
      await act(async () => { listeners.get(EDITOR_CHANNEL.bound)?.({}, STAMP); });
      await act(async () => { await flushMicrotasks(); });

      // Both ShellFrame and ChatFrame tried and failed on initial load.
      const asksAfterFail = asks();
      expect(asksAfterFail).toBeGreaterThanOrEqual(2);
      expect(sentPlugins()).toHaveLength(0);

      // Next chat switch keeps the same `plugins` reference, yet retries the failed plugins.web asks.
      failWeb = false;
      await act(async () => {
        await store.select("other");
        await flushMicrotasks();
      });
      expect(store.getView().plugins).toBe(initialPluginsRef);
      const asksAfterRetry = asks();
      expect(asksAfterRetry).toBe(asksAfterFail + 2);
      expect(sentPlugins()).toHaveLength(1);
      expect(sentPlugins()[0]![1].message.specs).toEqual([SPEC]);

      // Subsequent chat switches must NOT re-ask plugins.web once it succeeded.
      await act(async () => {
        await store.select("main");
        await flushMicrotasks();
      });
      await act(async () => {
        await store.select("other");
        await flushMicrotasks();
      });
      expect(store.getView().plugins).toBe(initialPluginsRef);
      expect(asks()).toBe(asksAfterRetry);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it("ShellFrame retries failed plugins.web on botId change and stays quiet after success", async () => {
    let failWeb = true;
    const { client, asks } = makeClient(() => failWeb);
    const plugins = pluginsView();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    try {
      await act(async () => {
        root.render(createElement(ShellFrame, { legacy: createElement("div"), plugins, client, botId: "main" }));
        await flushMicrotasks();
      });
      expect(asks()).toBe(1);

      failWeb = false;
      await act(async () => {
        root.render(createElement(ShellFrame, { legacy: createElement("div"), plugins, client, botId: "other" }));
        await flushMicrotasks();
      });
      expect(asks()).toBe(2);

      // Once succeeded, another chat switch with the same `plugins` reference must NOT re-ask.
      await act(async () => {
        root.render(createElement(ShellFrame, { legacy: createElement("div"), plugins, client, botId: "main" }));
        await flushMicrotasks();
      });
      expect(asks()).toBe(2);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it("TakeoverPage retries failed plugins.web on botId change and stays quiet after success", async () => {
    let failWeb = true;
    const { client, asks } = makeClient(() => failWeb);
    const plugins = pluginsView();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    try {
      await act(async () => {
        root.render(createElement(TakeoverPage, {
          client, plugin: "demo", view: "main", title: "Demo", botId: "main", wide: false,
          plugins, onError: () => {}, onAsk: () => {},
        }));
      });
      const iframe = host.querySelector("iframe")!;
      const frameWin = iframe.contentWindow!;
      const postMessage = vi.spyOn(frameWin, "postMessage").mockImplementation(() => {});

      await act(async () => {
        window.dispatchEvent(new MessageEvent("message", {
          origin: CHAT_ORIGIN,
          source: frameWin,
          data: { botling: "action", action: { type: "ready" } },
        }));
        await flushMicrotasks();
      });
      expect(asks()).toBe(1);
      expect(postMessage).not.toHaveBeenCalled();

      // Switch botId with same `plugins` ref after failure -> retries and delivers specs.
      failWeb = false;
      await act(async () => {
        root.render(createElement(TakeoverPage, {
          client, plugin: "demo", view: "main", title: "Demo", botId: "other", wide: false,
          plugins, onError: () => {}, onAsk: () => {},
        }));
        await flushMicrotasks();
      });
      expect(asks()).toBe(2);
      expect(postMessage).toHaveBeenCalledWith({ botling: "plugins", specs: [SPEC] }, expect.any(String));

      // Switch botId again with same `plugins` ref after success -> does NOT re-ask.
      await act(async () => {
        root.render(createElement(TakeoverPage, {
          client, plugin: "demo", view: "main", title: "Demo", botId: "main", wide: false,
          plugins, onError: () => {}, onAsk: () => {},
        }));
        await flushMicrotasks();
      });
      expect(asks()).toBe(2);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
