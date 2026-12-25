import { expect, it, vi } from "vitest";
import { setHtmlRenderCard } from "../../../Web/src/html-render-card";
import { TransientRead } from "../../../Web/src/transient-read";
import { installHtmlRenderTransport } from "../../src/renderer/chat-frame/html-render-transport";
import { fromShell, toShell } from "../../src/renderer/chat-frame/transport";

vi.mock("../../../Web/src/html-render-card", () => ({ setHtmlRenderCard: vi.fn() }));
vi.mock("../../src/renderer/chat-frame/transport", () => ({
  fromShell: vi.fn(), onTransportDisconnect: vi.fn(), toShell: vi.fn(() => true),
}));

it("settles the card immediately when base64 decoding throws", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("atob", () => { throw new DOMException("Malformed base64", "InvalidCharacterError"); });
  try {
    installHtmlRenderTransport();
    const read = vi.mocked(setHtmlRenderCard).mock.calls[0]![2];
    const receive = vi.mocked(fromShell).mock.calls[0]![0];
    const result = read("bot", "message", "attachment");
    const request = vi.mocked(toShell).mock.calls[0]![0];
    if (request.botling !== "action" || request.action.type !== "readHtmlRender") throw new Error("Missing HTML read request");
    const id = request.action.id;
    if (typeof id !== "string") throw new Error("HTML read request must have a string ID");
    receive({ botling: "htmlRender", id, html: "YWJj" });
    expect(vi.getTimerCount()).toBe(0);
    await expect(result).resolves.toBeNull();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("says an unanswered read failed only for now, so the card asks again", async () => {
  vi.useFakeTimers();
  try {
    installHtmlRenderTransport();
    const read = vi.mocked(setHtmlRenderCard).mock.calls.at(-1)![2];
    const failed = expect(read("bot", "message", "attachment")).rejects.toBeInstanceOf(TransientRead);
    await vi.advanceTimersByTimeAsync(15_000);
    await failed;
  } finally { vi.useRealTimers(); }
});
