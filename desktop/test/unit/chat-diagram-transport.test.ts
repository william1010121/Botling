import { afterEach, expect, it, vi } from "vitest";
import { createChatDiagramTransport, forwardChatDiagram } from "../../src/renderer/chat-frame/diagram-transport";
import type { FrameMessage, ShellMessage } from "../../src/renderer/chat-frame/protocol";

const id = "00000000-0000-0000-0000-000000000001";
const source = '{"type":"flowchart"}';
const picture = { svg: '<svg xmlns="http://www.w3.org/2000/svg"/>', ariaLabel: "Flow" };
const stamp = { documentGeneration: "1", surfaceId: "chat" };

afterEach(() => { vi.useRealTimers(); });

it("checks the request ID and source before calling the shell bridge", async () => {
  const send = vi.fn();
  const render = vi.fn().mockResolvedValue(picture);
  const forward = (request: { id?: unknown; source?: unknown }) => forwardChatDiagram(request, () => stamp, send, render);
  await forward({ id: "constructor", source });
  await forward({ id, source: "" });
  expect(render).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  await forward({ id, source });
  expect(render).toHaveBeenCalledExactlyOnceWith(source);
  expect(send).toHaveBeenCalledExactlyOnceWith({ botling: "chatDiagram", id, value: picture });
});

it.each([
  { ...stamp, documentGeneration: "2" },
  { ...stamp, surfaceId: "replacement" },
  null,
])("drops the shell reply if its document changed to %j", async (replacement) => {
  let complete!: (value: unknown) => void;
  const render = new Promise<unknown>(resolve => { complete = resolve; });
  const current = vi.fn().mockReturnValue(stamp);
  const send = vi.fn();
  const job = forwardChatDiagram({ id, source }, current, send, () => render);
  current.mockReturnValue(replacement);
  complete(picture);
  await job;
  expect(send).not.toHaveBeenCalled();
});

it("turns a malformed or rejected shell render into a null reply", async () => {
  const send = vi.fn();
  const forward = (render: () => Promise<unknown>) => forwardChatDiagram({ id, source }, () => stamp, send, render);
  await forward(() => Promise.resolve({ svg: "bad", ariaLabel: "Flow" }));
  await forward(() => Promise.reject(new Error("worker failed")));
  expect(send.mock.calls).toEqual(Array.from({ length: 2 }, () => [{ botling: "chatDiagram", id, value: null }]));
});

function transport() {
  const subscribe = vi.fn<(receive: (message: ShellMessage) => void) => void>();
  const onDisconnect = vi.fn<(callback: () => void) => void>();
  const send = vi.fn<(message: FrameMessage) => boolean>(() => true);
  const render = createChatDiagramTransport(send, subscribe, onDisconnect);
  return {
    render,
    send,
    disconnect: onDisconnect.mock.calls[0]![0],
    receive: subscribe.mock.calls[0]![0],
    requestId: () => {
      const message = send.mock.lastCall?.[0];
      if (message?.botling !== "action" || message.action.type !== "renderChatDiagram" || typeof message.action.id !== "string") throw new Error("Expected a diagram request");
      return message.action.id;
    },
  };
}

it("validates replies and accepts only the ID of a pending request", async () => {
  const { render, receive, requestId } = transport();
  const result = render(source);
  receive({ botling: "chatDiagram", id, value: null });
  receive({ botling: "chatDiagram", id: requestId(), value: picture });
  expect(await result).toEqual(picture);
  const malformed = render(source);
  receive({ botling: "chatDiagram", id: requestId(), value: { ...picture, svg: "bad" } });
  expect(await malformed).toBeNull();
});

it("finishes every wait on disconnect, ignores late replies and allows a new request", async () => {
  vi.useFakeTimers();
  const { render, receive, requestId, disconnect } = transport();
  const first = render(source);
  const oldId = requestId();
  const second = render(source);
  disconnect();
  expect(vi.getTimerCount()).toBe(0);
  expect(await Promise.all([first, second])).toEqual([null, null]);
  const newest = render(source);
  receive({ botling: "chatDiagram", id: oldId, value: null });
  receive({ botling: "chatDiagram", id: requestId(), value: picture });
  expect(await newest).toEqual(picture);
});

it("times out at six seconds and cleans up a refused send immediately", async () => {
  vi.useFakeTimers();
  const { render, send } = transport();
  const finished = vi.fn();
  const wait = render(source).then(finished);
  await vi.advanceTimersByTimeAsync(5_999);
  expect(finished).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(finished).toHaveBeenCalledExactlyOnceWith(null);
  await wait;
  send.mockReturnValue(false);
  expect(await render(source)).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
