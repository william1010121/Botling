// The in-app browser after the app page reloads (⌘R): the new document says `hello` with no pane open, so the old
// page must leave the screen (BrowserPane never ran its clean-up).
import { expect, it, vi } from "vitest";
import { createBrowserHost } from "../../src/main/browser-host";
import { foreign } from "../helpers/typed-fakes";

const views = vi.hoisted(() => [] as { visible: boolean; bounds: unknown; webContents: { emit(name: string): void; executeJavaScriptInIsolatedWorld: (...args: unknown[]) => Promise<void> } }[]);
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class Contents extends EventEmitter {
    debugger = Object.assign(new EventEmitter(), { isAttached: () => false, attach() {}, detach() {}, sendCommand: async () => ({}) });
    navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    setWindowOpenHandler() {} isDestroyed() { return false; } close() {} loadURL = async () => {};
    executeJavaScriptInIsolatedWorld = vi.fn(async () => {});
  }
  class View {
    webContents = new Contents(); visible = false; bounds: unknown = null;
    constructor() { views.push(this); }
    setBackgroundColor() {} setBounds(value: unknown) { this.bounds = value; } setVisible(value: boolean) { this.visible = value; }
  }
  const session = { setUserAgent() {}, webRequest: { onBeforeSendHeaders() {}, onHeadersReceived() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
  return { WebContentsView: View, session: { fromPartition: () => session }, app: { userAgentFallback: "test", getPreferredSystemLanguages: () => ["en"] },
    BrowserWindow: class {}, Menu: {}, clipboard: {}, dialog: {}, shell: {} };
});

it("takes the page off the screen when the app page says hello again, and shows it at the next layout", () => {
  Object.assign(process, { getSystemVersion: () => "15.0.0" });
  const owner = Object.assign({ on() {}, once() {}, removeListener() {}, isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    contentView: { children: [], addChildView() {}, removeChildView() {} } },
    { webContents: { send() {}, isDestroyed: () => false, getZoomFactor: () => 1 } });
  const host = createBrowserHost(foreign<Parameters<typeof createBrowserHost>[0]>(owner), { note() {} });
  host.open("bot-a", "https://example.com/");
  const layout = { type: "layout", botId: "bot-a", bounds: { x: 600, y: 90, width: 500, height: 700 } } as const;
  host.receive(layout);
  expect(views[0]!.visible).toBe(true);
  // A video went full screen: the page fills the window, and leaves that with the reload.
  views[0]!.webContents.emit("enter-html-full-screen");
  host.receive({ type: "hello" });
  expect(views[0]!.webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledExactlyOnceWith(expect.any(Number), [{ code: "document.exitFullscreen()" }], true);
  expect(views[0]!.visible).toBe(false);
  expect(host.tabs.state("bot-a").tabs).toHaveLength(1);
  host.receive(layout);
  expect(views[0]!.visible).toBe(true);
  expect(views[0]!.bounds).toEqual(layout.bounds);
});
