// A library web part and the real host. The browser tests drive only the actions a plugin can register.
import { PluginHost, type CcbWeb } from "../../../Web/src/plugins";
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
  state(botId: string, present = true, command = display.command) {
    host.chatState({ botID: botId, botName: botId, avatar: "", working: false, placeholder: "", replyingTo: null, pendingFiles: [],
      messages: present ? [message({ displays: [{ name: "unrelated", data: "" }, { ...display, command }] })] : [],
      components: { chart: { template: "<pre>fixture card</pre>", version: 1, working: false, updated: false, hasPrevious: false } },
      pluginData: { library: { count: 2 }, unrelated: "private" } });
  },
  preview(botId: string, index: number, showCurrent = true) {
    const el = api.messages.previewCard({ botId, messageId: "m1", index, showCurrent });
    if (el) document.getElementById("messages")!.append(el);
    return !!el;
  },
  unload: () => host.unload("library"),
  removed: () => removed,
  actions: () => sent.filter(a => a.type === "componentCommand" || a.type === "openChat"),
};
declare global { interface Window { edgeFixture: typeof fixture } }
window.edgeFixture = fixture;
