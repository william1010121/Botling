// A library web part and the real host. The browser tests drive only the actions a plugin can register.
import { PluginHost, type CcbWeb } from "../../../Web/src/plugins";
import { editorBridge } from "../../src/preload/editor-bridge";
import { EDITOR_CHANNEL, type EditorPacket } from "../../src/editor-host-wire";
import { sent } from "../../../Web/src/bridge";
import { message, spec } from "../../../Web/test/helpers/plugin-host";
import type { DisplayView } from "../../../Web/src/types";

const topArea = document.querySelector<HTMLElement>("#top-area")!;
const pinArea = document.querySelector<HTMLElement>("#pin-area")!;
const composer = document.querySelector<HTMLInputElement>("input")!;
const host = new PluginHost({
  composer: { view: { focus: () => composer.focus() } } as never,
  slots: { topArea, pinArea, overlay: document.body }, redraw() {},
});
let api: CcbWeb;
const display: DisplayView = { id: "card", name: "chart", data: '{"output":42}', command: "show", detail: "more", folder: "/work", status: "idle", every: 1 };
let removed = 0;
let removeOther: (() => void) | undefined;
const stamp = { surfaceId: "surface", documentGeneration: "document" };
const callbacks = new Map<string, (event: unknown, value: unknown) => void>();
const bridge = editorBridge({
  on: (channel, fn) => callbacks.set(channel, fn),
  send(_channel, value) {
    const message = (value as EditorPacket).message as { botling: string; action: typeof sent[number] };
    if (message.botling === "action") sent.push(message.action);
  },
}, "editor");
const fixture = {
  load: () => host.load(spec("library"), ccb => {
    api = ccb;
    ccb.chatEdges.register({ edge: "aboveMessages", mount(root, { botId, signal }) {
      const button = document.createElement("button");
      button.dataset.openBot = "destination";
      button.dataset.openMessage = "source";
      root.append(button);
      signal.addEventListener("abort", () => removed++);
      return { update(data, lang) { button.textContent = JSON.stringify({ botId, data, lang }); } };
    } });
  }),
  addOther: () => { removeOther = api.chatEdges.register({ edge: "aboveMessages", mount(root) { root.textContent = "second edge"; return {}; } }); },
  removeOther: () => removeOther?.(),
  settle() {
    const action = sent.findLast(a => a.type === "componentCommand");
    if (action?.type === "componentCommand" && action.previewRequest) host.previewRuns.settle(action.previewRequest);
  },
  state(botId: string, present = true, command = display.command, changes: Partial<DisplayView> = {}, worker?: string) {
    host.chatState({ botID: botId, botName: botId, avatar: "", working: false, placeholder: "", replyingTo: null, pendingFiles: [],
      subagent: worker ? { id: worker, title: "", owner: botId, status: "running", type: null, engine: null, model: null, startedAt: 0, endedAt: null } : undefined,
      messages: present ? [message({ displays: [{ name: "unrelated", data: "" }, { ...display, command, ...changes }] })] : [],
      components: { other: { template: "<p>second chart</p>", version: 1, working: false, updated: false, hasPrevious: false }, chart: { template: "<pre>fixture card</pre>", version: 1, working: false, updated: false, hasPrevious: false } },
      pluginData: { library: { count: 2 }, unrelated: "private" } });
  },
  preview(botId: string, index: number, showCurrent = true) {
    const el = api.messages.previewCard({ botId, messageId: "m1", index, showCurrent });
    if (el) document.getElementById("messages")!.append(el);
    return !!el;
  },
  async transport(online: boolean) {
    if (!online) {
      Object.assign(window, { botlingEditor: bridge });
      await import("../../src/renderer/chat-frame/shim");
      const { onTransportDisconnect } = await import("../../src/renderer/chat-frame/transport");
      onTransportDisconnect(() => host.previewRuns.clear());
      callbacks.get(EDITOR_CHANNEL.bound)!({}, stamp);
      callbacks.get(EDITOR_CHANNEL.unbound)!({}, stamp);
    } else {
      callbacks.get(EDITOR_CHANNEL.bound)!({}, stamp);
    }
  },
  unload: () => host.unload("library"),
  removed: () => removed,
  actions: () => sent.filter(a => a.type === "componentCommand" || a.type === "openChat"),
};
declare global { interface Window { edgeFixture: typeof fixture } }
window.edgeFixture = fixture;
