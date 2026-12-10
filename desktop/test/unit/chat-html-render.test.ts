import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Command, MessageView, type ResultOf } from "../../src/contract";
import { HTML_INPUT_LIMIT, offlineDocument } from "../../src/contract/html-render";
import { attachHtmlRender, readHtmlRender } from "../../src/core/app-tools/html-render";
import { Layout } from "../../src/core/store/workspace";
import { COMMAND_ROUTES } from "../../src/server/intents/commands";
import { encodeFrame } from "../../src/protocol";
import { CoreHarness, MAIN } from "../core-harness";
import { tempDir, until } from "../helpers";

const title = "Counts by group";
const content = "<svg viewBox='0 0 120 60'><text x='4' y='18'>甲組</text></svg>";
const args = { requestId: "groups", title, html: content, height: 321 };

it("attaches exactly once using Codex's active turn, then restores the reply in snapshot and paged history", async () => {
  const root = tempDir("chat-html-render");
  const dataDir = join(root, "data");
  const projectFolder = join(root, "project");
  mkdirSync(projectFolder);
  let h = new CoreHarness(dataDir);
  const call = <C extends Command>(cmd: C) => h.call(cmd) as Promise<ResultOf<C["type"]>>;
  const say = async (text: string) => {
    const result = await call({ type: "chat.send", botId: MAIN, text });
    const end = await until(() => h.events.map(({ event }) => event).find(event =>
      event.type === "turn.finished" && event.turnId === result.turnId), { what: "turn.finished" });
    expect(end).toMatchObject({ type: "turn.finished", status: "done" });
    if (end.type !== "turn.finished") throw new Error("Expected completed reply.");
    return end.messageId;
  };
  try {
    await call({ type: "heads.set", botId: MAIN, engines: ["codex"] });
    const { botId: other } = await call({ type: "projects.add", folder: projectFolder });
    const messageId = await say(`/html-render ${JSON.stringify(args)}`);
    const loaded = await call({ type: "chat.snapshot", botId: MAIN });
    const reply = loaded.chat?.messages.find(line => line.id === messageId);
    const ref = reply?.htmlRenders?.[0];
    expect(reply?.htmlRenders).toEqual([{ id: expect.stringMatching(/^[a-f0-9]{64}$/), title, height: args.height }]);
    expect(reply?.displays).toBeUndefined();
    const placed = `Before\n\n<render id="${ref?.id}"/>\n\nAfter`;
    expect(reply?.text).toBe(placed);
    expect(MessageView.safeParse(reply).success).toBe(true);
    if (!ref) throw new Error("Missing HTML render reference.");
    const command = { type: "chat.htmlRender", botId: MAIN, messageId, renderId: ref.id } as const;
    const response = await call(command);
    expect(response.html && offlineDocument(Buffer.from(response.html, "base64"))).toContain("甲組");
    expect(await call({ ...command, botId: other })).toEqual({ html: null });
    expect(await call({ ...command, messageId: randomUUID() })).toEqual({ html: null });
    expect(await call({ ...command, renderId: "0".repeat(64) })).toEqual({ html: null });
    expect(encodeFrame({ t: "req", req: "render", cmd: { ...command, renderId: "../chat" } }, "fe", { local: true }).ok).toBe(false);
    expect(COMMAND_ROUTES[command.type].kind).toBe("read");
    const newer = await say("/say A later reply");
    await h.kill();
    h = new CoreHarness(dataDir);
    const snapshot = await call({ type: "chat.snapshot", botId: MAIN });
    expect(snapshot.chat?.messages.find(line => line.id === messageId)).toMatchObject({ htmlRenders: [ref], text: placed });
    const page = await call({ type: "chat.history", botId: MAIN, before: newer });
    expect(page.messages.find(line => line.id === messageId)).toMatchObject({ htmlRenders: [ref], text: placed });
    expect(await call(command)).toEqual(response);
    const file = join(Layout.mainBot(dataDir), `html-render-${ref.id}.json`);
    const outside = join(root, "outside.json");
    renameSync(file, outside);
    symlinkSync(outside, file);
    expect(await call(command)).toEqual({ html: null });
    rmSync(file);
    const saved = JSON.parse(readFileSync(outside, "utf8")) as { messageId: string; html: string };
    writeFileSync(file, JSON.stringify({ ...saved, html: saved.html.replace("default-src 'none'", "default-src https:") }));
    expect(await call(command)).toEqual({ html: null });
    writeFileSync(file, JSON.stringify(saved));
    await h.kill();
    const tail = join(Layout.mainBot(dataDir), "chat.json");
    const rows = JSON.parse(readFileSync(tail, "utf8")) as { id: string }[];
    writeFileSync(tail, JSON.stringify(rows.filter(row => row.id !== messageId)));
    h = new CoreHarness(dataDir);
    const afterRotation = await call({ type: "chat.snapshot", botId: MAIN });
    expect(afterRotation.chat?.messages.some(line => line.id === messageId)).toBe(false);
    expect(await call(command)).toEqual(response);
  } finally {
    await h.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

it("refuses input traversal, an author CSP with external sources and oversized escaped payloads", () => {
  const root = tempDir("html-render-input");
  try {
    expect(() => attachHtmlRender(root, "line", [], { ...args, requestId: "../file" })).toThrow(/requestId/);
    const html = '<meta http-equiv="Content-Security-Policy" content="default-src https:">' + content;
    expect(() => attachHtmlRender(root, "line", [], { ...args, html })).toThrow(/CSP/);
    expect(() => attachHtmlRender(root, "line", [], { ...args, html: "字".repeat(HTML_INPUT_LIMIT) })).toThrow(/48 KiB/);
    const header = "<div>", footer = "</div>";
    const full = header + "字".repeat((HTML_INPUT_LIMIT - header.length - footer.length - 1) / 3) + "a" + footer;
    expect(Buffer.byteLength(JSON.stringify(full)) - 2).toBe(HTML_INPUT_LIMIT);
    const ref = attachHtmlRender(root, "line", [], { ...args, html: full });
    const base64 = readHtmlRender(root, "line", ref.id);
    expect(encodeFrame({ t: "res", req: "render", ok: true, result: { html: base64 } }, "server", { local: true }).ok).toBe(true);
    expect(base64 && offlineDocument(Buffer.from(base64, "base64"))).toContain(full);
    expect(readHtmlRender(root, "line", "../outside")).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
