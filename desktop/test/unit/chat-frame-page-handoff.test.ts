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

  // Every try is answered `null` at once, so the whole schedule (0.5 + 1.5 + 4 + 10 + 30 s) runs without a gap.
  const giveUp = async (element: HTMLIFrameElement, html: string, answerWith: string | null = null) => {
    element.srcdoc = html;
    for (let i = 0; i < 6; i++) {
      await flush();
      const last = pages().at(-1);
      if (last) await answer(last.id, answerWith);
      await vi.advanceTimersByTimeAsync(31_000);
    }
  };

  it("tries exactly five more times (6 asks in all) and no more", async () => {
    const element = frame();
    await giveUp(element, "<p>one</p>");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(pages()).toHaveLength(6);
  });

  it("shows a short visible note with the reason in the frame once the tries are used up, not a blank box", async () => {
    const element = frame();
    await giveUp(element, "<p>one</p>");
    expect(element.getAttribute("src")).toBeNull();
    const note = element.getAttribute("srcdoc")!;
    expect(note).toContain("卡片載入失敗");
    expect(note).toContain("主程式沒有提供頁面");
    expect(note).not.toContain("<p>one</p>");
    // Not before the last try.
    const early = frame();
    early.srcdoc = "<p>two</p>";
    await flush();
    await answer(pages().at(-1)!.id, null);
    expect(early.getAttribute("srcdoc")).toBeNull();
  });

  it("names why: the shell refused the page (with its size), or the chat was unbound", async () => {
    const refused = frame();
    wire.accept = false;
    refused.srcdoc = "x".repeat(2_500);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refused.getAttribute("srcdoc")).toContain("卡片載入失敗");
    expect(refused.getAttribute("srcdoc")).toContain("連線未就緒，或頁面太大：3 KB");
    wire.accept = true;
    const cut = frame();
    cut.srcdoc = "<p>y</p>";
    for (let i = 0; i < 6; i++) {
      await flush();
      wire.unbound.forEach((receive) => receive({ unbound: true }));
      await vi.advanceTimersByTimeAsync(31_000);
    }
    expect(cut.getAttribute("srcdoc")).toContain("連線中斷");
  });

  it("keeps quiet when a reload's hand-over fails (the frame shows its page or the browser's own Not found), and the next reload tries again", async () => {
    const element = frame();
    element.srcdoc = "<p>one</p>";
    await flush();
    await answer(pages()[0].id, "botling-card://page/aaa");
    element.dispatchEvent(new Event("load"));
    element.dispatchEvent(new Event("load"));
    for (let i = 0; i < 6; i++) {
      await flush();
      await answer(pages().at(-1)!.id, null);
      await vi.advanceTimersByTimeAsync(31_000);
    }
    expect(pages()).toHaveLength(7);
    expect(element.hasAttribute("srcdoc")).toBe(false);
    expect(element.getAttribute("src")).toBe("botling-card://page/aaa");
    element.dispatchEvent(new Event("load"));
    await flush();
    expect(pages()).toHaveLength(8);
  });

  it("does not serve an older page that is answered after a newer one was given", async () => {
    const element = frame();
    element.srcdoc = "<p>old</p>";
    await flush();
    element.srcdoc = "<p>new</p>";
    await flush();
    const [old, fresh] = pages();
    await answer(old.id, "botling-card://page/old");
    expect(element.getAttribute("src")).toBeNull();
    await answer(fresh.id, "botling-card://page/new");
    expect(element.getAttribute("src")).toBe("botling-card://page/new");
  });

  it("shows the note when a new page given to a frame that had loaded another one cannot be handed over (not the old card's page)", async () => {
    const element = frame();
    element.srcdoc = "<p>one</p>";
    await flush();
    await answer(pages()[0].id, "botling-card://page/aaa");
    element.dispatchEvent(new Event("load"));
    element.srcdoc = "<p>two</p>";
    for (let i = 0; i < 6; i++) {
      await flush();
      await answer(pages().at(-1)!.id, null);
      await vi.advanceTimersByTimeAsync(31_000);
    }
    expect(element.getAttribute("srcdoc")).toContain("卡片載入失敗");
  });

  it("listens for the frame's loads once, however many pages the frame is given (a second listener would take the first load for a reload)", async () => {
    const element = frame();
    element.srcdoc = "<p>one</p>";
    await flush();
    await answer(pages()[0].id, "botling-card://page/aaa");
    element.srcdoc = "<p>two</p>";
    await flush();
    await answer(pages()[1].id, "botling-card://page/bbb");
    element.dispatchEvent(new Event("load"));
    await flush();
    expect(pages()).toHaveLength(2);
  });

  it("does not set the same src again when a reload is answered with the url the frame has (that would load it again, for ever)", async () => {
    const element = frame();
    element.srcdoc = "<p>one</p>";
    await flush();
    await answer(pages()[0].id, "botling-card://page/aaa");
    element.dispatchEvent(new Event("load"));
    const set = vi.spyOn(element, "setAttribute");
    element.dispatchEvent(new Event("load"));
    await flush();
    await answer(pages()[1].id, "botling-card://page/aaa");
    expect(set).not.toHaveBeenCalled();
  });

  it("takes the note away when the frame is given a page again that does get served", async () => {
    const element = frame();
    await giveUp(element, "<p>one</p>");
    expect(element.getAttribute("srcdoc")).toContain("卡片載入失敗");
    element.srcdoc = "<p>two</p>";
    expect(element.hasAttribute("srcdoc")).toBe(false);
    await flush();
    await answer(pages().at(-1)!.id, "botling-card://page/ok");
    expect(element.getAttribute("src")).toBe("botling-card://page/ok");
    expect(element.hasAttribute("srcdoc")).toBe(false);
  });

  it("does not run two tries at once when the same page is given again, or when A, B, A are given in turn", async () => {
    const element = frame();
    wire.accept = false;
    element.srcdoc = "<p>a</p>";
    element.srcdoc = "<p>b</p>";
    element.srcdoc = "<p>a</p>";
    await flush();
    wire.accept = true;
    await vi.advanceTimersByTimeAsync(600);
    expect(pages()).toHaveLength(1);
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
    // The page's own cap is 1 000 000 characters (less than the wire's 1 MiB of bytes, so only it can refuse these two).
    expect(editorMessageAllowed("up", { botling: "page", id: 1, html: "x".repeat(1_000_000) })).toBe(true);
    expect(editorMessageAllowed("up", { botling: "page", id: 1, html: "x".repeat(1_000_001) })).toBe(false);
    expect(editorMessageAllowed("up", { botling: "page", id: 1, html: "x".repeat(1024 * 1024 + 1) })).toBe(false);
    // Bytes count, not characters: a page of 400 000 three-byte characters is over the wire's size.
    expect(editorMessageAllowed("up", { botling: "page", id: 1, html: "字".repeat(400_000) })).toBe(false);
  });
});
