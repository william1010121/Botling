// @vitest-environment jsdom
// A long paste on the phone page (web-remote/src/app.ts, paste-view.ts, store.ts; jsdom, no window): it waits as a chip,
// opens in a window over the chat, is kept with the chat's draft, goes out in the computer's tag and never shows as one.
import { afterEach, describe, expect, it, vi } from "vitest";
import { splitCutPasted, splitPasted, withPasted } from "../../builtin-plugins/botling.chat-extras/src/paste-text";
import { RemoteApp, type RemoteChat, type RemoteLine } from "../../web-remote/src/app";
import type { CallResult, HostConnection, HostConnectionOptions, Pairing } from "../../web-remote/src/client";
import { MemoryKeyValue, PageStore, type KeyValue } from "../../web-remote/src/store";
import { until } from "../helpers";

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: 0 };
const bot = (id: string) => ({ id, name: id, role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [] });
const LONG = Array.from({ length: 20 }, (_, i) => `log line ${i + 1}`).join("\n");
const line = (id: string, text: string, over: Partial<RemoteLine> = {}): RemoteLine => ({ id, role: "user", text, time: "", state: "done", cut: false, ...over });

type Args = Record<string, unknown>;

class Host {
  connState = "live" as const;
  calls: Array<{ op: string; args: Args }> = [];
  options!: HostConnectionOptions;
  features = 3;
  longSend = false;
  lines: RemoteLine[] = [];
  answer: (op: string, args: Args) => CallResult | Promise<CallResult> | null = () => null;
  start(): void { this.options.onState?.("live"); }
  stop(): void {}
  resume(): void {}
  call<T>(op: string, args: Args = {}): Promise<CallResult<T>> {
    this.calls.push({ op, args });
    const chat: RemoteChat = { botId: String(args.botId), more: false, running: null, lines: args.botId === "B1" ? this.lines : [] };
    const given = this.answer(op, args) ?? (op === "bots.list" ? { ok: true, result: { bots: [bot("B1"), bot("B2")], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: chat }
        : op === "chat.send" ? { ok: true, result: { key: args.key, state: "done" } } : { ok: false, error: { code: "not_found", message: "no" } });
    return Promise.resolve(given as CallResult<T>);
  }
  sends(): string[] { return this.calls.filter((call) => call.op === "chat.send").map((call) => call.args.text as string); }
}

function mount(kv: KeyValue = new MemoryKeyValue(), setup: (host: Host) => void = () => undefined) {
  const root = document.createElement("div");
  document.body.append(root);
  const host = new Host();
  setup(host);
  const store = new PageStore(kv);
  store.savePairing(pairing);
  let pop = (): void => undefined;
  const entries = { count: 0 };
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true,
    frame: (run) => queueMicrotask(run),
    nav: { push: () => { entries.count++; }, back: (steps = 1) => { entries.count -= steps; pop(); }, onPop: (run) => { pop = run; } },
    connect: (_pairing, options) => { host.options = options; return host as Pick<HostConnection, keyof Host & keyof HostConnection> as HostConnection; },
  });
  app.openChat("B1");
  const get = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector);
  const box = () => get<HTMLTextAreaElement>(".composer-input")!;
  return {
    app, root, host, store, kv, get, box,
    /** The system's back: one entry off, and the page is told. */
    systemBack: () => { entries.count--; pop(); },
    entries,
    type: (words: string) => { box().value = words; box().dispatchEvent(new Event("input")); },
    chip: () => get(".composer .paste-tag .paste-chip"),
    window: () => get(".paste-layer:not([hidden]) .paste-window"),
    over: () => get(".composer .paste-over")?.textContent ?? "",
  };
}

function paste(box: HTMLTextAreaElement, text: string, files: File[] = []): boolean {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { files, getData: () => text } });
  box.dispatchEvent(event);
  return event.defaultPrevented;
}

const click = (el: Element | null) => (el as HTMLElement).click();
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

describe("a long paste on the phone page", () => {
  it("cuts a tagged message into words and paste, also one the computer cut short", () => {
    const sent = withPasted("why?", LONG);
    expect(splitCutPasted(sent)).toEqual(splitPasted(sent));
    for (const end of [3, "\n</pasted-text>".length, 20]) {
      const short = sent.slice(0, -end);
      const got = splitCutPasted(short);
      expect(got.text).toBe("why?");
      expect(LONG.startsWith(got.pasted!)).toBe(true);
      expect(got.pasted).not.toContain("</");
    }
    expect(splitCutPasted("no tag here")).toEqual({ text: "no tag here", pasted: null });
  });

  it("keeps a long paste out of the box as one chip, and leaves a short one and a picture to their own way", async () => {
    const m = mount(undefined, (host) => { host.features = 0; });
    expect(paste(m.box(), "short")).toBe(false);
    expect(m.chip()).toBeNull();
    // Too many characters or too many lines; a computer that takes no pictures makes no difference.
    expect(paste(m.box(), "x".repeat(1_001))).toBe(true);
    expect(m.box().value).toBe("");
    expect(m.chip()!.textContent).toContain("1 lines");
    click(m.get(".paste-remove"));
    expect(m.chip()).toBeNull();
    expect(m.store.paste("H1", "B1")).toBeNull();
    expect(paste(m.box(), LONG.replaceAll("\n", "\r\n"))).toBe(true);
    expect(paste(m.box(), LONG)).toBe(true);
    expect(m.store.paste("H1", "B1")).toBe(`${LONG}\n${LONG}`);
    expect(m.root.querySelectorAll(".composer .paste-chip")).toHaveLength(1);
    expect(m.chip()!.textContent).toContain("40 lines");

    const pictures = mount();
    await until(() => !pictures.get(".plus")!.hidden);
    expect(paste(pictures.box(), LONG, [new File(["x"], "a.png", { type: "image/png" })])).toBe(true);
    expect(pictures.chip()).toBeNull();
  });

  it("opens in a window that shows the text as text, copies it, and closes by button, outside, Escape and Back", async () => {
    const written = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: written } });
    const m = mount();
    const nasty = `<img src=x onerror=alert(1)>\n${LONG}`;
    paste(m.box(), nasty);
    const before = m.entries.count;
    const open = () => { click(m.chip()); expect(m.window()).not.toBeNull(); expect(m.entries.count).toBe(before + 1); };
    const closed = () => { expect(m.window()).toBeNull(); expect(m.entries.count).toBe(before); };
    open();
    expect(m.get(".paste-body")!.textContent).toBe(nasty);
    expect(m.get(".paste-body img")).toBeNull();
    expect(m.get(".paste-stats")!.textContent).toBe(`21 lines · ${nasty.length} chars`);
    for (const name of [".paste-copy", ".paste-expand", ".paste-close"]) expect(m.get(name)!.getAttribute("aria-label")).toBeTruthy();
    click(m.get(".paste-copy"));
    expect(written).toHaveBeenCalledWith(nasty);
    click(m.get(".paste-close"));
    closed();
    open();
    click(m.get(".paste-window"));
    expect(m.window()).not.toBeNull();
    click(m.get(".paste-layer"));
    closed();
    open();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    closed();
    open();
    m.systemBack();
    closed();
    // Back closed the window only.
    expect(m.app.current?.pairing.hostId).toBe("H1");
    expect(m.chip()).not.toBeNull();
    // Another chat takes the window with it.
    open();
    m.app.openChat("B2");
    expect(m.window()).toBeNull();
  });

  it("puts the paste back into the box at the caret, whole and kept, however long", () => {
    const kv = new MemoryKeyValue();
    const m = mount(kv);
    const long = "y".repeat(12_000);
    m.type("before after");
    paste(m.box(), long);
    m.box().setSelectionRange(7, 7);
    click(m.chip());
    click(m.get(".paste-expand"));
    expect(m.window()).toBeNull();
    expect(m.box().value).toBe(`before ${long}after`);
    expect(m.box().selectionStart).toBe(7 + long.length);
    expect(m.chip()).toBeNull();
    expect(m.store.paste("H1", "B1")).toBeNull();
    expect(new PageStore(kv).draft("H1", "B1")).toBe(`before ${long}after`);
  });

  it("is kept with the chat's draft over a chat switch and a reload; a draft of before still loads", () => {
    const kv = new MemoryKeyValue();
    kv.setItem("botling-remote.v1.draft.H1/B1", JSON.stringify("an old draft"));
    const m = mount(kv);
    expect(m.box().value).toBe("an old draft");
    paste(m.box(), LONG);
    m.app.openChat("B2");
    expect(m.chip()).toBeNull();
    expect(m.box().value).toBe("");
    m.app.openChat("B1");
    expect(m.box().value).toBe("an old draft");
    expect(m.chip()!.textContent).toContain("20 lines");
    m.app.pause();
    document.body.replaceChildren();

    const after = mount(kv);
    expect(after.box().value).toBe("an old draft");
    expect(after.chip()!.textContent).toContain("20 lines");
    after.app.openChat("B2");
    paste(after.box(), LONG);
    // Two chats with something kept; removing the computer takes both.
    expect(after.store.drafts("H1")).toBe(2);
    after.app.removeHost("H1");
    expect(after.store.drafts("H1")).toBe(0);
  });

  it("keeps a paste this browser cannot store, and holds the page's reload back for it", () => {
    class Full extends MemoryKeyValue {
      override setItem(key: string, value: string): void { if (key.includes(".paste.")) throw new Error("QuotaExceededError"); super.setItem(key, value); }
    }
    const m = mount(new Full());
    expect(m.app.unsaved).toBe(false);
    paste(m.box(), LONG);
    expect(m.app.unsaved).toBe(true);
    m.app.openChat("B2");
    m.app.openChat("B1");
    expect(m.chip()!.textContent).toContain("20 lines");
    expect(m.store.drafts("H1")).toBe(1);
    click(m.get(".paste-remove"));
    expect(m.app.unsaved).toBe(false);
    m.app.openChat("B2");
    m.app.openChat("B1");
    expect(m.chip()).toBeNull();
    paste(m.box(), LONG);
    expect(m.app.unsaved).toBe(true);
    m.app.removeHost("H1");
    expect(m.app.unsaved).toBe(false);
  });

  it("sends a paste alone, and words with it, in the computer's tag; the sent message shows a chip", async () => {
    // The host takes a message as a line of its chat, as the computer does.
    const m = mount(undefined, (host) => {
      host.answer = (op, args) => { if (op === "chat.send") host.lines = [...host.lines, line(`u${host.lines.length + 1}`, args.text as string)]; return null; };
    });
    await until(() => m.get(".lines .empty.loading") === null);
    paste(m.box(), LONG);
    await m.app.sendMessage();
    expect(m.chip()).toBeNull();
    await until(() => m.host.sends().length === 1);
    expect(m.host.sends()[0]).toBe(withPasted("", LONG));
    expect(m.store.paste("H1", "B1")).toBeNull();
    await until(() => m.get(`[data-line="u1"] .paste-chip`) !== null && m.get("[data-out]") === null);
    m.type("why?");
    paste(m.box(), LONG);
    await m.app.sendMessage();
    await until(() => m.host.sends().length === 2);
    expect(m.host.sends()[1]).toBe(withPasted("why?", LONG));
    await until(() => m.get(`[data-line="u2"] .paste-chip`) !== null && m.get("[data-out]") === null);
    expect(m.get(`[data-line="u2"] .text`)!.textContent).toBe("why?");
    expect(m.get(".lines")!.textContent).not.toContain("pasted-text");
  });

  it("says when words and paste are too long, sends nothing and keeps both", async () => {
    const m = mount();
    const long = "z".repeat(9_000);
    paste(m.box(), long);
    // Said as soon as it is there, before Send.
    expect(m.over()).toContain("8,000");
    m.type("look");
    await m.app.sendMessage();
    expect(m.host.sends()).toHaveLength(0);
    expect(m.get(".notice")!.textContent).toContain("8,000");
    expect(m.box().value).toBe("look");
    expect(m.store.paste("H1", "B1")).toBe(long);
    click(m.get(".paste-remove"));
    expect(m.over()).toBe("");
    // Exactly the most one message takes goes.
    paste(m.box(), "z".repeat(8_000 - withPasted("look", "z").length + 1));
    expect(m.over()).toBe("");
    await m.app.sendMessage();
    await until(() => m.host.sends().length === 1);
    expect(m.host.sends()[0]).toHaveLength(8_000);
  });

  it("gives words and chip back after a refused send, ahead of a paste made meanwhile, and sends them again once", async () => {
    let refuse!: () => void;
    let held = true;
    const m = mount(undefined, (host) => {
      host.answer = (op) => op === "chat.send" && held ? new Promise<CallResult>((resolve) => { refuse = () => resolve({ ok: false, error: { code: "bad_request", message: "no" } }); }) : null;
    });
    m.type("first words");
    paste(m.box(), LONG);
    await m.app.sendMessage();
    await until(() => m.host.sends().length === 1);
    // Pasted while the send is out.
    const later = "w".repeat(1_100);
    paste(m.box(), later);
    held = false;
    refuse();
    await until(() => m.get("[data-out].failed") !== null);
    expect(m.box().value).toBe("first words");
    expect(m.store.paste("H1", "B1")).toBe(`${LONG}\n${later}`);
    expect(m.get("[data-out] .paste-chip")).not.toBeNull();
    expect(m.get(".lines")!.textContent).not.toContain("pasted-text");
    click(m.get(`[data-out] .out-btn[title="Send again"]`));
    await until(() => m.host.sends().length === 2);
    expect(m.host.sends()[1]).toBe(withPasted("first words", LONG));
    // What was pasted meanwhile stays for the next message.
    expect(m.box().value).toBe("");
    expect(m.store.paste("H1", "B1")).toBe(later);
  });

  it("loses nothing when this browser has no room for the message's record", async () => {
    class Full extends MemoryKeyValue {
      full = true;
      override setItem(key: string, value: string): void { if (this.full && key.includes(".unconfirmed.")) throw new Error("QuotaExceededError"); super.setItem(key, value); }
    }
    const kv = new Full();
    let refuse = true;
    const m = mount(kv, (host) => { host.answer = (op) => op === "chat.send" && refuse ? { ok: false, error: { code: "bad_request", message: "no" } } : null; });
    const whole = () => {
      expect(m.box().value).toBe("look");
      expect(m.chip()!.textContent).toContain("20 lines");
      expect(new PageStore(kv).draft("H1", "B1")).toBe("look");
      expect(new PageStore(kv).paste("H1", "B1")).toBe(LONG);
    };
    m.type("look");
    paste(m.box(), LONG);
    await m.app.sendMessage();
    expect(m.host.sends()).toHaveLength(0);
    expect(m.get(".notice")!.textContent).toBeTruthy();
    whole();
    // Room again: it goes, is refused, comes back; "Send again" with no room keeps the bubble, the words and the paste.
    kv.full = false;
    await m.app.sendMessage();
    await until(() => m.get("[data-out].failed") !== null);
    kv.full = true;
    refuse = false;
    click(m.get(`[data-out] .out-btn[title="Send again"]`));
    expect(m.get("[data-out].failed")).not.toBeNull();
    expect(m.host.sends()).toHaveLength(1);
    whole();
  });

  it("drops the refused bubble when its chip is expanded and sent as words, so it cannot go twice", async () => {
    let refuse = true;
    const m = mount(undefined, (host) => { host.answer = (op) => op === "chat.send" && refuse ? { ok: false, error: { code: "bad_request", message: "no" } } : null; });
    paste(m.box(), `${LONG}\n`);
    await m.app.sendMessage();
    await until(() => m.get("[data-out].failed") !== null);
    refuse = false;
    click(m.chip());
    click(m.get(".paste-expand"));
    await m.app.sendMessage();
    await until(() => m.host.sends().length === 2);
    expect(m.host.sends()[1]).toBe(LONG);
    expect(m.get("[data-out].failed")).toBeNull();
  });

  it("keeps a later long message's bubble when the earlier line starts with the same 16,000 characters", async () => {
    const head = "same start ".repeat(1_600);
    const held: Array<(result: CallResult) => void> = [];
    const m = mount(undefined, (host) => {
      host.longSend = true;
      host.answer = (op) => op === "chat.send" ? new Promise<CallResult>((resolve) => held.push(resolve)) : null;
    });
    await until(() => m.get(".composer-input") !== null);
    for (const end of ["first", "second"]) { m.type(head + end); await m.app.sendMessage(); }
    await until(() => held.length === 1);
    // The computer has the first: its line comes (cut), the second is still on its way up.
    m.host.lines = [line("L1", head.slice(0, 16_000), { cut: true })];
    held[0]!({ ok: true, result: { key: m.host.calls.find((call) => call.op === "chat.send")!.args.key, state: "done" } });
    await until(() => held.length === 2 && m.get('[data-line="L1"]') !== null);
    // Drawn again now the second is in flight (one still waiting takes no line, so an older drawing proves nothing).
    m.host.options.onState?.("live");
    expect(m.root.querySelectorAll("[data-out]")).toHaveLength(1);
    expect(m.get("[data-out]")!.textContent).toContain("second");
  });

  it("holds a long message already sent once, or too old, from a computer that no longer says it takes them", async () => {
    const kv = new MemoryKeyValue();
    const long = "z".repeat(9_000);
    const m = mount(kv, (host) => {
      host.longSend = true;
      host.answer = (op) => op === "chat.send" ? { ok: false, error: { code: "unconfirmed", message: "" } }
        : op === "receipt" ? { ok: true, result: { key: "k", state: "unknown" } } : null;
    });
    await until(() => m.get(".composer-input") !== null);
    m.type(long);
    await m.app.sendMessage();
    await until(() => m.host.sends().length === 1);
    expect(m.store.longSend("H1")).toBe(true);
    // The computer goes back to an older agent: the receipt says it never had it, and it is not sent to be refused.
    m.host.longSend = false;
    m.host.options.onState?.("live");
    await until(() => m.get("[data-out]")?.textContent?.includes("takes only 8,000") === true, { timeout: 10_000 });
    expect(m.host.sends()).toHaveLength(1);
    expect(m.store.longSend("H1")).toBe(false);
    // One too old to go by itself: the tap says why, and nothing goes.
    m.store.addUnconfirmed({ key: "old-long-0001", hostId: "H1", botId: "B1", op: "chat.send", text: long, at: Date.now() - 30 * 24 * 3_600_000, unknown: true });
    m.host.options.onState?.("live");
    await until(() => m.get('[data-out="old-long-0001"] .out-btn[title="Send again (same request)"]') !== null);
    click(m.get('[data-out="old-long-0001"] .out-btn[title="Send again (same request)"]'));
    await until(() => m.get(".notice")!.textContent!.includes("8,000 at most"));
    expect(m.host.sends()).toHaveLength(1);
    // Removing the computer forgets what it said.
    m.store.setLongSend("H1", true);
    m.store.removePairing("H1");
    expect(m.store.longSend("H1")).toBe(false);
  });

  it("takes no page-wide key of a second computer under the window", async () => {
    window.matchMedia = ((query: string) => ({ matches: query.includes("min-width"), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    const m = mount();
    paste(m.box(), LONG);
    click(m.chip());
    const before = m.entries.count;
    const key = new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true });
    m.get(".paste-window")!.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false);
    expect(m.entries.count).toBe(before);
    Reflect.deleteProperty(window, "matchMedia");
  });

  it("queues offline, shows no tag in another chat's list of what waits, and comes back when the message is cancelled", async () => {
    const m = mount();
    await until(() => m.get(".lines .empty.loading") === null);
    m.host.options.onState?.("offline");
    m.type("later");
    paste(m.box(), LONG);
    await m.app.sendMessage();
    expect(m.get("[data-out] .paste-chip")).not.toBeNull();
    click(m.get("[data-out] .paste-chip"));
    expect(m.get(".paste-body")!.textContent).toBe(LONG);
    expect(m.get(".paste-expand")).toBeNull();
    click(m.get(".paste-close"));
    m.app.openChat("B2");
    const waiting = m.get(".unconfirmed")!.textContent!;
    expect(waiting).toContain("later");
    expect(waiting).toContain("20 lines");
    expect(waiting).not.toContain("pasted-text");
    m.app.openChat("B1");
    click(m.get(`[data-out] .out-btn[title="Cancel (back to the draft)"]`));
    await until(() => m.store.unconfirmed().length === 0);
    expect(m.box().value).toBe("later");
    expect(m.chip()!.textContent).toContain("20 lines");
  });

  it("gives back a queued message of a chat not open into that chat's draft", async () => {
    const kv = new MemoryKeyValue();
    const m = mount(kv, (host) => { host.answer = (op) => op === "chat.send" ? { ok: false, error: { code: "bad_request", message: "no" } } : null; });
    m.app.openChat("B2");
    new PageStore(kv).addUnconfirmed({ key: "k-paste-000001", hostId: "H1", botId: "B1", op: "chat.send", text: withPasted("look", LONG), at: Date.now(), queued: true });
    m.host.options.onState?.("live");
    await until(() => m.store.unconfirmed().length === 0);
    expect(m.store.draft("H1", "B1")).toBe("look");
    expect(m.store.paste("H1", "B1")).toBe(LONG);
    expect(m.box().value).toBe("");
    expect(m.chip()).toBeNull();
  });

  it("folds a tagged message of the history, cut or not, and copies all of it", async () => {
    const written = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: written } });
    const m = mount(undefined, (host) => {
      host.lines = [line("u1", withPasted("see this", LONG)), line("u2", withPasted("", LONG).slice(0, 80), { cut: true }),
        line("b1", "The tag is <pasted-text> and stays in a reply.", { role: "bot" })];
    });
    await until(() => m.get(`[data-line="u1"] .paste-chip`) !== null);
    const row = m.get(`[data-line="u1"]`)!;
    expect(row.querySelector(".text")!.textContent).toBe("see this");
    expect(row.textContent).not.toContain("pasted-text");
    expect(m.get(`[data-line="u2"] .paste-chip`)).not.toBeNull();
    expect(m.get(`[data-line="u2"]`)!.textContent).not.toContain("pasted-text");
    expect(m.get(`[data-line="b1"]`)!.textContent).toContain("<pasted-text>");
    click(row.querySelector(".paste-chip"));
    expect(m.get(".paste-body")!.textContent).toBe(LONG);
    expect(m.get(".paste-expand")).toBeNull();
    click(m.get(".paste-copy"));
    expect(written).toHaveBeenLastCalledWith(LONG);
    click(m.get(".paste-close"));
    click(row.querySelector(".bubble"));
    click(m.get(`[data-line="u1"] .act[data-act="copy"]`));
    expect(written).toHaveBeenLastCalledWith(`see this\n\n${LONG}`);
  });
});
