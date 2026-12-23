// @vitest-environment jsdom
// The native chat page keeps what must outlive it (drafts, and the sends not yet confirmed) in localStorage: a restarted
// app or a rebuilt chat view is a new web contents, with an empty sessionStorage.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Composer } from "../../../Web/src/composer";
import type { ChatState } from "../../../Web/src/types";
import type { ShellMessage } from "../../src/renderer/chat-frame/protocol";

const port = vi.hoisted(() => ({ receive: [] as Array<(message: ShellMessage) => void>, sent: [] as any[] }));
vi.mock("../../src/renderer/chat-frame/transport", () => ({
  toShell: (message: unknown) => { port.sent.push(message); return true; },
  fromShell: (receive: (message: ShellMessage) => void) => { port.receive.push(receive); return () => {}; },
  onTransportDisconnect: () => () => {},
  nativeChat: { subscribe: () => () => {} },
  installNativeShellCommands: () => {},
  setShortcutBindings: () => {},
}));
vi.mock("../../../Web/src/main", () => ({}));
vi.mock("../../src/renderer/chat-frame/component-frames", () => ({}));
vi.mock("../../src/renderer/chat-frame/input-focus", () => ({ installInputRecovery: () => () => false }));

const DRAFTS = "botling.chatDrafts.v1";
const state = { botID: "A", placeholder: "Message", pendingFiles: [], replyingTo: null } as unknown as ChatState;
const composers: Composer[] = [];
beforeEach(() => { vi.resetModules(); localStorage.clear(); sessionStorage.clear(); port.sent.length = 0; port.receive.length = 0; });
afterEach(() => { for (const composer of composers.splice(0)) composer.view.destroy(); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

/** A new document of the chat page: its transport and composer, as the drafts kept bring it up. */
async function page(): Promise<Composer> {
  for (const composer of composers.splice(0)) composer.view.destroy();
  document.body.innerHTML = ""; vi.resetModules(); sessionStorage.clear(); port.receive.length = 0;
  await import("../../src/renderer/chat-frame/composer-transport");
  const { keptDrafts, keptDraftStore } = await import("../../src/renderer/chat-frame/draft-keep");
  const { Composer } = await import("../../../Web/src/composer");
  const composer = new Composer(document.body);
  composers.push(composer);
  composer.setDrafts(keptDrafts(keptDraftStore()));
  composer.update(state);
  return composer;
}
const status = () => document.querySelector(".composer-submission-status")!.textContent!;

it("brings a send cut off by a restart back with its warning, until the user says they checked", async () => {
  const first = await page();
  localStorage.setItem(DRAFTS, JSON.stringify({ A: { text: "maybe delivered", cursor: 15 } }));
  first.setText("maybe delivered");
  first.submit();
  expect(port.sent).toHaveLength(1);
  const again = await page();
  expect(again.text).toBe("maybe delivered");
  expect(status()).toContain("Delivery unconfirmed");
  again.submit();
  expect(port.sent).toHaveLength(1);
  document.querySelector<HTMLButtonElement>(".composer-submission-status button")!.click();
  await page();
  expect(status()).toBe("");
});

it("forgets an earlier page's attachment requests, however many piled up", async () => {
  localStorage.setItem("botling.composerDeliveries.v1", JSON.stringify(Array.from({ length: 128 }, (_, i) => ({ requestID: `r${i}`, botID: "A", type: i % 2 ? "pickFiles" : "addFileData", uncertain: true }))));
  const composer = await page();
  composer.setText("still sends");
  composer.submit();
  expect(port.sent).toHaveLength(1);
});

it("the shim keeps a draft where a new web contents still finds it", async () => {
  await import("../../src/renderer/chat-frame/shim");
  (window as any).webkit.messageHandlers.ccb.postMessage({ type: "draft", botID: "A", text: "typed", cursor: 5 });
  expect(JSON.parse(localStorage.getItem(DRAFTS)!)).toEqual({ A: { text: "typed", cursor: 5 } });
});

it("the chat page hands the kept drafts back, and keeps what the composer says as it goes away", async () => {
  localStorage.setItem(DRAFTS, JSON.stringify({ A: { text: "from before", cursor: 4 } }));
  const ccb = { setPlugins: vi.fn(), setDrafts: vi.fn(), draftToKeep: () => ({ text: "last words", cursor: 3 }) };
  vi.stubGlobal("ccb", ccb);
  await import("../../src/renderer/chat-frame/entry");
  expect(ccb.setDrafts).toHaveBeenCalledWith({ A: { text: "from before", cursor: 4 } });
  document.body.innerHTML = '<div class="composer"></div>';
  const { EditorView } = await import("@codemirror/view");
  const view = new EditorView({ parent: document.querySelector(".composer")! });
  document.documentElement.dataset.chat = "A";
  window.dispatchEvent(new Event("pagehide"));
  expect(JSON.parse(localStorage.getItem(DRAFTS)!)).toEqual({ A: { text: "last words", cursor: 3 } });
  view.destroy();
});
