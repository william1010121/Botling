// @vitest-environment jsdom
// `botling.chat` (M7-06a): the in-page built-in plugin that owns `message/context`, `message/preview`, `chat/link`, `composer/plus`,
// `composer/bar` and `chat/header` in the renderer's kernel. The old chat frame still draws them, but its menu lists now come from the
// kernel slots (chat-slot.ts `chatPlugins`, called by ChatFrame) instead of `PluginsView.menus`. The menu lists below are what the code before the
// move put in the posted state, from the kernel-goldens plugins list (Zed's clip and run rows). Slot ids in the kernel
// are still the 2.x ones, so ownership is asked by either name. Q-M7-C5: `approveRoute`.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalSlot, slotName } from "../../../Web/src/plugin-kernel";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type PluginsView, type ResultOf } from "../../src/contract";
import { ChatFrame } from "../../src/renderer/chat-frame/ChatFrame";
import { CHAT_ORIGIN, type FrameMessage, type ShellMessage } from "../../src/renderer/chat-frame/protocol";
import { Client } from "../../src/renderer/client";
import { WorkspaceStore } from "../../src/renderer/store";
import { feBuildManifestFile } from "../../fe-build-manifest.mjs";
import { CHAT_PLUGIN, CHAT_SLOTS } from "../../src/renderer/chat-names";
import { chatPlugins } from "../../src/renderer/chat-slot";
import { chatState } from "../../src/renderer/payload";
import { rendererKernel, SHELL_SURFACE } from "../../src/renderer/renderer-kernel";
import { chatDeclaration } from "../../src/renderer/plugins/chat";
import { FEED_SLOTS, PLUGIN_OWNED_SLOTS } from "../../src/renderer/shell/feed-slots";
import { approveRoute } from "../../src/renderer/shell/approve-route";
import { InPageHost } from "../../src/renderer/shell/inpage-host";
import { parseFeManifest } from "../../src/renderer/shell/inpage-loader";
import { reconcileView } from "../../src/renderer/shell/plugin-feed";
import { desktop } from "../helpers";

// ChatFrame's side effects on the shared chrome are not what these tests look at (workflow-chat-frame.test.ts covers them).
vi.mock("../../src/renderer/ComposerBar", async (original) => ({
  ...await original<typeof import("../../src/renderer/ComposerBar")>(), composerBarMessage: vi.fn(),
}));
vi.mock("../../src/renderer/FloatingChat", async (original) => ({
  ...await original<typeof import("../../src/renderer/FloatingChat")>(), floatChatMessage: vi.fn(), resendFloatChrome: vi.fn(),
}));
vi.mock("../../src/renderer/report-opener", async (original) => ({
  ...await original<typeof import("../../src/renderer/report-opener")>(), setReportOpener: vi.fn(() => () => {}),
}));

const manifest = parseFeManifest(JSON.parse(feBuildManifestFile(desktop).toString("utf8")));
const shipped = manifest.plugins.find((entry) => entry.name === CHAT_PLUGIN)!;
// These hosts run only the chat plugin (the build ships botling.settings too; settings-plugin.test.ts covers that one).
const chatOnly = { plugins: manifest.plugins.filter((entry) => entry.name === CHAT_PLUGIN) };
const expectedMenus = (zh: boolean) => ({
  messageMenu: [{ command: "zed.tools.clip", title: zh ? "剪下" : "Clip it", icon: "scissors", quick: true, alt: "Clip again", hint: zh ? "保留" : "Keeps it" }],
  previewMenu: [{ command: "zed.tools.clip", title: "Clip", icon: "doc", quick: true }],
  linkMenu: [{ command: "zed.tools.run", title: "Read with Zed", when: { ext: ["pdf", "md"] } }],
});
const golden = { none: expectedMenus(false), zh: expectedMenus(true) };
const fixture = (): PluginsView => JSON.parse(readFileSync(join(desktop, "test", "fixtures", "kernel-goldens", "plugins-list.json"), "utf8")) as PluginsView;

const bot: BotView = { id: "B", name: "blog", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const chat = { botId: "B", messages: [], running: null, live: [] };
const posted = (plugins: PluginsView | null, lang: string | null = null) => chatState(bot, chat, new Date(Date.UTC(2026, 10, 16)), null, { plugins, lang }).state;

const hosts: InPageHost[] = [];
function host(options: ConstructorParameters<typeof InPageHost>[0] = {}) {
  const made = new InPageHost({ manifest: chatOnly, log: () => undefined, ...options });
  hosts.push(made);
  return made;
}
/** Waits until the plugin feed has put the view's rows in the kernel (a load takes a few microtasks). */
const settled = () => vi.waitFor(() => { expect(rendererKernel.entries("message/context").length).toBeGreaterThan(0); });
afterEach(async () => {
  for (const one of hosts.splice(0)) await one.stop();
  await vi.waitFor(() => { expect(rendererKernel.state(CHAT_PLUGIN)).toBe("absent"); });
  reconcileView(null);
  vi.restoreAllMocks();
});

const MENUS = ["message/context", "message/preview", "chat/link", "composer/plus"] as const;

describe("the chat plugin as the FE build ships it", () => {
  it("is a folder of the build: the manifest lists botling.chat with its folder's hash and the loader runs it", async () => {
    expect(shipped?.codeHash).toMatch(/^[0-9a-f]{64}$/);
    const one = host();
    const results = await one.start();
    expect(results.find((result) => result.name === CHAT_PLUGIN)).toEqual({ status: "loaded", name: CHAT_PLUGIN, codeHash: shipped.codeHash });
    expect(rendererKernel.state(CHAT_PLUGIN)).toBe("active");
  });

  it("owns the seven slots by either name, and :shell no longer does; the two ownership lists agree", async () => {
    await host().start();
    expect([...CHAT_SLOTS].sort()).toEqual(["chat/header", "chat/link", "composer/bar", "composer/plus", "main/tab", "message/context", "message/preview"]);
    for (const slot of CHAT_SLOTS) {
      expect(rendererKernel.slotOwner(slot), slot).toBe(CHAT_PLUGIN);
      expect(rendererKernel.slotOwner(canonicalSlot(slot)), canonicalSlot(slot)).toBe(CHAT_PLUGIN);
      expect(rendererKernel.declaration(SHELL_SURFACE)?.provides?.slots, slot).not.toContain(canonicalSlot(slot));
      expect(FEED_SLOTS, slot).not.toContain(canonicalSlot(slot));
      expect(PLUGIN_OWNED_SLOTS, slot).toContain(canonicalSlot(slot));
    }
    expect(slotName("menu/chat/link")).toBe("chat/link");
    expect(rendererKernel.declaration(CHAT_PLUGIN)?.provides?.slots?.map(canonicalSlot).sort()).toEqual(CHAT_SLOTS.map(canonicalSlot).sort());
    expect(chatDeclaration.provides?.slots?.map(canonicalSlot).sort()).toEqual(CHAT_SLOTS.map(canonicalSlot).sort());
  });

  it("provides composer.insertQuote itself: there is no `:chat` surface any more (M7-07b)", async () => {
    await host().start();
    expect(rendererKernel.declaration(":chat")).toBeUndefined();
    expect(rendererKernel.declaration(CHAT_PLUGIN)?.provides?.services).toEqual(["composer.insertQuote"]);
    expect(rendererKernel.providerOf("composer.insertQuote")).toBe(CHAT_PLUGIN);
    expect(CHAT_PLUGIN).toBe("botling.chat");
  });
});

describe("the menu lists of the posted state", () => {
  it("equal today's lists, from the kernel slots, in both languages (and the raw view still equals it)", async () => {
    await host().start();
    const view = fixture();
    reconcileView(view);
    await settled();
    for (const [key, lang] of [["none", null], ["zh", "zh-Hant"]] as const) {
      const fromKernel = posted(chatPlugins(view), lang);
      const fromView = posted(view, lang);
      expect({ messageMenu: fromKernel.messageMenu, previewMenu: fromKernel.previewMenu, linkMenu: fromKernel.linkMenu }, key).toEqual(golden[key]);
      expect({ messageMenu: fromView.messageMenu, previewMenu: fromView.previewMenu, linkMenu: fromView.linkMenu }, `${key} view`).toEqual(golden[key]);
      // The whole message the frame gets is the same, not only the three lists.
      expect(JSON.stringify(fromKernel)).toBe(JSON.stringify(fromView));
    }
  });

  it("are the kernel's: a row in the view that the slot does not hold is not drawn; the other menus stay as the view has them", async () => {
    await host().start();
    const view = fixture();
    reconcileView(view);
    await settled();
    const kernelRows = rendererKernel.entries<{ row?: { command: string } }>("message/context").map(({ entry }) => entry.row?.command);
    expect(kernelRows).toEqual(["zed.tools.clip"]);
    const plugins = chatPlugins(view)!;
    expect((plugins.menus ?? []).filter((row) => !(MENUS as readonly string[]).includes(row.menu))).toEqual((view.menus ?? []).filter((row) => !(MENUS as readonly string[]).includes(row.menu)));
    // A row the view has and the slot does not (the view changed, the feed has not caught up yet) is not shown: nothing stale, nothing early.
    const added = { menu: "message/context" as const, command: "late.one", plugin: "late", title: "Late" };
    expect(posted(chatPlugins({ ...view, menus: [...(view.menus ?? []), added] })).messageMenu).toEqual(golden.none.messageMenu);
    // And a row the slot still holds that the view dropped is not shown either.
    const without = { ...view, menus: (view.menus ?? []).filter((row) => row.plugin !== "zed.tools") };
    expect(posted(chatPlugins(without)).messageMenu).toEqual(golden.none.messageMenu.filter((row) => row.command.startsWith("botling.")));
  });

  it("keep the order of the view's array when a plugin is reloaded (the slot puts a reloaded plugin's rows last)", async () => {
    await host().start();
    // The shipped plugins no longer have a message/context row but zed.tools' (the component studio's "Make into component" went), so a
    // second plugin with a row ahead of it in the view's array stands in for the one that is reloaded.
    const base = fixture();
    const first = { menu: "message/context" as const, command: "first.pin", plugin: "first.board", title: "Pin it", quick: true };
    const view: PluginsView = {
      ...base,
      plugins: [...base.plugins, { ...base.plugins.find((plugin) => plugin.name === "zed.tools")!, name: "first.board", commands: [] }],
      menus: [first, ...(base.menus ?? [])],
    };
    reconcileView(view);
    await vi.waitFor(() => { expect(rendererKernel.entries("message/context")).toHaveLength(2); });
    const changed: PluginsView = { ...view, plugins: view.plugins.map((plugin) => (plugin.name === "first.board" ? { ...plugin, version: "9.9.9" } : plugin)) };
    reconcileView(changed);
    await vi.waitFor(() => {
      const order = rendererKernel.entries<{ row?: { plugin: string } }>("message/context").map(({ entry }) => entry.row?.plugin);
      expect(order).toEqual(["zed.tools", "first.board"]);
    });
    expect((posted(chatPlugins(changed)).messageMenu ?? []).map((row) => row.command)).toEqual(["first.pin", "zed.tools.clip"]);
  });

  it("are empty, not stale and not the view's, when the chat plugin was refused; other menus are untouched; a host that never touched it leaves the view as it is", async () => {
    const view = fixture();
    const untouched = host();
    expect(chatPlugins(view, rendererKernel, untouched)).toBe(view);
    const refused = host({ manifest: { plugins: [] } });
    await refused.start([{ name: CHAT_PLUGIN, codeHash: "0".repeat(64) }]);
    expect(refused.unavailable(CHAT_PLUGIN)).toBe(true);
    const plugins = chatPlugins(view, rendererKernel, refused)!;
    const state = posted(plugins);
    expect(state.messageMenu).toEqual([]);
    expect(state.previewMenu).toEqual([]);
    expect(state.linkMenu).toEqual([]);
    expect((plugins.menus ?? []).map((row) => row.menu).sort()).toEqual(["bot/context", "browser/tab", "commandPalette"]);
  });

  it("go when the plugin is unloaded and come back, in the view's order, when it loads again", async () => {
    const one = host();
    await one.start();
    const view = fixture();
    reconcileView(view);
    await settled();
    expect(one.unload(CHAT_PLUGIN)).toBe(true);
    await vi.waitFor(() => { expect(rendererKernel.state(CHAT_PLUGIN)).toBe("absent"); });
    for (const slot of MENUS) expect(rendererKernel.entries(slot), slot).toEqual([]);
    expect(posted(chatPlugins(view, rendererKernel, one)).messageMenu).toEqual([]);
    await one.start();
    await settled();
    expect(posted(chatPlugins(view, rendererKernel, one)).messageMenu).toEqual(golden.none.messageMenu);
  });

  it("are drawn from the slot by ChatFrame, which asks again when a slot changes", async () => {
    // The chat plugin is up but its slots hold nothing yet: the frame's first state has no message menu, though the store's view has one.
    await host().start();
    const view = fixture();
    const frame = await mountChatFrame(view);
    try {
      await act(async () => { frame.deliver({ botling: "action", action: { type: "ready" } }); });
      expect(frame.menus()).toEqual([]);
      // Only the slots change (the store does not): ChatFrame sends the menus the slot now holds, as a delta of the state it sent.
      const before = frame.posted.length;
      await act(async () => { reconcileView(view); await settled(); });
      await vi.waitFor(() => { expect(frame.menus()).toEqual(golden.none.messageMenu); });
      expect(frame.posted.slice(before).map((message) => message.botling)).toContain("stateDelta");
      expect(frame.posted.slice(before).map((message) => message.botling)).not.toContain("state");
    } finally { await frame.unmount(); }
  });
});

/** ChatFrame over a store holding `plugins` for `bot`; `menus()` is the message menu of the last state or delta it posted. */
async function mountChatFrame(plugins: PluginsView) {
  const store = new WorkspaceStore(async (): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "test", seq: 0, bots: [bot], imported: null, components: {}, plugins,
    chat: { botId: bot.id, messages: [], running: null, live: [], runs: [], heads: null },
  }));
  await store.select(bot.id);
  let respond: (message: unknown) => void = () => {};
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id } = RequestEnvelope.parse(envelope);
      queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id, ok: true, result: { specs: [] } }));
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  await act(async () => root.render(createElement(ChatFrame, { client, store, onError() {}, onSent() {}, onAsk() {} })));
  const target = element.querySelector("iframe")!.contentWindow!;
  const posted: ShellMessage[] = [];
  vi.spyOn(target, "postMessage").mockImplementation((message: ShellMessage) => { posted.push(message); });
  const menus = () => {
    for (const message of [...posted].reverse()) {
      if (message.botling === "state") return message.state.messageMenu;
      if (message.botling === "stateDelta" && message.patch.base) return message.patch.base.messageMenu;
    }
    return undefined;
  };
  return {
    posted, menus,
    deliver: (data: FrameMessage) => window.dispatchEvent(new MessageEvent("message", { source: target, origin: CHAT_ORIGIN, data })),
    unmount: async () => { await act(async () => root.unmount()); element.remove(); vi.unstubAllGlobals(); },
  };
}

describe("approve-scope requests once the chat is a plugin (Q-M7-C5)", () => {
  const trusted = { name: CHAT_PLUGIN, codeHash: shipped.codeHash };
  it("goes directly only for a plugin whose name and code hash are both in the FE-build manifest", () => {
    expect(approveRoute(trusted, manifest)).toBe("direct");
  });
  it("goes through the shell's approval sheet for a framed third-party plugin, a changed hash, another plugin's hash, or nothing", () => {
    expect(approveRoute({ name: "acme.chat", codeHash: shipped.codeHash }, manifest)).toBe("sheet");
    expect(approveRoute({ name: CHAT_PLUGIN, codeHash: "f".repeat(64) }, manifest)).toBe("sheet");
    expect(approveRoute({ name: CHAT_PLUGIN, codeHash: shipped.codeHash.toUpperCase() }, manifest)).toBe("sheet");
    expect(approveRoute(null, manifest)).toBe("sheet");
    expect(approveRoute(undefined, manifest)).toBe("sheet");
    expect(approveRoute({ name: "constructor", codeHash: shipped.codeHash }, manifest)).toBe("sheet");
  });
  it("fails closed with an empty or unreadable manifest (what a test or Botling Web 2.x has)", () => {
    expect(approveRoute(trusted, { plugins: [] })).toBe("sheet");
    expect(approveRoute(trusted, parseFeManifest("nonsense"))).toBe("sheet");
    expect(approveRoute(trusted, parseFeManifest(null))).toBe("sheet");
  });
  it("uses the embedded manifest by default (empty in a test: the sheet)", () => {
    expect(approveRoute(trusted)).toBe("sheet");
  });
});
