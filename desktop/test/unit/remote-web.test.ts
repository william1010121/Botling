// @vitest-environment jsdom
// Remote v1's page (web-remote/src/app.ts, store.ts) over a scripted host connection, jsdom only (no window, no focus
// taken). Delivery rules: a receipt the host does not know never counts as "not delivered" (the action stays unconfirmed,
// nothing is resent, the draft is untouched); receipts are not asked for an action whose call is still out (a change
// notice while sending); a decision tapped twice goes out once; two tabs keep their records apart and settle one once;
// a refusal reads in the page's words; a message may be sent again only under its own key.
import { afterEach, describe, expect, it } from "vitest";
import { RemoteApp, type RemoteChat } from "../../web-remote/src/app";
import type { CallResult, HostConnection, HostConnectionOptions, Pairing } from "../../web-remote/src/client";
import { localLock, MemoryKeyValue, PageStore, type KeyValue, type LockFn } from "../../web-remote/src/store";

interface Sent { op: string; args: Record<string, unknown>; answer: (result: CallResult) => void }

/** A host connection the test answers by hand (or by `auto`). */
class ScriptedHost {
  connState: "live" | "connecting" | "offline" | "revoked" = "live";
  sent: Sent[] = [];
  options!: HostConnectionOptions;
  auto: (op: string, args: Record<string, unknown>) => CallResult | null = () => null;
  constructor(readonly pairing: Pairing) {}
  start(): void { this.options.onState?.("live"); }
  stop(): void {}
  resume(): void {}
  call<T>(op: string, args: Record<string, unknown> = {}): Promise<CallResult<T>> {
    return new Promise((resolve) => {
      const answer = (result: CallResult) => resolve(result as CallResult<T>);
      const now = this.auto(op, args);
      if (now) { this.sent.push({ op, args, answer: () => undefined }); answer(now); return; }
      this.sent.push({ op, args, answer });
    });
  }
  ops(op: string): Sent[] { return this.sent.filter((item) => item.op === op); }
}

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: 0 };
const chat: RemoteChat = {
  botId: "B1", more: false, running: null,
  lines: [{ id: "q1", role: "bot", text: "Which way?", time: "", state: "done", cut: false, choices: [{ label: "Fast", detail: null, recommended: false }, { label: "Slow", detail: null, recommended: false }], chosen: null, answerable: true }],
};

const bot = (id: string, name: string, over: Record<string, unknown> = {}) => ({ id, name, role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [], ...over });
const defaultAuto = (op: string): CallResult | null => op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha")], waiting: [] } }
  : op === "chat.read" ? { ok: true, result: chat } : null;

interface MountOptions { pairings?: Pairing[]; fragment?: string; confirm?: (text: string) => boolean; auto?: (hostId: string) => ScriptedHost["auto"] }

function mount(kv: KeyValue = new MemoryKeyValue(), options: MountOptions = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const hosts = new Map<string, ScriptedHost>();
  const store = new PageStore(kv);
  for (const item of options.pairings ?? [pairing]) store.savePairing(item);
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => options.fragment ?? "", listGapMs: 0,
    ...(options.confirm ? { confirm: options.confirm } : {}),
    connect: (p, connOptions) => {
      const host = new ScriptedHost(p);
      host.options = connOptions;
      host.auto = options.auto?.(p.hostId) ?? defaultAuto;
      hosts.set(p.hostId, host);
      return host as unknown as HostConnection;
    },
  });
  return { app, root, store, kv, host: () => hosts.get("H1")!, hosts };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => { document.body.replaceChildren(); });

describe("remote v1 page: delivery", () => {
  it("keeps an action the host has no record of unconfirmed: no resend, draft untouched", async () => {
    const { app, store, host } = mount();
    store.addUnconfirmed({ key: "k-unknown-1", hostId: "H1", botId: "B1", op: "chat.send", text: "hello", at: 1 });
    host().auto = (op, args) => op === "receipt" ? { ok: true, result: { key: args.key, state: "unknown" } } : null;
    await app.checkReceipts(app.hosts.get("H1")!);
    expect(store.unconfirmed()).toMatchObject([{ key: "k-unknown-1", unknown: true }]);
    expect(store.draft("H1", "B1")).toBe("");
    expect(host().ops("chat.send")).toHaveLength(0);
  });

  it("does not ask the receipt of an action still being sent when a change notice comes in", async () => {
    const { app, store, host } = mount();
    app.openChat("B1");
    await flush();
    const composer = document.querySelector<HTMLTextAreaElement>(".composer-input")!;
    composer.value = "on its way";
    const sending = app.sendMessage();
    await flush();
    const [send] = host().ops("chat.send");
    expect(send).toBeTruthy();
    const key = send!.args.key as string;
    // A notice while the action is out (the host's checks may still be waiting on botlingd).
    host().options.onChanged?.(null);
    await flush();
    expect(host().ops("receipt").map((item) => item.args.key)).not.toContain(key);
    expect(store.unconfirmed().map((item) => item.key)).toEqual([key]);
    send!.answer({ ok: true, result: { key, state: "done" } });
    await sending;
    expect(store.unconfirmed()).toEqual([]);
    expect(store.draft("H1", "B1")).toBe("");
  });

  it("sends a decision tapped twice once, and says an already-answered refusal in the page's words", async () => {
    const { app, root, store, host } = mount();
    app.openChat("B1");
    await flush();
    const first = app.choose(chat.lines[0]!, 0);
    const second = app.choose(chat.lines[0]!, 1);
    await flush();
    expect(host().ops("chat.choose")).toHaveLength(1);
    host().ops("chat.choose")[0]!.answer({ ok: false, error: { code: "already_answered", message: "This question was already answered." } });
    await Promise.all([first, second]);
    expect(store.unconfirmed()).toEqual([]);
    expect(root.querySelector(".notice")?.textContent).toMatch(/Already answered on the computer/);
  });

  it("sends an unknown message again only under its own key, on request", async () => {
    const { app, store, host } = mount();
    store.addUnconfirmed({ key: "k-again-0001", hostId: "H1", botId: "B1", op: "chat.send", text: "again", at: 1, unknown: true });
    host().auto = (op, args) => op === "chat.send" ? { ok: true, result: { key: args.key, state: "done" } } : null;
    await app.resendSame(app.hosts.get("H1")!, store.unconfirmed()[0]!);
    expect(host().ops("chat.send").map((item) => item.args)).toEqual([{ botId: "B1", text: "again", key: "k-again-0001" }]);
    expect(store.unconfirmed()).toEqual([]);
  });

  it("keeps two tabs' records apart", () => {
    const kv = new MemoryKeyValue();
    const tabA = new PageStore(kv);
    const tabB = new PageStore(kv);
    // Tab A lists, tab B adds, tab A adds: with one shared list A would have written B's item away.
    expect(tabA.unconfirmed()).toEqual([]);
    tabB.addUnconfirmed({ key: "from-b", hostId: "H1", botId: "B1", op: "chat.send", text: "b", at: 1 });
    tabA.addUnconfirmed({ key: "from-a", hostId: "H1", botId: "B1", op: "chat.send", text: "a", at: 2 });
    tabA.setDraft("H1", "B1", "draft a");
    tabB.setDraft("H1", "B2", "draft b");
    expect(tabB.unconfirmed().map((item) => item.key)).toEqual(["from-b", "from-a"]);
    expect([tabA.draft("H1", "B1"), tabA.draft("H1", "B2")]).toEqual(["draft a", "draft b"]);
    tabA.removePairing("H1");
    expect(tabB.unconfirmed()).toEqual([]);
    expect(tabB.drafts("H1")).toBe(0);
  });

  it("settles an action two tabs check at once a single time, under its lock, and never brings it back as unknown", async () => {
    const kv = new MemoryKeyValue();
    const shared = localLock();
    const names: string[] = [];
    const lock: LockFn = (name, fn) => { names.push(name); return shared(name, fn); };
    const tabA = new PageStore(kv, lock);
    const tabB = new PageStore(kv, lock);
    tabA.addUnconfirmed({ key: "both-tabs-01", hostId: "H1", botId: "B1", op: "chat.send", text: "words", at: 1 });
    const restored: string[] = [];
    // Tab A learns "failed" (words go back), tab B learns "unknown" for the same action at the same moment.
    const [a, b, c] = await Promise.all([
      tabA.settle("both-tabs-01", (item) => restored.push(item.text)),
      tabB.markUnknown("both-tabs-01"),
      tabB.settle("both-tabs-01", (item) => restored.push(item.text)),
    ]);
    expect([a, b, c]).toEqual([true, undefined, false]);
    expect(restored).toEqual(["words"]);
    expect(tabB.unconfirmed()).toEqual([]);
    expect(names).toEqual(["botling-remote.v1.unconfirmed.both-tabs-01", "botling-remote.v1.unconfirmed.both-tabs-01", "botling-remote.v1.unconfirmed.both-tabs-01"]);
  });

  it("without Web Locks, two tabs both settling one failed message put its words back once", async () => {
    const kv = new MemoryKeyValue();
    // Tab B read the record before tab A took it off (no lock across tabs): it still sees it afterwards.
    const stale = new Map<string, string>();
    const tabB: KeyValue = {
      getItem: (key) => stale.get(key) ?? kv.getItem(key), setItem: (key, value) => kv.setItem(key, value),
      removeItem: (key) => { stale.delete(key); kv.removeItem(key); },
      key: (index) => [...new Set([...kv.map.keys(), ...stale.keys()])][index] ?? null,
      get length() { return new Set([...kv.map.keys(), ...stale.keys()]).size; },
    };
    const a = mount(kv);
    const b = mount(tabB);
    a.store.addUnconfirmed({ key: "k-nolock-001", hostId: "H1", botId: "B1", op: "chat.send", text: "lost words", at: 1 });
    a.store.setDraft("H1", "B1", "typed later");
    for (const key of kv.map.keys()) if (key.includes("unconfirmed.")) stale.set(key, kv.getItem(key)!);
    const failed = (op: string, args: Record<string, unknown>): CallResult | null =>
      op === "receipt" ? { ok: true, result: { key: args.key, state: "failed", error: { code: "forbidden", message: "Refused." } } } : null;
    a.host().auto = failed;
    b.host().auto = failed;
    await a.app.checkReceipts(a.app.hosts.get("H1")!);
    await b.app.checkReceipts(b.app.hosts.get("H1")!);
    expect(a.store.draft("H1", "B1")).toBe("lost words\ntyped later");
    expect(a.store.unconfirmed()).toEqual([]);
    expect([...a.host().sent, ...b.host().sent].filter((item) => item.op === "chat.send")).toEqual([]);
  });
});

/** Gives `main` the scroll box of a phone screen (jsdom lays nothing out). */
function scrollBox(root: HTMLElement, height = 1000, view = 300): HTMLElement {
  const main = root.querySelector<HTMLElement>(".main")!;
  Object.defineProperty(main, "scrollHeight", { configurable: true, get: () => height });
  Object.defineProperty(main, "clientHeight", { configurable: true, get: () => view });
  let top = 0;
  Object.defineProperty(main, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = value; } });
  return main;
}

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitingQ1 = { botId: "B1", messageId: "q1", text: "Which way?", at: null, answerable: true };

describe("remote v1 page: phone UI", () => {
  it("keeps the composer and the pairing field through background updates: focus stays, nothing is replaced", async () => {
    const link = Buffer.from(JSON.stringify({ v: 1, relayRoom: "r".repeat(43), hostId: "H9", hostName: "Other", secret: "s".repeat(43) })).toString("base64url");
    const { app, root, host } = mount(undefined, { fragment: `#pair=${link}` });
    const name = root.querySelector<HTMLInputElement>(".pair-name")!;
    name.focus();
    name.value = "Pixel";
    await app.loadHost(app.hosts.get("H1")!);
    host().options.onChanged?.(["B1"]);
    await flush();
    expect(root.querySelector(".pair-name")).toBe(name);
    expect(document.activeElement).toBe(name);
    expect(name.value).toBe("Pixel");
    app.openChat("B1");
    await flush();
    const composer = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
    composer.focus();
    composer.value = "half typed";
    host().options.onChanged?.(["B1"]);
    await app.loadHost(app.hosts.get("H1")!);
    await later(200);
    expect(root.querySelector(".composer-input")).toBe(composer);
    expect(document.activeElement).toBe(composer);
    expect(composer.value).toBe("half typed");
  });

  it("does not send while an IME composition is going on", async () => {
    const { app, root, host } = mount();
    app.openChat("B1");
    await flush();
    const composer = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
    composer.value = "ni hao";
    composer.dispatchEvent(new Event("compositionstart"));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    await app.sendMessage();
    root.querySelector<HTMLButtonElement>(".send")!.click();
    await flush();
    expect(host().ops("chat.send")).toHaveLength(0);
    composer.dispatchEvent(new Event("compositionend"));
    host().auto = (op, args) => op === "chat.send" ? { ok: true, result: { key: args.key, state: "done" } } : defaultAuto(op);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    await flush();
    expect(host().ops("chat.send").map((item) => item.args.text)).toEqual(["ni hao"]);
  });

  it("opens a chat at its newest line and leaves the reader where they are on later updates", async () => {
    const { app, root, host } = mount();
    const main = scrollBox(root);
    app.openChat("B1");
    await flush();
    expect(main.scrollTop).toBe(1000);
    main.scrollTop = 200; // reading older lines
    host().options.onChanged?.(["B1"]);
    await later(200);
    expect(host().ops("chat.read").length).toBeGreaterThanOrEqual(2);
    expect(main.scrollTop).toBe(200);
  });

  it("jumps to a waiting question and stays there through redraws; one further back than the lines shown is said plainly", async () => {
    const seen: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) { seen.push((this as HTMLElement).dataset.line ?? ""); };
    try {
      const { app, root, host } = mount(undefined, { auto: () => (op) => op === "bots.list"
        ? { ok: true, result: { bots: [bot("B1", "alpha")], waiting: [waitingQ1, { ...waitingQ1, messageId: "far-back", text: "Long ago?" }] } } : defaultAuto(op) });
      const main = scrollBox(root);
      await app.loadHost(app.hosts.get("H1")!);
      root.querySelector<HTMLButtonElement>(".waiting-item")!.click();
      await flush();
      expect(seen).toEqual(["q1"]);
      expect(root.querySelector("[data-line='q1']")!.classList.contains("flash")).toBe(true);
      expect(host().ops("chat.read").at(-1)!.args.limit).toBe(80);
      main.scrollTop = 400; // where the jump put it
      host().options.onChanged?.(["B1"]);
      await later(200);
      expect(seen).toEqual(["q1"]);
      expect(main.scrollTop).toBe(400);
      app.tab = "waiting";
      app.render();
      [...root.querySelectorAll<HTMLButtonElement>(".waiting-item")].find((el) => el.textContent?.includes("Long ago?"))!.click();
      await flush();
      expect(root.querySelector(".notice")?.textContent).toMatch(/further back/);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("reads a chat and a bot list one at a time with at most one more, and drops an answer for a chat no longer shown", async () => {
    const { app, host } = mount();
    host().auto = () => null; // answered by hand
    app.openChat("B1");
    await flush();
    void app.readChat(); void app.readChat(); void app.readChat();
    expect(host().ops("chat.read")).toHaveLength(1);
    host().ops("chat.read")[0]!.answer({ ok: true, result: chat });
    await flush();
    expect(host().ops("chat.read")).toHaveLength(2);
    host().ops("chat.read")[1]!.answer({ ok: true, result: chat });
    await flush();
    expect(host().ops("chat.read")).toHaveLength(2);
    // A read still out when the chat is left: its answer is dropped.
    void app.readChat();
    await flush();
    app.closeChat();
    host().ops("chat.read")[2]!.answer({ ok: true, result: chat });
    await flush();
    expect(app.chat).toBeNull();
    const h1 = app.hosts.get("H1")!;
    void app.loadHost(h1); void app.loadHost(h1); void app.loadHost(h1);
    await flush();
    expect(host().ops("bots.list")).toHaveLength(1);
    host().ops("bots.list")[0]!.answer({ ok: true, result: { bots: [bot("B1", "alpha")], waiting: [] } });
    await flush();
    expect(host().ops("bots.list")).toHaveLength(2);
  });

  it("reads waiting questions and progress again after an answer and after a change to the open chat", async () => {
    const { app, host } = mount();
    host().auto = (op, args) => op === "chat.choose" ? { ok: true, result: { key: args.key, state: "done" } } : defaultAuto(op);
    app.openChat("B1");
    await flush();
    const before = host().ops("bots.list").length;
    await app.choose(chat.lines[0]!, 0);
    await flush();
    expect(host().ops("bots.list").length).toBe(before + 1);
    host().options.onChanged?.(["B1"]);
    await later(200);
    expect(host().ops("bots.list").length).toBe(before + 2);
  });

  it("gathers every host's waiting questions with badges; a tap opens the right host; approvals are for the computer", async () => {
    const h2: Pairing = { ...pairing, hostId: "H2", hostName: "Laptop", room: "q".repeat(43) };
    const { app, root, hosts } = mount(undefined, { pairings: [pairing, h2], auto: (hostId) => (op) => op === "bots.list"
      ? { ok: true, result: hostId === "H1"
        ? { bots: [bot("B1", "alpha", { approvals: 2 })], waiting: [waitingQ1] }
        : { bots: [bot("B1", "alpha on laptop")], waiting: [{ ...waitingQ1, text: "Laptop asks" }, { ...waitingQ1, messageId: "q2", text: "Laptop again" }] } }
      : defaultAuto(op) });
    await app.loadHost(app.hosts.get("H1")!);
    await app.loadHost(app.hosts.get("H2")!);
    const groups = [...root.querySelectorAll(".waiting-host")];
    expect(groups.map((group) => group.querySelector(".waiting-host-head")!.textContent)).toEqual(["Studio1", "Laptop2"]);
    expect(root.querySelector(".tabs .badge")?.textContent).toBe("3");
    expect(root.querySelector(".waiting-item.approval")?.textContent).toMatch(/2 tool approvals: handle them on the computer/);
    [...root.querySelectorAll<HTMLButtonElement>(".waiting-item")].find((el) => el.textContent?.includes("Laptop asks"))!.click();
    await flush();
    expect([app.hostId, app.botId, app.tab]).toEqual(["H2", "B1", "chat"]);
    expect(hosts.get("H2")!.ops("chat.read")).toHaveLength(1);
    expect(hosts.get("H1")!.ops("chat.read")).toHaveLength(0);
    // Only the visible pane is drawn: progress was never shown.
    expect(root.querySelector(".pane-progress")!.childElementCount).toBe(0);
  });

  it("goes back to the bot list on a phone", async () => {
    const { app, root } = mount();
    await app.loadHost(app.hosts.get("H1")!);
    app.openChat("B1");
    await flush();
    root.querySelector<HTMLButtonElement>(".back")!.click();
    expect(app.botId).toBeNull();
    expect(root.querySelector(".pane-chat")!.classList.contains("no-bot")).toBe(true);
    expect(root.querySelector(".pick .bot")?.textContent).toContain("alpha");
  });

  it("removes a host only when asked, with its drafts and unconfirmed actions on this device", async () => {
    const asked: string[] = [];
    let answer = false;
    const { app, root, store } = mount(undefined, { confirm: (text) => { asked.push(text); return answer; } });
    store.setDraft("H1", "B1", "draft");
    store.addUnconfirmed({ key: "k-remove-001", hostId: "H1", botId: "B1", op: "chat.send", text: "x", at: 1 });
    app.render();
    root.querySelector<HTMLButtonElement>(".host-remove")!.click();
    expect(asked[0]).toMatch(/1 draft\(s\) and 1 unconfirmed/);
    expect(store.pairings()).toHaveLength(1);
    answer = true;
    root.querySelector<HTMLButtonElement>(".host-remove")!.click();
    expect(store.pairings()).toEqual([]);
    expect(store.drafts("H1")).toBe(0);
    expect(store.unconfirmed()).toEqual([]);
    expect(app.hosts.size).toBe(0);
  });

  it("keeps notices, picks and decisions with their own host", async () => {
    const h2: Pairing = { ...pairing, hostId: "H2", hostName: "Laptop", room: "q".repeat(43) };
    const { app, root, hosts } = mount(undefined, { pairings: [pairing, h2] });
    app.openChat("B1");
    await flush();
    const first = app.choose(chat.lines[0]!, 0);
    await flush();
    hosts.get("H1")!.ops("chat.choose")[0]!.answer({ ok: false, error: { code: "already_answered", message: "x" } });
    await first;
    expect(root.querySelector(".notice")?.textContent).toMatch(/Already answered/);
    app.selectHost("H2");
    expect(root.querySelector(".notice")).toBeNull();
    // The same message id on the other host is its own line: a decision there is not held by H1's.
    app.openChat("B1");
    await flush();
    void app.choose(chat.lines[0]!, 1);
    await flush();
    expect(hosts.get("H2")!.ops("chat.choose")).toHaveLength(1);
    app.selectHost("H1");
    expect(root.querySelector(".notice")?.textContent).toMatch(/Already answered/);
  });
});
