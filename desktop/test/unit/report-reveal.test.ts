// @vitest-environment jsdom
// A report card's Show in Finder button, from the press to the shell call: the real card, the real shim, the real ChatFrame,
// main's real `link.open` and the core's real `link.authorize`. Only Electron's shell and the pipes between them are fakes.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { messageElement } from "../../../Web/src/messages";
import type { MessageView } from "../../../Web/src/types";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type Command, type ResultOf } from "../../src/contract";
import { previewCards } from "../../src/core/page-preview";
import { linkCommands } from "../../src/main/commands/links";
import type { MainCommandContext } from "../../src/main/commands/context";
import { ChatFrame } from "../../src/renderer/chat-frame/ChatFrame";
import { CHAT_ORIGIN, type FrameMessage } from "../../src/renderer/chat-frame/protocol";
import { Client } from "../../src/renderer/client";
import { WorkspaceStore } from "../../src/renderer/store";
import { CoreHarness, MAIN } from "../core-harness";
import { swiftLine, tempDir } from "../helpers";

const shell = vi.hoisted(() => ({ showItemInFolder: vi.fn(), openPath: vi.fn(async () => ""), openExternal: vi.fn(async () => {}) }));
const toShell = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ shell, app: {}, BrowserWindow: class {}, ipcMain: {} }));
vi.mock("../../src/renderer/chat-frame/transport", async (original) => ({
  ...await original<typeof import("../../src/renderer/chat-frame/transport")>(), toShell, nativeChat: false,
}));
vi.mock("../../src/renderer/ComposerBar", async (original) => ({
  ...await original<typeof import("../../src/renderer/ComposerBar")>(), composerBarMessage: vi.fn(),
}));
vi.mock("../../src/renderer/FloatingChat", async (original) => ({
  ...await original<typeof import("../../src/renderer/FloatingChat")>(), floatChatMessage: vi.fn(), resendFloatChrome: vi.fn(),
}));
vi.mock("../../src/renderer/report-opener", async (original) => ({
  ...await original<typeof import("../../src/renderer/report-opener")>(), setReportOpener: vi.fn(() => () => {}),
}));

const running: CoreHarness[] = [];
beforeEach(() => {
  vi.stubEnv("BOTLING_NO_EXTERNAL", "");
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  for (const core of running.splice(0)) await core.kill();
});

const bot: BotView = { id: MAIN, name: "Main", role: "manager", avatar: "square", folder: "/work",
  phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["agy"], job: null, subagentRows: [] };

it("shows a report's file in its folder (.md and .html, spaces and Chinese, a reply's or a notice's), and says so when it is gone", async () => {
  await import("../../src/renderer/chat-frame/shim");
  const data = tempDir("report-reveal");
  const artifacts = join(data, "my project", "artifacts");
  mkdirSync(artifacts, { recursive: true });
  mkdirSync(join(data, "main"));
  const files = ["競品 分析 results.md", "週報 (final draft).html", "notice report.html"].map((name) => join(artifacts, name));
  for (const file of files) writeFileSync(file, "# 標題");
  // As a bot writes them: a link target has no spaces or brackets.
  const link = (file: string) => `[報告](${pathToFileURL(file).href.replace(/\(/g, "%28").replace(/\)/g, "%29")})`;
  const records = files.map((file, at) => ({ role: at === 2 ? "notice" : "bot", text: link(file) }));
  writeFileSync(join(data, "main/chat.json"), JSON.stringify(records.map((record) => swiftLine({ id: randomUUID(), ...record }))));
  const core = new CoreHarness(data);
  running.push(core);

  const openedPane = vi.fn();
  const context = {
    core: { call: (cmd: Command) => core.call(cmd as never) }, openedResults: [] as string[],
    browserFor: () => ({ open: openedPane, openFile: openedPane }),
  } as Partial<MainCommandContext> as MainCommandContext;
  const { handlers } = linkCommands(context);

  const store = new WorkspaceStore(async (): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "test", seq: 0, bots: [bot], imported: null, components: {},
    plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId: bot.id, messages: [], running: null, live: [], runs: [], heads: null },
  }));
  await store.select(bot.id);
  let respond: (message: unknown) => void = () => {};
  const commands: Command[] = [];
  const outcomes: Promise<void>[] = [];
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id, cmd } = RequestEnvelope.parse(envelope);
      if (cmd.type !== "link.open") { queueMicrotask(() => respond({ v: PROTOCOL_VERSION, id, ok: true, result: { specs: [] } })); return; }
      commands.push(cmd);
      outcomes.push(Promise.resolve(handlers["link.open"]!(cmd as never, {} as never)).then(
        (result) => respond({ v: PROTOCOL_VERSION, id, ok: true, result }),
        (error: Error) => respond({ v: PROTOCOL_VERSION, id, ok: false, error: { code: "not_found", message: error.message } }),
      ));
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onError = vi.fn();
  await act(async () => root.render(createElement(ChatFrame, { client, store, onError, onSent() {}, onAsk() {} })));
  const frame = host.querySelector("iframe")!.contentWindow!;
  vi.spyOn(frame, "postMessage").mockImplementation(() => {});

  const linkClicks = vi.fn();
  const onDocument = (event: Event) => { if ((event.target as Element).closest("[data-url]")) linkClicks(); };
  document.addEventListener("click", onDocument);

  // A script's click is never trusted: what Chromium says of the user's own press is stood in here.
  const asUserPress = (target: Element) => vi.spyOn(window, "event", "get").mockReturnValue(Object.create(MouseEvent.prototype,
    { type: { value: "click" }, isTrusted: { value: true }, target: { value: target }, metaKey: { value: false }, ctrlKey: { value: false } }) as Event);
  const press = async (record: { role: string; text: string }, trusted = true) => {
    const row = messageElement({ id: randomUUID(), stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false, display: null,
      attachments: null, replyTo: null, replyPreview: null, openable: false, ...record, previews: previewCards(record, true)!.map((card) => ({ name: "網頁預覽卡片", data: card })) } as MessageView, {});
    document.body.append(row);
    const button = row.querySelector<HTMLButtonElement>(".report-reveal")!;
    const stand = trusted ? asUserPress(button) : null;
    toShell.mockClear();
    button.click();
    stand?.mockRestore();
    expect(toShell).toHaveBeenCalledTimes(1);
    const message = toShell.mock.calls[0]![0] as FrameMessage;
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { source: frame, origin: CHAT_ORIGIN, data: message }));
      await Promise.all(outcomes);
    });
    row.remove();
  };

  try {
    for (const record of records) await press(record);
    expect(onError).not.toHaveBeenCalled();
    expect(shell.showItemInFolder.mock.calls).toEqual(files.map((file) => [file]));
    expect(shell.openPath).not.toHaveBeenCalled();
    expect(shell.openExternal).not.toHaveBeenCalled();
    expect(openedPane).not.toHaveBeenCalled();
    expect(linkClicks).not.toHaveBeenCalled();
    expect(commands.map((cmd) => cmd.type === "link.open" && [cmd.source, cmd.reveal, cmd.report])).toEqual(files.map(() => ["user", true, undefined]));

    // Without the user's own press it stays a component's request: a notice's file is then refused.
    shell.showItemInFolder.mockClear();
    const gone = previewCards(records[0]!, true)!;
    await press(records[2]!, false);
    expect(commands.at(-1)).toMatchObject({ source: "component" });
    expect(shell.showItemInFolder).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);

    // Only that button's press counts, for its own URL: the lightbox's reveal (no such class) and another URL stay a component's.
    const url = pathToFileURL(files[2]!).href;
    for (const [className, named, source] of [["report-reveal", url, "user"], ["lightbox-reveal", url, "component"], ["report-reveal", `${url}x`, "component"]] as const) {
      const button = document.createElement("button");
      button.className = className;
      button.dataset.url = url;
      const stand = asUserPress(button);
      toShell.mockClear();
      const { messageHandlers } = Reflect.get(window, "webkit") as { messageHandlers: { ccb: { postMessage(action: unknown): void } } };
      messageHandlers.ccb.postMessage({ type: "revealFile", url: named });
      stand.mockRestore();
      expect(toShell.mock.calls[0]![0]).toMatchObject({ linkSource: source });
    }

    // Deleted after its card was drawn: the error the app shows for any link, not silence.
    onError.mockClear();
    const row = messageElement({ id: "gone", stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false, display: null,
      attachments: null, replyTo: null, replyPreview: null, openable: false, ...records[0]!, previews: gone.map((card) => ({ name: "網頁預覽卡片", data: card })) } as MessageView, {});
    rmSync(files[0]!);
    const button = row.querySelector<HTMLButtonElement>(".report-reveal")!;
    document.body.append(row);
    const stand = asUserPress(button);
    toShell.mockClear();
    button.click();
    stand.mockRestore();
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { source: frame, origin: CHAT_ORIGIN, data: toShell.mock.calls[0]![0] }));
      await Promise.all(outcomes);
    });
    expect(shell.showItemInFolder).not.toHaveBeenCalled();
    expect(onError.mock.calls[0]![0]).toMatchObject({ message: expect.stringContaining("That result's file is not there.") });
  } finally {
    document.removeEventListener("click", onDocument);
    await act(async () => root.unmount());
  }
});
