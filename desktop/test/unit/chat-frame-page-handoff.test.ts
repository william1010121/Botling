// @vitest-environment jsdom
// A component frame's page is handed to the shell (`botling: "page"`), which has main serve it. A refused or lost hand-over used to
// leave the frame without a src for good (a blank placeholder the chat page thought was built), and a frame that loads again after
// main dropped its page got "Not found". The frame now asks again, and asks again when it is reloaded.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const wire = vi.hoisted(() => ({ sent: [] as any[], receive: [] as ((message: any) => void)[], accept: true, unbound: [] as ((packet: any) => void)[] }));
vi.mock("../../src/renderer/chat-frame/transport", () => ({
  toShell: (message: any) => { if (!wire.accept) return false; wire.sent.push(message); return true; },
  fromShell: (receive: (message: any) => void) => { wire.receive.push(receive); return () => undefined; },
  nativeChat: { subscribe: (receive: (packet: any) => void) => { wire.unbound.push(receive); return () => undefined; } },
}));
import { editorMessageAllowed } from "../../src/editor-host-wire";
import "../../src/renderer/chat-frame/component-frames";

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
const answer = async (id: number, url: string | null) => { wire.receive.forEach((receive) => receive({ botling: "page", id, url })); await flush(); };
const frame = () => {
  const element = document.createElement("iframe");
  element.setAttribute("sandbox", "allow-scripts");
  document.body.append(element);
  return element;
};
const pages = () => wire.sent.filter((message) => message.botling === "page");

beforeEach(() => {
  vi.useFakeTimers();
  wire.sent.length = 0;
  wire.accept = true;
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("a component frame's page hand-over", () => {
  it("is asked again when the shell refused it, and the frame gets its src", async () => {
    const element = frame();
    wire.accept = false;
    element.srcdoc = "<p>one</p>";
    await flush();
    expect(element.getAttribute("src")).toBeNull();
    wire.accept = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pages()).toHaveLength(1);
    await answer(pages()[0].id, "botling-card://page/aaa");
    expect(element.getAttribute("src")).toBe("botling-card://page/aaa");
  });

  it("is asked again when the chat was unbound while it waited", async () => {
    const element = frame();
    element.srcdoc = "<p>one</p>";
    await flush();
    expect(pages()).toHaveLength(1);
    wire.unbound.forEach((receive) => receive({ unbound: true }));
    await flush();
    expect(element.getAttribute("src")).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pages()).toHaveLength(2);
    await answer(pages()[1].id, "botling-card://page/bbb");
    expect(element.getAttribute("src")).toBe("botling-card://page/bbb");
  });

  it("is asked again when main answered with no url", async () => {
    const element = frame();
    element.srcdoc = "<p>one</p>";
    await flush();
    await answer(pages()[0].id, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pages()).toHaveLength(2);
    await answer(pages()[1].id, "botling-card://page/ccc");
    expect(element.getAttribute("src")).toBe("botling-card://page/ccc");
  });

  it("gives up after a few tries", async () => {
    const element = frame();
    wire.accept = false;
    element.srcdoc = "<p>one</p>";
    await flush();
    let tries = 0;
    wire.accept = true;
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      for (const message of pages().slice(tries)) await answer(message.id, null);
      tries = pages().length;
    }
    expect(pages().length).toBeGreaterThan(1);
    expect(pages().length).toBeLessThanOrEqual(6);
    expect(element.getAttribute("src")).toBeNull();
  });

  it("does not ask again for a page the frame was given a newer one for", async () => {
    const element = frame();
    wire.accept = false;
    element.srcdoc = "<p>old</p>";
    await flush();
    element.srcdoc = "<p>new</p>";
    await flush();
    wire.accept = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pages().map((message) => message.html)).toEqual(["<p>new</p>"]);
  });

  it("is asked for again when the frame reloads (main may have dropped its page), and moves to the new url only if there is one", async () => {
    const element = frame();
    element.srcdoc = "<p>one</p>";
    await flush();
    await answer(pages()[0].id, "botling-card://page/aaa");
    // Its own first load is no reload.
    element.dispatchEvent(new Event("load"));
    await flush();
    expect(pages()).toHaveLength(1);
    // Moved in the page: it loads again. Main still has the page: the same url, nothing more to do.
    element.dispatchEvent(new Event("load"));
    await flush();
    expect(pages()).toHaveLength(2);
    expect(pages()[1].html).toBe("<p>one</p>");
    await answer(pages()[1].id, "botling-card://page/aaa");
    expect(element.getAttribute("src")).toBe("botling-card://page/aaa");
    // Loaded again after main dropped it (it showed "Not found"): a new url.
    element.dispatchEvent(new Event("load"));
    await flush();
    expect(pages()).toHaveLength(3);
    await answer(pages()[2].id, "botling-card://page/zzz");
    expect(element.getAttribute("src")).toBe("botling-card://page/zzz");
    // The load of that new url is its own first load again.
    element.dispatchEvent(new Event("load"));
    await flush();
    expect(pages()).toHaveLength(3);
  });
});

describe("the editor wire carries the pages real components have", () => {
  it("lets a page of more than 200 000 characters through (the library's inline-chart alone is about 214 000, a token board with its data 300 000) and still stops one over the wire's size", () => {
    expect(editorMessageAllowed("up", { botling: "page", id: 1, html: "x".repeat(214_038) })).toBe(true);
    expect(editorMessageAllowed("up", { botling: "page", id: 1, html: "x".repeat(303_603) })).toBe(true);
    expect(editorMessageAllowed("up", { botling: "page", id: 1, html: "x".repeat(1024 * 1024 + 1) })).toBe(false);
    // Bytes count, not characters: a page of 400 000 three-byte characters is over the wire's size.
    expect(editorMessageAllowed("up", { botling: "page", id: 1, html: "字".repeat(400_000) })).toBe(false);
  });
});
