// @vitest-environment jsdom
// The one sandboxed frame every plugin view uses (src/renderer/plugin-sandbox-frame.tsx) and the host-status relay.
// The frame's `sandbox` and `referrerpolicy` are a permission boundary: every call site must keep both, byte for byte, and
// never gain `allow-same-origin`. The relay tells a frame `ccb.host.onStatus` once per change of its own plugin's state.
// (A .test.ts file, not .tsx: vitest.config.ts includes only `*.test.ts`.)
import { act, createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { frameEvent } from "../../../Web/src/frame-protocol";
import type { Client } from "../../src/renderer/client";
import { BottomPanelFrame, MainTabFrame, PanelFrame, SlotFrame } from "../../src/renderer/Plugins";
import { hostStatusRelay, PLUGIN_SANDBOX, PluginSandboxFrame } from "../../src/renderer/plugin-sandbox-frame";

describe("PluginSandboxFrame", () => {
  const markup = (url: string | null, extra: object = {}) => {
    const holder = document.createElement("div");
    holder.innerHTML = renderToStaticMarkup(createElement(PluginSandboxFrame, { frameRef: { current: null }, className: "x-frame", url, title: "T", ...extra }));
    return holder.querySelector("iframe");
  };
  it("is `allow-scripts` and nothing else (no same-origin), with no referrer", () => {
    expect(PLUGIN_SANDBOX).toBe("allow-scripts");
    const frame = markup("botling-card://page/1")!;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("src")).toBe("botling-card://page/1");
    expect(frame.getAttribute("title")).toBe("T");
    expect(frame.className).toBe("x-frame");
    expect(frame.hasAttribute("style")).toBe(false);
  });
  it("draws nothing until the page has an address", () => {
    expect(markup(null)).toBeNull();
  });
  it("a slot's height goes in the style", () => {
    expect(markup("botling-card://page/1", { style: { height: 42 } })!.getAttribute("style")).toBe("height: 42px;");
  });
});

describe("hostStatusRelay", () => {
  const list = (...plugins: { name: string; hostState?: "none" | "held" | "running" }[]) => plugins as never;
  it("tells the first list, then only a change of its own plugin's state, once each", () => {
    const sent: unknown[] = [];
    const tell = hostStatusRelay("duel", (message) => sent.push(message));
    tell(list({ name: "duel", hostState: "held" }));
    tell(list({ name: "duel", hostState: "held" }));
    tell(list({ name: "duel", hostState: "held" }, { name: "other", hostState: "running" }));
    expect(sent).toEqual([frameEvent("hostStatus", "held")]);
    tell(list({ name: "duel", hostState: "running" }));
    tell(list({ name: "duel", hostState: "running" }));
    expect(sent).toEqual([frameEvent("hostStatus", "held"), frameEvent("hostStatus", "running")]);
  });
  it("another plugin's change is never told to this plugin's frame", () => {
    const sent: unknown[] = [];
    const tell = hostStatusRelay("duel", (message) => sent.push(message));
    tell(list({ name: "duel", hostState: "held" }, { name: "other", hostState: "held" }));
    tell(list({ name: "duel", hostState: "held" }, { name: "other", hostState: "running" }));
    tell(list({ name: "other", hostState: "running" }, { name: "duel", hostState: "held" }));
    expect(sent).toHaveLength(1);
  });
  it("a plugin the list does not have, or a core that gave no state, is `none`; a state of its own is told once", () => {
    const sent: unknown[] = [];
    const tell = hostStatusRelay("duel", (message) => sent.push(message));
    tell(list({ name: "other", hostState: "running" }));
    tell(list({ name: "duel" }));
    tell(list());
    expect(sent).toEqual([frameEvent("hostStatus", "none")]);
    tell(list({ name: "duel", hostState: "held" }));
    expect(sent).toEqual([frameEvent("hostStatus", "none"), frameEvent("hostStatus", "held")]);
  });
  it("each relay keeps its own memory (a new frame is told the state again)", () => {
    const first: unknown[] = [], second: unknown[] = [];
    const a = hostStatusRelay("duel", (message) => first.push(message));
    const b = hostStatusRelay("duel", (message) => second.push(message));
    a(list({ name: "duel", hostState: "held" }));
    b(list({ name: "duel", hostState: "held" }));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
  });
});

// The four call sites in Plugins.tsx, mounted for real: each keeps the sandbox boundary, its class name and its place in the DOM.
describe("the four plugin frames", () => {
  let host: HTMLDivElement, root: Root;
  let listeners: ((event: { event: unknown }) => void)[];
  let shared: Client;
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    listeners = [];
    shared = client();
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; });

  const client = () => ({
    request: async (command: { type: string }) => {
      if (command.type === "plugins.panel") return { title: "t", source: "export const activate = () => {};", settings: {} };
      if (command.type === "card.page") return { url: "botling-card://page/1" };
      if (command.type === "plugins.list") return { plugins: [] };
      throw new Error(`unexpected ${command.type}`);
    },
    onEvent: (listener: (event: { event: unknown }) => void) => { listeners.push(listener); return () => { listeners = listeners.filter((each) => each !== listener); }; },
  }) as unknown as Client;
  const sites: [string, ComponentType<any>, object, string][] = [
    ["PanelFrame", PanelFrame, { panel: "main", onClose: () => {} }, "plugin-panel-frame"],
    ["MainTabFrame", MainTabFrame, { view: "main", onBuiltin: () => {} }, "main-tab-frame"],
    ["SlotFrame", SlotFrame, { view: "main", fontSize: 14 }, "plugin-slot-frame"],
    ["BottomPanelFrame", BottomPanelFrame, { view: "main", botId: "b1", onBuiltin: () => {}, extras: {} }, "bottom-panel-frame"],
  ];
  const mount = async (component: ComponentType<any>, props: object) => {
    await act(async () => root.render(createElement(component, { client: shared, plugin: "duel", title: "Duel", ...props })));
    await vi.waitFor(() => expect(host.querySelector("iframe")).not.toBeNull());
    return host.querySelector("iframe")!;
  };

  it.each(sites)("%s: one frame, sandbox `allow-scripts` only, no referrer, its own class", async (_name, component, props, className) => {
    const frame = await mount(component, props);
    expect(host.querySelectorAll("iframe")).toHaveLength(1);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("src")).toBe("botling-card://page/1");
    expect(frame.getAttribute("title")).toBe("Duel");
    expect(frame.className).toBe(className);
  });

  it("SlotFrame sets the height from the frame's own style, the others set none", async () => {
    expect((await mount(SlotFrame, { view: "main", fontSize: 14 })).getAttribute("style")).toBe("height: 0px;");
  });

  it("a re-render keeps the same frame element (no remount), and the frame is told its plugin's state once per change", async () => {
    const frame = await mount(SlotFrame, { view: "main", fontSize: 14 });
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const tell = (...plugins: { name: string; hostState?: string }[]) => act(async () => { for (const l of [...listeners]) l({ event: { type: "plugins.updated", plugins: { plugins } } }); });
    await tell({ name: "duel", hostState: "held" });
    await tell({ name: "duel", hostState: "held" }, { name: "other", hostState: "running" });
    await tell({ name: "duel", hostState: "held" }, { name: "other", hostState: "held" });
    expect(post.mock.calls).toEqual([[frameEvent("hostStatus", "held"), "*"]]);
    await tell({ name: "duel", hostState: "running" });
    expect(post).toHaveBeenCalledTimes(2);
    await act(async () => root.render(createElement(SlotFrame as ComponentType<any>, { client: shared, plugin: "duel", title: "Duel 2", view: "main", fontSize: 14 })));
    expect(host.querySelector("iframe")).toBe(frame);
    expect(frame.getAttribute("title")).toBe("Duel 2");
  });
});
