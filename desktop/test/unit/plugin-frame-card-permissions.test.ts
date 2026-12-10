import { createRequire } from "node:module";
import { expect, it } from "vitest";
import type { BotView, Command, ComponentInfoView } from "../../src/contract";
import { PROTOCOL_VERSION } from "../../src/contract";
import { Client } from "../../src/renderer/client";
import { pluginFrameHost } from "../../src/renderer/plugin-frame-host";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { runScripts: "dangerously"; beforeParse(window: Pick<Window, "postMessage">): void }) => {
    window: { ccb: { answer(text: string): Promise<void>; save(data: unknown): Promise<void> }; close(): void };
  };
};

const plugin = "board";
const botId = "main";
const components = { status: { template: "<div></div>", sizes: ["2x1"] } as ComponentInfoView };

async function framePage(kind: "tile" | "card", permissions: readonly string[], enabled: boolean, failure: string | null) {
  let html = "";
  let receive: (message: unknown) => void = () => {};
  const client = new Client({
    protocol: PROTOCOL_VERSION,
    subscribe(listener) { receive = listener; return () => {}; },
    post(envelope) {
      const { cmd, id } = envelope as { cmd: Command; id: string };
      if (cmd.type === "card.page") html = cmd.html;
      const result = cmd.type === "plugins.list" ? { plugins: [
        { name: "other", enabled: true, failure: null, permissions: ["bots", "files"] },
        { name: plugin, enabled, failure, permissions },
      ] } : cmd.type === "plugins.tileImages" ? { images: {} } : { url: "botling-card://page/fake" };
      queueMicrotask(() => receive({ v: PROTOCOL_VERSION, id, ok: true, result }));
    },
  });
  const host = pluginFrameHost({ client, components: () => components, bots: () => [{ id: botId, role: "main" }] as BotView[], ask: () => {} });
  const spec = { component: "status", data: {}, botId };
  if (kind === "tile") await host.tile!(plugin, { ...spec, size: "2x1" });
  else await host.card!(plugin, spec);
  return html;
}

it.each(["tile", "card"] as const)("a plugin's %s emits answer and save only with their respective permissions", async (kind) => {
  for (const [permissions, enabled, answer, save, failure] of [
    [["bots"], true, true, false],
    [["files"], true, false, true],
    [[], true, false, false],
    [["bots", "files"], true, true, true],
    [["bots", "files"], false, false, false],
    [["bots", "files"], true, false, false, "load failed"],
  ] as const) {
    const html = await framePage(kind, permissions, enabled, failure ?? null);
    const messages: unknown[] = [];
    const dom = new JSDOM(html, {
      runScripts: "dangerously",
      beforeParse(window: Pick<Window, "postMessage">) { window.postMessage = (message: unknown) => { messages.push(message); }; },
    });
    try {
      const { ccb } = dom.window;
      if (answer) await expect(ccb.answer("hello")).resolves.toBeUndefined();
      else await expect(ccb.answer("hello")).rejects.toThrow(/cannot answer here/i);
      if (save) await expect(ccb.save({ n: 1 })).resolves.toBeUndefined();
      else await expect(ccb.save({ n: 1 })).rejects.toThrow(/cannot save here/i);
      expect(messages).toEqual([
        ...(answer ? [{ ccb: "answer", text: "hello" }] : []),
        ...(save ? [{ ccb: "save", data: '{"n":1}' }] : []),
      ]);
    } finally { dom.window.close(); }
  }
});
