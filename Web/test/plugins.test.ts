import { beforeEach, describe, expect, it } from "vitest";
import { sent } from "../src/bridge";
import type { Composer } from "../src/composer";
import { messageElement } from "../src/messages";
import type { CcbWeb, PluginHost } from "../src/plugins";
import type { ChatState } from "../src/types";
import { createPluginHost, message, spec } from "./helpers/plugin-host";

let redraws = 0;
let host: PluginHost;
let composer: Composer;

beforeEach(() => {
  sent.length = 0;
  redraws = 0;
  ({ host, composer } = createPluginHost(() => { redraws += 1; }));
});

describe("plugin host", () => {
  it("removes a plugin's markdown renderer and afterRender hook on unload", async () => {
    const renderer = (ccb: CcbWeb) => {
      ccb.messages.use((md) => {
        md.renderer.rules.strong_open = () => '<strong class="fixture-strong">';
      });
      ccb.messages.afterRender((row, view) => {
        if (view.role === "user") row.querySelector(".user-bubble")?.classList.add("fixture-user");
      });
    };
    const bot = () => messageElement(message({ text: "**hello**" }), {});
    const user = () => messageElement(message({ role: "user", text: "hello" }), {});

    await host.sync([spec("renderer")], async () => renderer);
    expect(host.isLoaded("renderer")).toBe(true);
    expect(redraws).toBe(1);
    expect(bot().querySelector(".fixture-strong")?.textContent).toBe("hello");
    expect(user().querySelector(".user-bubble.fixture-user")?.textContent).toBe("hello");

    await host.sync([]);
    expect(host.isLoaded("renderer")).toBe(false);
    expect(redraws).toBe(2);
    expect(bot().querySelector(".fixture-strong")).toBeNull();
    expect(user().querySelector(".fixture-user")).toBeNull();
  });

  it("a plugin that throws on load is reported, and the chat keeps working", async () => {
    await host.sync([spec("broken")], async () => () => { throw new Error("boom"); });
    expect(host.isLoaded("broken")).toBe(false);
    expect(sent).toContainEqual({ type: "pluginError", name: "broken", message: "boom" });
  });

  // A new version of a plugin replaces the old one in a running page: the old one's cleanup redraws the chat.
  it("a hook that throws while its own plugin is taken out is not reported against the plugin", async () => {
    ({ host } = createPluginHost(() => host.chatState({ botID: "b1" } as ChatState)));
    host.chatState({ botID: "b1" } as ChatState);
    let released = false;
    await host.sync([spec("board", { builtIn: true })], async () => (ccb) => {
      ccb.page.onState(() => { if (released) throw new Error("the page was let go"); });
      ccb.messages.cardBar(() => null);
      return () => { released = true; };
    });
    await host.sync([spec("board", { builtIn: true, version: "2.0.0" })], async () => () => {});
    expect(sent.filter((action) => action.type === "pluginError")).toEqual([]);
    expect(host.isLoaded("board")).toBe(true);
  });

  it("a renderer that throws unloads its plugin but the message is still drawn", async () => {
    await host.sync([spec("bad-render")], async () => (ccb) => {
      ccb.messages.afterRender(() => { throw new Error("render failed"); });
    });
    const row = messageElement(message({ text: "**Still here**" }), {});
    expect(row.querySelector("strong")?.textContent).toBe("Still here");
    expect(host.isLoaded("bad-render")).toBe(false);
    expect(sent).toContainEqual({ type: "pluginError", name: "bad-render", message: "render failed" });
  });

  it("plugins change the input box: key presses, insert, extensions", async () => {
    const keys: string[] = [];
    await host.sync([spec("keys")], async () => (ccb) => {
      ccb.composer.onKeyDown((event) => {
        keys.push(event.key);
        if (event.key === ";") { ccb.composer.insert("\\alpha"); return true; }
      });
    });
    composer.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: ";", bubbles: true }));
    expect(keys).toEqual([";"]);
    expect(composer.text).toBe("\\alpha");
  });

  it("registers components that bots show", async () => {
    await host.sync([spec("meter")], async () => (ccb) => {
      ccb.components.register("meter", (root, data) => { root.textContent = `${(data as { value: number }).value}%`; });
    });
    const row = messageElement(message({ text: "Progress", display: { name: "meter", data: '{"value":40}' } }), {});
    expect(row.querySelector(".plugin-component")?.textContent).toBe("40%");
  });

  it("tells a component the bot whose chat it is in and its message (4th argument); a page that is told no bot gives null", async () => {
    const seen: unknown[] = [];
    await host.sync([spec("meter")], async () => (ccb) => {
      ccb.components.register("meter", (root, _data, _answer, context) => { seen.push(context); root.textContent = "x"; });
    });
    const shown = { text: "Progress", id: "m4", display: { name: "meter", data: "{}" } };
    messageElement(message(shown), {}, "bot-7");
    messageElement(message(shown), {});
    expect(seen).toEqual([{ botId: "bot-7", messageId: "m4" }, { botId: null, messageId: "m4" }]);
  });

  it("draws every component a reply shows, each where it was written", async () => {
    const answers: unknown[] = [];
    await host.sync([spec("meter")], async () => (ccb) => {
      ccb.components.register("meter", (root, data, answer) => {
        const value = (data as { value: number }).value;
        root.textContent = `${value}%`;
        root.addEventListener("click", () => answer(`picked ${value}`));
      });
    });
    const text = "First\n\nSecond\n\nLast";
    const row = messageElement(message({
      id: "m9",
      text,
      display: null,
      displays: [
        { name: "meter", data: '{"value":10}', at: text.indexOf("Second") },
        { name: "meter", data: '{"value":20}', at: text.indexOf("Last") },
        { name: "meter", data: '{"value":30}', at: null },
      ],
    }), {});
    const parts = [...row.querySelectorAll(".markdown, .plugin-component")].map((element) => element.textContent?.trim());
    expect(parts).toEqual(["First", "10%", "Second", "20%", "Last", "30%"]);
    (row.querySelectorAll(".plugin-component")[1] as HTMLElement).click();
    expect(sent.at(-1)).toEqual({ type: "answer", messageID: "m9", text: "picked 20" });
    void answers;
  });

  it("runs a command its web part registered when a key asks for it, and tells plugins when settings change", async () => {
    const seen: unknown[] = [];
    let ran = 0;
    const activate = async () => (ccb: CcbWeb) => {
      ccb.commands.register("tool.run", () => { ran += 1; });
      ccb.settings.onChange("tool.mode", (value) => seen.push(value));
    };
    const commands = [{ id: "tool.run", title: "Run", key: "cmd+shift+l" }];
    await host.sync([spec("tool", { commands, settings: { "tool.mode": "a" } })], activate);
    expect(host.runLocal("tool.run")).toBe(true);
    expect(ran).toBe(1);
    expect(host.runLocal("tool.other")).toBe(false);
    expect(sent.filter((action) => action.type === "command")).toEqual([]);
    // Keys are matched by the page's one dispatcher (shortcuts.ts, Mod+Shift+L), not here in the 1.x spelling.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "L", metaKey: true, shiftKey: true }));
    expect(ran).toBe(1);
    await host.sync([spec("tool", { commands, settings: { "tool.mode": "b" } })], activate);
    expect(seen).toEqual(["b"]);
    expect(host.isLoaded("tool")).toBe(true);
  });
});

describe("plugin host calls from the page", () => {
  it("host.call goes to Swift and resolves with the answer", async () => {
    let call: Promise<unknown> | null = null;
    await host.sync([spec("asker")], async () => (ccb) => { call = ccb.host.call("count", { n: 2 }); });
    const request = sent.find((action) => action.type === "hostCall") as { callID: number; plugin: string; method: string; params: unknown };
    expect(request).toMatchObject({ plugin: "asker", method: "count", params: { n: 2 } });
    host.hostReply(request.callID, true, 3);
    await expect(call).resolves.toBe(3);
  });

  it("a command no web part has goes to the plugin host", () => {
    host.execute("other.run");
    expect(sent).toContainEqual({ type: "command", id: "other.run" });
  });

  it("ccb.call is host.call under the plan's name, bound to the plugin that calls", async () => {
    await host.sync([spec("asker")], async () => (ccb) => { void ccb.call("count", { n: 1 }); });
    expect(sent.find((action) => action.type === "hostCall")).toMatchObject({ plugin: "asker", method: "count", params: { n: 1 } });
  });

  it("a web part runs only its own plugin's commands, as a panel does", async () => {
    let ran = 0;
    await host.sync([spec("other"), spec("asker")], async (s) => (ccb) => {
      if (s.name === "other") ccb.commands.register("other.local", () => { ran++; });
      else { ccb.commands.execute("other.local"); ccb.commands.execute("other.run"); ccb.commands.execute("asker.run"); }
    });
    expect(ran).toBe(0);
    expect(sent.filter((action) => action.type === "command")).toEqual([{ type: "command", id: "asker.run" }]);
  });
});

describe("ccb.draw.component (a built-in plugin draws a card)", () => {
  const info = { template: "<p>x</p>", version: 1, working: false, updated: false, hasPrevious: false };
  let ccbDraw: CcbWeb;
  const draw = (extra: Record<string, unknown>, display: Record<string, unknown> = {}) =>
    ccbDraw.draw.component({ name: "x", info, display: { name: "x", data: "{}", ...display }, key: "k", cardKey: "m7", lazy: false, ...extra } as never);
  beforeEach(async () => { await host.sync([spec("shelf", { builtIn: true })], async () => (ccb) => { ccbDraw = ccb; }); });

  it("draws at the size it is asked for (a Board size), else at the chat's own", () => {
    expect(draw({ size: "1x1" })!.querySelector("iframe")!.srcdoc).toContain('<html data-size="1x1" data-surface="chat">');
    expect(draw({})!.querySelector("iframe")!.srcdoc).toContain('<html data-size="2x2" data-surface="chat">');
  });

  it("a size that is not a Board size never reaches the frame's page (it is written there as text)", () => {
    for (const size of ['"><script>alert(1)</script>', "5x1", "0x1", "big", "constructor", 7, null, {}]) {
      const srcdoc = draw({ size })!.querySelector("iframe")!.srcdoc;
      expect(srcdoc).toContain('<html data-size="2x2" data-surface="chat">');
      expect(srcdoc).not.toContain("<script>alert(1)");
    }
  });

  it("a command card's runs name the message and the card's place in it; a bad place is the first", () => {
    const command = { command: "date", folder: "/p", status: "approve" };
    draw({ index: 2 }, command)!.querySelector<HTMLButtonElement>(".command-allow")!.click();
    expect(sent.at(-1)).toMatchObject({ type: "componentCommand", messageID: "m7", index: 2, command: "date" });
    for (const index of [-1, 1.5, "1", NaN, null]) {
      draw({ index }, command)!.querySelector<HTMLButtonElement>(".command-allow")!.click();
      expect(sent.at(-1)).toMatchObject({ type: "componentCommand", messageID: "m7", index: 0 });
    }
  });
});

describe("panels", () => {
  it("a plugin registers a panel and it can be drawn", async () => {
    const { extensions } = await import("../src/messages");
    await host.sync([spec("charts")], async () => (ccb) => {
      ccb.panels.register("today", (root) => { root.textContent = "3 things today"; });
    });
    const panel = extensions.panels.get("charts/today");
    const root = document.createElement("div");
    panel?.render(root);
    expect(root.textContent).toBe("3 things today");
    await host.sync([], async () => () => {});
    expect(extensions.panels.has("charts/today")).toBe(false);
  });
});
