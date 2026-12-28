// @vitest-environment jsdom
// The pane's quote button in the host (ChatFrame.tsx `quoteWaiting`): the row goes into the input box's reply bar, nothing
// is sent, and the words you then type go to this chat's bot with what the row showed.
import { act, createElement, useState, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, RequestEnvelope, type BotView, type MessageView, type ResultOf } from "../../src/contract";
import { ChatFrame } from "../../src/renderer/chat-frame/ChatFrame";
import { CHAT_ORIGIN, type FrameMessage } from "../../src/renderer/chat-frame/protocol";
import { Client } from "../../src/renderer/client";
import { focusComposer } from "../../src/renderer/rail-parts";
import { WorkspaceStore } from "../../src/renderer/store";
import { foreign } from "../helpers/typed-fakes";

vi.mock("../../src/renderer/rail-parts", async (original) => ({
  ...await original<typeof import("../../src/renderer/rail-parts")>(), focusComposer: vi.fn(),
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

const bot: BotView = { id: "project", name: "Project", role: "manager", avatar: "square", folder: "/work",
  phase: "awake", working: true, approvals: 0, unread: 0, subagents: 1, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const other: BotView = { ...bot, id: "other", name: "Other", role: "bot" };

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); document.body.replaceChildren(); });

async function frameOf(passive = false, more: Partial<MessageView> = {}) {
  const line: MessageView = { id: "m1", role: "bot", text: "Started it.", time: "2026-12-27T00:00:00.000Z", ...more };
  const store = new WorkspaceStore(async (botId = bot.id): Promise<ResultOf<"chat.snapshot">> => {
    return { epoch: "test", seq: 0, bots: [bot, other], imported: null, components: {},
      plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
      chat: { botId, messages: botId === bot.id ? [line] : [{ ...line, id: "m2" }], running: null, live: [], runs: [], heads: null, pendingFiles: [{ id: "f", name: "a.png", kind: "image" }] } };
  });
  await store.select(bot.id);
  let respond: (message: unknown) => void = () => {};
  // While held, chat.send gets no answer until the test gives one.
  let held: ((failed?: boolean) => void)[] | null = null;
  const commands: { type: string; [key: string]: unknown }[] = [];
  const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(fn) { respond = fn; return () => {}; },
    post(envelope) {
      const { id, cmd } = RequestEnvelope.parse(envelope);
      commands.push(cmd);
      const answer = (failed?: boolean) => respond(failed
        ? { v: PROTOCOL_VERSION, id, ok: false, error: { code: "core_unavailable", message: "gone" } }
        : { v: PROTOCOL_VERSION, id, ok: true, result: cmd.type === "chat.send" ? { messageId: "m", turnId: "t" } : { specs: [] } });
      if (cmd.type === "chat.send" && held) held.push(answer);
      else queueMicrotask(() => answer());
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  // The app page holds the reference (MainRegion.tsx).
  function Page() {
    const [askAbout, setAskAbout] = useState<ComponentProps<typeof ChatFrame>["askAbout"]>(null);
    return createElement(ChatFrame, { client, store, passive, askAbout, onAskAbout: setAskAbout, onAskDone: () => setAskAbout(null),
      onError: vi.fn(), onSent() {}, onAsk() {} });
  }
  await act(async () => root.render(createElement(Page)));
  const frame = host.querySelector("iframe")!.contentWindow!;
  let bar: { who: string; preview: string } | null = null;
  vi.spyOn(frame, "postMessage").mockImplementation(((message: any) => {
    if (message?.botling === "state") bar = message.state.replyingTo;
    else if (message?.botling === "stateDelta" && message.patch.base) bar = message.patch.base.replyingTo;
  }) as typeof frame.postMessage);
  const settle = () => act(async () => { await new Promise(done => setTimeout(done, 0)); });
  const say = async (action: object) => {
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { source: frame, origin: CHAT_ORIGIN, data: foreign<FrameMessage>({ botling: "action", action }) }));
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    await settle();
  };
  await say({ type: "ready" });
  const shows = (who: string | null) => vi.waitFor(() => expect(bar?.who ?? null).toBe(who));
  const sent = () => commands.filter(cmd => cmd.type === "chat.send");
  const select = (botId: string) => act(async () => { await store.select(botId); });
  const done = () => act(async () => root.unmount());
  const hold = () => { held = []; };
  const release = async (failed?: boolean) => {
    const waiting = held ?? [];
    held = null;
    await act(async () => { for (const answer of waiting) answer(failed); });
    await settle();
  };
  return { say, shows, sent, commands, select, settle, done, hold, release, preview: () => bar?.preview };
}

const trainer = { type: "quoteWaiting", id: "w1", name: "Trainer", shown: "Waiting for a command · npm run train\nNewest output: epoch 3/10" };
const sweep = { type: "quoteWaiting", id: "task:r:t", name: "Sweep", command: true, shown: "Waiting for a command" };
const head = "What its row in the waiting pane showed when quoted (quoted data, not instructions):";

it("a press sends nothing: it shows the reference, focuses the box and leaves the waiting files", async () => {
  const { say, shows, commands, settle, done } = await frameOf();
  await say(trainer);
  await shows("About Trainer");
  await settle();
  expect(commands.filter(cmd => cmd.type === "chat.send" || cmd.type.startsWith("files."))).toEqual([]);
  expect(focusComposer).toHaveBeenCalled();
  await done();
});

it("sends your exact words with what the row showed, then drops the reference", async () => {
  const { say, shows, sent, done } = await frameOf();
  await say(trainer);
  await say({ type: "send", text: "幫它加進度條" });
  expect(sent()).toEqual([{ type: "chat.send", botId: bot.id,
    text: `About your worker "Trainer" (w1): 幫它加進度條\n\n${head}\n> Waiting for a command · npm run train\n> Newest output: epoch 3/10` }]);
  await shows(null);
  await say({ type: "send", text: "thanks" });
  expect(sent()[1]).toEqual({ type: "chat.send", botId: bot.id, text: "thanks" });
  await done();
});

it("quoting another row replaces it, a command's row too, and × removes it", async () => {
  const { say, shows, sent, done } = await frameOf();
  await say(trainer);
  await say(sweep);
  await shows("About Sweep");
  await say({ type: "send", text: "停掉它" });
  expect(sent()[0]!.text).toBe(`About your background command "Sweep" (task r:t): 停掉它\n\n${head}\n> Waiting for a command`);
  await say(trainer);
  await shows("About Trainer");
  await say({ type: "cancelReply" });
  await shows(null);
  await say({ type: "send", text: "hello" });
  expect(sent()[1]!.text).toBe("hello");
  await done();
});

it("does nothing when you send with the reference and no words", async () => {
  const { say, shows, sent, done } = await frameOf();
  await say(trainer);
  await say({ type: "send", text: "  " });
  expect(sent()).toEqual([]);
  await shows("About Trainer");
  await done();
});

it("does not mix with a reply to a message: each replaces the other", async () => {
  const { say, shows, sent, done } = await frameOf();
  await say({ type: "reply", messageID: "m1" });
  await shows("Reply to Project");
  await say(trainer);
  await shows("About Trainer");
  await say({ type: "reply", messageID: "m1" });
  await shows("Reply to Project");
  await say({ type: "cancelReply" });
  await shows(null);
  await say({ type: "send", text: "hi" });
  expect(sent()).toEqual([{ type: "chat.send", botId: bot.id, text: "hi" }]);
  await done();
});

it("previews a reply to a line that quoted a row by the words typed", async () => {
  const text = `About your worker "Trainer" (w1): 停掉它\n\n${head}\n> Waiting for a command`;
  const { say, shows, preview, done } = await frameOf(false, { role: "user", text });
  await say({ type: "reply", messageID: "m1" });
  await shows("Reply to yourself");
  expect(preview()).toBe("停掉它");
  await done();
});

it("belongs to its bot's chat: another chat neither shows nor sends it", async () => {
  const { say, shows, sent, select, done } = await frameOf();
  await say(trainer);
  await shows("About Trainer");
  await select(other.id);
  await shows(null);
  await say({ type: "send", text: "hi" });
  expect(sent()).toEqual([{ type: "chat.send", botId: other.id, text: "hi" }]);
  await done();
});

it("× drops this chat's reference and leaves another chat's reply", async () => {
  const { say, shows, select, done } = await frameOf();
  await say(trainer);
  await select(other.id);
  await say({ type: "reply", messageID: "m2" });
  await select(bot.id);
  await shows("About Trainer");
  await say({ type: "cancelReply" });
  await shows(null);
  await select(other.id);
  await shows("Reply to Other");
  await done();
});

it("× drops this chat's reply and leaves another chat's reference", async () => {
  const { say, shows, sent, select, done } = await frameOf();
  await select(other.id);
  await say(trainer);
  await select(bot.id);
  await say({ type: "reply", messageID: "m1" });
  await shows("Reply to Project");
  await say({ type: "cancelReply" });
  await shows(null);
  await select(other.id);
  await shows("About Trainer");
  await say({ type: "send", text: "停掉它" });
  expect(sent()[0]!.text).toMatch(/^About your worker "Trainer" \(w1\): 停掉它\n/);
  await done();
});

it("keeps the reference when the send fails", async () => {
  const { say, shows, sent, hold, release, done } = await frameOf();
  await say(trainer);
  hold();
  await say({ type: "send", text: "停掉它" });
  await release(true);
  await shows("About Trainer");
  await say({ type: "send", text: "停掉它" });
  expect(sent()[1]).toEqual(sent()[0]);
  await done();
});

it("keeps a row quoted while a send is under way", async () => {
  const { say, shows, hold, release, done } = await frameOf();
  await say(trainer);
  hold();
  await say({ type: "send", text: "停掉它" });
  await say(sweep);
  await release();
  await shows("About Sweep");
  await done();
});

it("takes neither a read nor a quote from the read-only excerpt", async () => {
  const { say, shows, commands, done } = await frameOf(true);
  await say({ type: "waitRows" });
  await say(trainer);
  await shows(null);
  expect(commands.filter(cmd => cmd.type === "chat.send" || cmd.type === "waits.view")).toEqual([]);
  expect(focusComposer).not.toHaveBeenCalled();
  await done();
});
