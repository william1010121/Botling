// @vitest-environment jsdom
// Remote v1's page (web-remote/src/app.ts, store.ts) over a scripted host connection, jsdom only (no window, no focus
// taken). Delivery rules: a receipt the host does not know never counts as "not delivered" (the action stays unconfirmed,
// nothing is resent, the draft is untouched); receipts are not asked for an action whose call is still out (a change
// notice while sending); a decision tapped twice goes out once; two tabs keep their records apart and settle one once;
// a refusal reads in the page's words; a message may be sent again only under its own key. Phone UI: each chat has its
// own composer (a retired one's late events write and send nothing; words come back only to their own chat; a removed
// host's never come back); refusals from the relay mark the device revoked only after at least three over at least 10 s; composing blocks sending and says so; background reads at most once a second (fake clock);
// unchanged lines are not rebuilt and a changed one is changed in place; a line in view stays put when lines above it go (laid-out rows of 100 px); the page
// follows the visual viewport; the shortcuts are Ctrl/Cmd+Enter. Without notices (a bot never opened, an open chat
// the agent no longer follows): while the page is visible, each live host's bot list is read again `syncMs` after its
// last list read, and the open chat on its own deadline, `syncMs` after its own last read, however often another bot's
// notices come and whether the list keeps failing; failed reads are tried again after a doubling, bounded wait; reads
// never overlap; never while hidden, at once (once) when the page comes back, per host only, and a removed or dropped
// host's timers go with it (fake clock). The backoff from the first failure is 5, 10, 20, 30, 30 s for the list and the
// chat alike, and a success puts it back to 30 s (the next failure starts at 5 s again). A chat left (another chat, another
// host, closed) or whose host is connecting is never read again on a timer, and its late answer starts no timer.
// Charts (html_render): placed at their `<render id>` line (others above the text), read only when their card comes near
// (a fake IntersectionObserver), once (kept: a redraw or the chat opened again reads nothing); shown in a frame sandboxed
// with `allow-scripts` alone that loads card.html, never written into the page; the chart is sent only to that frame's
// own window, from an opaque origin, with the desktop's dark variables ahead of its own styles; its height comes from it,
// bounded; a new line leaves the frames of lines in place alone; too large or gone says to look on the computer, any other
// failure offers to try again.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RemoteApp, type AppDeps, type RemoteChat } from "../../web-remote/src/app";
import { lastBefore, Past } from "../../web-remote/src/history";
import { inline } from "../../web-remote/src/markdown";
import type { CallResult, HostConnection, HostConnectionOptions, Pairing } from "../../web-remote/src/client";
import { HostConnection as LiveConnection, type ConnState } from "../../web-remote/src/client";
import { localLock, MemoryKeyValue, PageStore, type KeyValue, type LockFn } from "../../web-remote/src/store";
import { drainMicrotasks } from "../helpers/wait-c";
import { remoteAppPrivates } from "../helpers/private-access";

interface Sent { op: string; args: Record<string, unknown>; answer: (result: CallResult) => void }

/** A host connection the test answers by hand (or by `auto`). */
class ScriptedHost {
  connState: "live" | "connecting" | "offline" | "revoked" = "live";
  /** The host advertises `chat.older`. */
  history = false;
  /** `work.read` advertised; `state` as the page reads it, when a test sets it. */
  declare work?: boolean;
  declare state?: string;
  /** The host advertises `chat.search`. */
  search = false;
  sent: Sent[] = [];
  options!: HostConnectionOptions;
  auto: (op: string, args: Record<string, unknown>) => CallResult | null = () => null;
  /** Answers from `auto` come this many ms later (on the test's clock), so a call can be out while others are asked. */
  lag = 0;
  /** Calls out now, per op, and the most out at once. */
  out = new Map<string, number>();
  most = new Map<string, number>();
  constructor(readonly pairing: Pairing) {}
  start(): void { this.options.onState?.("live"); }
  stop(): void {}
  resume(): void {}
  call<T>(op: string, args: Record<string, unknown> = {}): Promise<CallResult<T>> {
    return new Promise((resolve) => {
      const n = (this.out.get(op) ?? 0) + 1;
      this.out.set(op, n);
      this.most.set(op, Math.max(this.most.get(op) ?? 0, n));
      let settled = false;
      const answer = (result: CallResult) => {
        if (settled) return;
        settled = true;
        this.out.set(op, (this.out.get(op) ?? 1) - 1);
        resolve(result as CallResult<T>);
      };
      const now = this.auto(op, args);
      if (now) {
        this.sent.push({ op, args, answer: () => undefined });
        if (this.lag) setTimeout(() => answer(now), this.lag);
        else answer(now);
        return;
      }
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

interface MountOptions {
  nav?: { push(): void; back(): void; onPop(run: () => void): void };
  pairings?: Pairing[]; fragment?: string; confirm?: (text: string) => boolean; auto?: (hostId: string) => ScriptedHost["auto"];
  readGapMs?: number; viewport?: AppDeps["viewport"]; frame?: AppDeps["frame"]; syncMs?: number; visible?: () => boolean;
  pair?: AppDeps["pair"];
  now?: () => number;
}

function mount(kv: KeyValue = new MemoryKeyValue(), options: MountOptions = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const hosts = new Map<string, ScriptedHost>();
  const store = new PageStore(kv);
  for (const item of options.pairings ?? [pairing]) store.savePairing(item);
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: options.pair ?? (async () => pairing), takeFragment: () => options.fragment ?? "", listGapMs: 0,
    readGapMs: options.readGapMs ?? 0, viewport: options.viewport ?? null, visible: options.visible ?? (() => true),
    ...(options.syncMs !== undefined ? { syncMs: options.syncMs } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.frame ? { frame: options.frame } : {}),
    ...(options.confirm ? { confirm: options.confirm } : {}),
    ...(options.nav ? { nav: options.nav } : {}),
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

const flush = () => drainMicrotasks();

afterEach(() => { document.body.replaceChildren(); });

describe("remote v1 page: delivery", () => {
  it("keeps an action the host has no record of unconfirmed: no resend, draft untouched", async () => {
    const { app, store, host } = mount();
    store.addUnconfirmed({ key: "k-unknown-1", hostId: "H1", botId: "B1", op: "chat.send", text: "hello", at: 1 });
    host().auto = (op, args) => op === "receipt" ? { ok: true, result: { key: args.key, state: "unknown" } } : null;
    await app.checkReceipts(app.hosts.get("H1")!);
    await flush();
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
    await flush();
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
    await flush();
    await b.app.checkReceipts(b.app.hosts.get("H1")!);
    await flush();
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

describe("remote v1 page: sending on a bad network", () => {
  const compose = (root: HTMLElement, words: string): void => {
    root.querySelector<HTMLTextAreaElement>(".composer-input")!.value = words;
    root.querySelector<HTMLButtonElement>(".send")!.click();
  };
  const bubbles = (root: HTMLElement): string[] => [...root.querySelectorAll(".lines [data-out]")].map((el) => `${el.className.split(" ").at(-1)}:${el.querySelector(".text")!.textContent}`);

  it("keeps messages written offline as waiting bubbles and sends them on reconnect, in order, one at a time, once", async () => {
    const { app, root, store, host } = mount();
    app.openChat("B1");
    await flush();
    host().options.onState!("offline");
    compose(root, "first");
    compose(root, "second");
    await flush();
    expect(bubbles(root)).toEqual(["queued:first", "queued:second"]);
    expect(root.querySelector<HTMLTextAreaElement>(".composer-input")!.value).toBe("");
    expect(host().ops("chat.send")).toEqual([]);
    host().options.onState!("live");
    await flush();
    expect(host().ops("chat.send").map((item) => item.args.text)).toEqual(["first"]);
    expect(host().ops("receipt")).toEqual([]); // never sent: nothing to ask about
    const [first] = host().ops("chat.send");
    first!.answer({ ok: true, result: { key: first!.args.key, state: "done" } });
    await flush();
    expect(host().ops("chat.send").map((item) => item.args.text)).toEqual(["first", "second"]);
    const second = host().ops("chat.send")[1]!;
    second.answer({ ok: true, result: { key: second.args.key, state: "done" } });
    await flush();
    expect(store.unconfirmed()).toEqual([]);
  });

  it("asks the receipt of an unanswered send and sends it again under the same key only when the host never had it; a refusal stops", async () => {
    vi.useFakeTimers();
    try {
      const { app, root, store, host } = mount();
      app.openChat("B1");
      await vi.advanceTimersByTimeAsync(0);
      compose(root, "hello");
      await vi.advanceTimersByTimeAsync(0);
      const key = host().ops("chat.send")[0]!.args.key;
      host().auto = (op, args) => op === "receipt" ? { ok: true, result: { key: args.key, state: "unknown" } } : defaultAuto(op);
      host().ops("chat.send")[0]!.answer({ ok: false, error: { code: "timeout", message: "" } });
      await vi.advanceTimersByTimeAsync(900);
      expect(host().ops("chat.send")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(host().ops("receipt").map((item) => item.args.key)).toEqual([key]);
      expect(host().ops("chat.send").map((item) => item.args.key)).toEqual([key, key]);
      host().ops("chat.send")[1]!.answer({ ok: false, error: { code: "forbidden", message: "Refused." } });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(host().ops("chat.send")).toHaveLength(2);
      expect(bubbles(root)).toEqual(["failed:hello"]);
      expect([store.unconfirmed(), store.draft("H1", "B1")]).toEqual([[], "hello"]);
      // Sent again from the bubble: a new action, and its words leave the draft.
      root.querySelector<HTMLButtonElement>(".out-state .out-btn")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(host().ops("chat.send")[2]!.args.key).not.toBe(key);
      expect(store.draft("H1", "B1")).toBe("");
    } finally { vi.useRealTimers(); }
  });

  it("takes back only a message that still waits: one another tab sent meanwhile is not put back in the draft", async () => {
    const { app, root, store, host } = mount();
    app.openChat("B1");
    await flush();
    host().options.onState!("offline");
    compose(root, "gone already");
    await flush();
    await store.markSent(store.unconfirmed()[0]!.key);
    root.querySelector<HTMLButtonElement>(".out-state .out-btn")!.click();
    await flush();
    expect([store.unconfirmed().length, store.draft("H1", "B1")]).toEqual([1, ""]);
  });

  it("holds later messages behind one the host still works on, and after a day lets them go and leaves it to the user", async () => {
    for (const [age, sent, unknown] of [[60_000, [], undefined], [25 * 60 * 60_000, ["next"], true]] as const) {
      const { app, root, store, host } = mount(undefined, { now: () => 100 * 60 * 60_000 });
      store.addUnconfirmed({ key: "k-pending-01", hostId: "H1", botId: "B1", op: "chat.send", text: "stuck", at: 100 * 60 * 60_000 - age });
      host().auto = (op, args) => op === "receipt" ? { ok: true, result: { key: args.key, state: "pending" } } : defaultAuto(op);
      app.openChat("B1");
      await flush();
      compose(root, "next");
      for (let i = 0; i < 3; i++) await flush();
      expect(host().ops("chat.send").map((item) => item.args.text)).toEqual(sent);
      expect(store.unconfirmed()[0]!.unknown).toBe(unknown);
      app.removeHost("H1");
      document.body.replaceChildren();
    }
  });

  it("enables a waiting message's buttons again when the connection is back", async () => {
    const { app, root, store, host } = mount(undefined, { now: () => 100 * 60 * 60_000 });
    store.addUnconfirmed({ key: "k-old-000001", hostId: "H1", botId: "B1", op: "chat.send", text: "old", at: 1, unknown: true });
    app.openChat("B1");
    await flush();
    const state = (value: ConnState) => { host().connState = value; host().options.onState!(value); };
    const resend = () => root.querySelector<HTMLButtonElement>(".out-state .out-btn")!.disabled;
    state("offline");
    await flush();
    expect(resend()).toBe(true);
    state("live");
    await flush();
    expect(resend()).toBe(false);
  });

  it("keeps a message the connection could not take as a waiting one, not a refused one", async () => {
    const { app, root, host } = mount();
    app.openChat("B1");
    await flush();
    compose(root, "not yet");
    await flush();
    host().ops("chat.send").at(-1)!.answer({ ok: false, error: { code: "offline", message: "Not connected." } });
    for (let i = 0; i < 3; i++) await flush();
    expect([root.querySelectorAll(".lines .queued").length, root.querySelectorAll(".lines .failed").length, root.querySelector<HTMLTextAreaElement>(".composer-input")!.value]).toEqual([1, 0, ""]);
  });

  it("reads a chat again whole when an answer names a line this page does not hold", async () => {
    const whole = { botId: "B1", more: false, running: null, lines: [{ h: "aaaaaaaaaaaa", id: "u1", role: "user", text: "go", time: "", state: "done", cut: false }] };
    let answers: unknown[] = [];
    const { app, root, host } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: answers.shift() ?? whole } : defaultAuto(op) });
    Object.assign(host(), { features: 1, watch: () => undefined });
    app.openChat("B1");
    for (let i = 0; i < 4; i++) await flush();
    const before = host().ops("chat.read").length;
    answers = [{ ...whole, lines: [{ h: "bbbbbbbbbbbb", same: true }] }];
    host().options.onChanged!(["B1"]);
    for (let i = 0; i < 6; i++) await flush();
    expect(host().ops("chat.read").slice(before).map((read) => read.args.have).slice(0, 2)).toEqual([["aaaaaaaaaaaa"], []]);
    expect(root.querySelector('.lines [data-line="u1"]')!.textContent).toContain("go");
  });

  it("never sends again a message whose answer was lost but whose receipt says done", async () => {
    const { app, root, store, host } = mount();
    app.openChat("B1");
    await flush();
    compose(root, "once");
    await flush();
    host().auto = (op) => op === "receipt" ? { ok: true, result: { state: "done" } } : defaultAuto(op);
    host().ops("chat.send")[0]!.answer({ ok: false, error: { code: "unconfirmed", message: "No answer." } });
    for (let i = 0; i < 3; i++) await flush();
    host().options.onState!("live");
    for (let i = 0; i < 6; i++) await flush();
    expect([host().ops("chat.send").length, store.unconfirmed().length]).toEqual([1, 0]);
  });

  it("never leaves refused words where two taps send them twice: retry takes them out of the draft, sending the draft drops the bubble", async () => {
    const { app, root, store, host } = mount();
    app.openChat("B1");
    await flush();
    const composer = () => root.querySelector<HTMLTextAreaElement>(".composer-input")!;
    const refuse = async (words: string) => {
      compose(root, words);
      await flush();
      host().ops("chat.send").at(-1)!.answer({ ok: false, error: { code: "forbidden", message: "Refused." } });
      for (let i = 0; i < 3; i++) await flush();
    };
    await refuse("alpha");
    composer().value = ""; // the user clears it and writes another
    store.setDraft("H1", "B1", "");
    await refuse("beta");
    composer().value = "beta\nalpha";
    store.setDraft("H1", "B1", "beta\nalpha");
    // The older bubble's retry: its words leave the draft wherever they stand.
    root.querySelector<HTMLButtonElement>('.lines [data-out] .out-btn')!.click();
    await flush();
    expect([composer().value, host().ops("chat.send").at(-1)!.args.text]).toEqual(["beta", "alpha"]);
    // Sending the other from the draft: its bubble goes.
    root.querySelector<HTMLButtonElement>(".send")!.click();
    await flush();
    expect(root.querySelectorAll(".lines .failed")).toHaveLength(0);
  });

  it("grows the watched reply in its own line, asks a newer host only for what changed, and shows a chat seen before at once", async () => {
    let lines: unknown[] = [{ h: "aaaaaaaaaaaa", id: "u1", role: "user", text: "go", time: "", state: "done", cut: false }, { h: "bbbbbbbbbbbb", id: "r1", role: "bot", text: "one ", time: "", state: "streaming", cut: false }];
    const { app, root, host } = mount(undefined, { frame: (run) => run(), auto: () => (op) => op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines } } : defaultAuto(op) });
    const watched: Array<string | null> = [];
    Object.assign(host(), { features: 1, watch: (botId: string | null) => watched.push(botId) });
    app.openChat("B1");
    for (let i = 0; i < 4; i++) await flush();
    expect(watched.at(-1)).toBe("B1");
    const line = () => root.querySelector<HTMLElement>('.lines [data-line="r1"]')!;
    const element = line();
    host().options.onLive!({ botId: "B1", messageId: "r1", at: 4, text: "two " });
    expect(line()).toBe(element);
    expect(element.textContent).toContain("one two");
    // A piece in between was lost: the text stays as it is and the chat is read.
    const asked = host().ops("chat.read").length;
    host().options.onLive!({ botId: "B1", messageId: "r1", at: 99, text: "far" });
    for (let i = 0; i < 4; i++) await flush();
    expect(host().ops("chat.read").length).toBeGreaterThan(asked);
    expect(element.textContent).not.toContain("far");
    // The next read gives only hashes for what is held.
    lines = [{ h: "aaaaaaaaaaaa", same: true }, { h: "cccccccccccc", id: "r1", role: "bot", text: "one two three", time: "", state: "done", cut: false }];
    host().options.onChanged!(["B1"]);
    for (let i = 0; i < 4; i++) await flush();
    expect(host().ops("chat.read").at(-1)!.args.have).toContain("aaaaaaaaaaaa");
    expect(line()).toBe(element);
    expect(element.textContent).toContain("one two three");
    expect(root.querySelector('.lines [data-line="u1"]')!.textContent).toContain("go");
    app.closeChat();
    expect(watched.at(-1)).toBeNull();
    host().auto = (op) => op === "chat.read" ? null : defaultAuto(op); // no answer this time
    app.openChat("B1");
    expect(line().textContent).toContain("one two three");
  });
});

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
    expect(root.querySelector(".notice")?.textContent).toMatch(/Still composing/);
    composer.dispatchEvent(new Event("compositionend"));
    expect(root.querySelector(".notice")).toBeNull();
    await flush();
    expect(host().ops("chat.send")).toHaveLength(0); // nothing went on its own once the composition ended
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
      // A tap on the bot's row goes to its question.
      root.querySelector<HTMLButtonElement>(".pick .bot")!.click();
      await flush();
      expect(seen).toEqual(["q1"]);
      expect(root.querySelector("[data-line='q1']")!.classList.contains("flash")).toBe(true);
      expect(host().ops("chat.read").at(-1)!.args.limit).toBe(60);
      main.scrollTop = 400; // where the jump put it
      host().options.onChanged?.(["B1"]);
      await later(200);
      expect(seen).toEqual(["q1"]);
      expect(main.scrollTop).toBe(400);
      app.closeChat();
      app.hosts.get("H1")!.waiting = [{ ...waitingQ1, messageId: "far-back", text: "Long ago?" }];
      app.render();
      root.querySelector<HTMLButtonElement>(".pick .bot")!.click();
      await flush();
      // A row's tap opens at the newest line and says nothing; the question is reached from the pill.
      expect(root.querySelector(".notice")?.textContent ?? "").not.toMatch(/further back/);
      expect(main.scrollTop).toBe(1000);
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

  it("puts each host's questions on its bots' rows and the others' on the host button; a tap opens at the question; approvals are for the computer", async () => {
    const h2: Pairing = { ...pairing, hostId: "H2", hostName: "Laptop", room: "q".repeat(43) };
    const { app, root, hosts } = mount(undefined, { pairings: [pairing, h2], auto: (hostId) => (op) => op === "bots.list"
      ? { ok: true, result: hostId === "H1"
        ? { bots: [bot("B1", "alpha", { approvals: 2 })], waiting: [waitingQ1] }
        : { bots: [bot("B1", "alpha on laptop")], waiting: [{ ...waitingQ1, text: "Laptop asks" }, { ...waitingQ1, messageId: "q2", text: "Laptop again" }] } }
      : defaultAuto(op) });
    // Stored Studio (H1) first, Laptop (H2) second: the page lists hosts by name, and starts on the first.
    expect([...app.hosts.keys()]).toEqual(["H2", "H1"]);
    app.selectHost("H1");
    await app.loadHost(app.hosts.get("H1")!);
    await app.loadHost(app.hosts.get("H2")!);
    expect(root.querySelector(".top .host-chip .badge")?.textContent).toBe("2");
    expect(root.querySelector(".pick [data-bot='B1'] .badge.waiting")?.textContent).toBe("3");
    expect(root.querySelector(".pick [data-bot='B1'] .mark.computer")).not.toBeNull();
    app.openChat("B1");
    await flush();
    expect(root.querySelector(".chat-foot")?.textContent).toMatch(/2 tool approvals: handle them on the computer/);
    app.selectHost("H2");
    expect(root.querySelector(".top .host-chip .badge")?.textContent).toBe("1");
    root.querySelector<HTMLButtonElement>(".pick .bot")!.click();
    await flush();
    expect([app.hostId, app.botId]).toEqual(["H2", "B1"]);
    expect(hosts.get("H2")!.ops("chat.read").map((item) => item.args)).toEqual([{ botId: "B1", limit: 60 }]);
    expect(root.querySelector("[data-line='q1']")!.classList.contains("flash")).toBe(true);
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
    expect(app.hostId).toBe("H2"); // by name, Laptop comes first
    app.selectHost("H1"); // the first decision is Studio's
    app.openChat("B1");
    await flush();
    const first = app.choose(chat.lines[0]!, 0);
    await flush();
    expect(hosts.get("H2")!.ops("chat.choose")).toHaveLength(0); // nothing went to Laptop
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
    expect(hosts.get("H1")!.ops("chat.choose")).toHaveLength(1); // Studio still has only its own
    app.selectHost("H1");
    expect(root.querySelector(".notice")?.textContent).toMatch(/Already answered/);
  });
  it("gives each chat its own composer: a retired one's late events write and send nothing; words go back only to their chat; a removed host's never come back", async () => {
    const twoBots = (op: string, args: Record<string, unknown>): CallResult | null => op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha"), bot("B2", "beta")], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: { ...chat, botId: args.botId as string } } : null;
    const { app, root, store, host } = mount(undefined, { auto: () => twoBots });
    app.openChat("B1");
    await flush();
    const one = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
    one.value = "for alpha";
    one.dispatchEvent(new Event("input"));
    expect(store.draft("H1", "B1")).toBe("for alpha");
    app.render();
    expect(root.querySelector(".composer-input")).toBe(one); // the same chat keeps its composer

    app.openChat("B2");
    await flush();
    const two = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
    expect(two).not.toBe(one);
    expect([one.isConnected, root.querySelectorAll(".composer-input").length]).toEqual([false, 1]);
    two.focus();
    two.dispatchEvent(new Event("compositionstart"));
    two.value = "ni";
    two.dispatchEvent(new Event("input"));
    // The retired composer changes and fires late (input, composition, the shortcut): nothing written or sent.
    one.value = "late words";
    for (const event of [new Event("input"), new Event("compositionstart"), new Event("compositionend"), new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, cancelable: true })]) one.dispatchEvent(event);
    await flush();
    expect([store.draft("H1", "B1"), store.draft("H1", "B2")]).toEqual(["for alpha", "ni"]);
    expect(host().ops("chat.send")).toEqual([]);
    expect(document.activeElement).toBe(two);
    expect(two.value).toBe("ni");
    // Still composing in the new chat: Send and Cmd+Enter send nothing and say why; the IME keeps its Enter.
    root.querySelector<HTMLButtonElement>(".send")!.click();
    const cmd = new KeyboardEvent("keydown", { key: "Enter", metaKey: true, cancelable: true });
    two.dispatchEvent(cmd);
    await flush();
    expect(cmd.defaultPrevented).toBe(false);
    expect(host().ops("chat.send")).toEqual([]);
    expect(root.querySelector(".notice")?.textContent).toMatch(/Still composing/);

    // A message of alpha's that did not go: its words go back to alpha's draft, not into the open (composing) composer.
    store.addUnconfirmed({ key: "k-alpha-0001", hostId: "H1", botId: "B1", op: "chat.send", text: "lost for alpha", at: 1 });
    host().auto = (op, args) => op === "receipt" ? { ok: true, result: { key: args.key, state: "failed", error: { code: "forbidden", message: "no" } } } : twoBots(op, args);
    await app.checkReceipts(app.hosts.get("H1")!);
    await flush();
    expect([store.draft("H1", "B1"), store.draft("H1", "B2"), two.value]).toEqual(["lost for alpha\nfor alpha", "ni", "ni"]);
    two.dispatchEvent(new Event("compositionend"));
    await flush();
    expect(host().ops("chat.send")).toEqual([]);

    // Back to alpha: its own words. Removed while a send is out: late events and the late answer bring nothing back.
    app.openChat("B1");
    await flush();
    const three = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
    expect(three.value).toBe("lost for alpha\nfor alpha");
    three.value = "going";
    const sending = app.sendMessage();
    await flush();
    const [send] = host().ops("chat.send");
    app.removeHost("H1");
    three.value = "after removal";
    three.dispatchEvent(new Event("input"));
    send!.answer({ ok: false, error: { code: "forbidden", message: "no" } });
    await sending;
    expect([store.draft("H1", "B1"), store.drafts("H1"), store.pairings().length, three.isConnected]).toEqual(["", 0, 0, false]);
  });

  it("reads an open chat in the background at most once a second, merging notices; opening reads at once; leaving drops a waiting read (fake clock)", async () => {
    vi.useFakeTimers();
    try {
      const times: number[] = [];
      const { app, root, host } = mount(undefined, { readGapMs: 1_000, auto: () => (op) => { if (op === "chat.read") times.push(Date.now()); return op === "chat.choose" ? null : defaultAuto(op); } });
      app.openChat("B1");
      await vi.advanceTimersByTimeAsync(0);
      expect(times).toHaveLength(1);
      const composer = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
      composer.focus();
      composer.value = "typing";
      const line = root.querySelector("[data-line='q1']");
      // Fifteen notices 50 ms apart: one more read, a second after the first.
      for (let i = 0; i < 15; i++) { host().options.onChanged?.(["B1"]); await vi.advanceTimersByTimeAsync(50); }
      await vi.advanceTimersByTimeAsync(400);
      expect(times).toHaveLength(2);
      expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(1_000);
      // The same content: the line is not rebuilt; the composer is untouched.
      expect(root.querySelector("[data-line='q1']")).toBe(line);
      expect(root.querySelector(".composer-input")).toBe(composer);
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("typing");
      // A decision on its way still shows on its line (changed in place, buttons held).
      void app.choose(chat.lines[0]!, 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(root.querySelector("[data-line='q1']")).toBe(line);
      expect(root.querySelectorAll("[data-line='q1'] .choice:disabled")).toHaveLength(2);
      // A notice waits for its turn; the chat is left meanwhile: the read is dropped.
      host().options.onChanged?.(["B1"]);
      await vi.advanceTimersByTimeAsync(100);
      app.closeChat();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(times).toHaveLength(2);
      // Opening reads at once, whatever the gap.
      app.openChat("B1");
      await vi.advanceTimersByTimeAsync(0);
      expect(times).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the line in view where it was when lines above it go (rows of 100 px: 230 → 130); a target not shown is said and the chat goes to its end", async () => {
    const rows = (from: number) => Array.from({ length: 11 - from }, (_, i) => ({ id: `l${from + i}`, role: "bot", text: `line ${from + i}`, time: "", state: "done", cut: false }));
    let shown: RemoteChat = { botId: "B1", more: false, running: null, lines: rows(1) };
    const { app, root, host } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: shown } : defaultAuto(op) });
    const main = scrollBox(root);
    const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 390, width: 390, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const id = (this as HTMLElement).dataset?.line;
      if (!id) return rect(0, 300);
      const index = [...this.parentElement!.querySelectorAll("[data-line]")].indexOf(this);
      return rect(index * 100 - main.scrollTop, 100);
    };
    try {
      app.openChat("B1");
      await flush();
      expect(main.scrollTop).toBe(1000);
      const composer = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
      composer.focus();
      composer.value = "mid-sentence";
      main.scrollTop = 230; // l3 is the first line in view, 30 px above the top
      const l3 = root.querySelector("[data-line='l3']");
      shown = { ...shown, lines: rows(2) };
      host().options.onChanged?.(["B1"]);
      await later(20);
      expect(root.querySelector("[data-line='l1']")).toBeNull();
      expect(main.scrollTop).toBe(130);
      expect(root.querySelector("[data-line='l3']")).toBe(l3);
      expect(root.querySelector(".composer-input")).toBe(composer);
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("mid-sentence");
      // A jump to a question that is not among the lines: said, and the chat at its newest line.
      main.scrollTop = 230;
      app.openChat("B1", "long-gone");
      await flush();
      expect(root.querySelector(".notice")?.textContent).toMatch(/further back/);
      expect(main.scrollTop).toBe(1000);
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });

  it("follows the visual viewport at scale 1, once a frame, only pulling a chat read at its end; the composer grows up to 160 px", async () => {
    const listeners: Record<string, () => void> = {};
    const viewport = { height: 800, offsetTop: 0, scale: 1, addEventListener: (type: string, listener: () => void) => { listeners[type] = listener; } };
    const frames: Array<() => void> = [];
    const { app, root } = mount(undefined, { viewport, frame: (run) => { frames.push(run); } });
    const style = root.querySelector<HTMLElement>(".app")!.style;
    expect(style.getPropertyValue("--vv-height")).toBe("800px");
    const main = scrollBox(root);
    app.openChat("B1");
    await flush();
    expect(main.scrollTop).toBe(1000);
    const appEl = root.querySelector<HTMLElement>(".app")!;
    Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, get: () => 800 });
    // The keyboard comes up: one frame for both events.
    viewport.height = 420;
    viewport.offsetTop = 260;
    listeners.resize!();
    listeners.scroll!();
    expect(frames).toHaveLength(1);
    expect(style.getPropertyValue("--vv-height")).toBe("800px");
    frames.shift()!();
    expect([style.getPropertyValue("--vv-height"), style.getPropertyValue("--vv-top"), main.scrollTop]).toEqual(["420px", "260px", 1000]);
    expect(appEl.classList.contains("kb")).toBe(true); // no room for the home indicator under the keyboard
    // Zoomed in: the layout is left alone.
    viewport.scale = 2;
    listeners.resize!();
    frames.shift()!();
    expect(style.getPropertyValue("--vv-height")).toBe("");
    // Reading older lines: the keyboard does not pull the chat to its end.
    viewport.scale = 1;
    main.scrollTop = 100;
    listeners.resize!();
    frames.shift()!();
    expect(main.scrollTop).toBe(100);
    Reflect.deleteProperty(document.documentElement, "clientHeight");
    const composer = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
    let height = 90;
    Object.defineProperty(composer, "scrollHeight", { configurable: true, get: () => height });
    composer.value = "a\nb\nc";
    composer.dispatchEvent(new Event("input"));
    expect([composer.style.height, composer.style.overflowY]).toEqual(["90px", "hidden"]);
    height = 400;
    composer.dispatchEvent(new Event("input"));
    expect([composer.style.height, composer.style.overflowY]).toEqual(["160px", "auto"]);
  });

  it("leaves the bot list where the finger put it, and the page where it is, when the viewport moves with no keyboard", async () => {
    const listeners: Record<string, () => void> = {};
    const viewport = { height: 800, offsetTop: 0, scale: 1, addEventListener: (type: string, listener: () => void) => { listeners[type] = listener; } };
    Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, get: () => 800 });
    try {
      const { root } = mount(undefined, { viewport, frame: (run) => { run(); } });
      await flush();
      const style = root.querySelector<HTMLElement>(".app")!.style;
      // A list a little longer than the screen, pulled down from its end towards its top.
      const main = scrollBox(root, 320, 300);
      main.dispatchEvent(new Event("touchstart"));
      main.scrollTop = 5;
      listeners.scroll!();
      expect(main.scrollTop).toBe(5);
      main.dispatchEvent(new Event("touchend"));
      listeners.resize!();
      expect(main.scrollTop).toBe(5);
      // The browser's rubber band moves the visual viewport under the finger: the page does not move with it.
      for (const offset of [-60, 45]) {
        viewport.offsetTop = offset;
        listeners.scroll!();
        expect(style.getPropertyValue("--vv-top")).toBe("0px");
      }
    } finally { Reflect.deleteProperty(document.documentElement, "clientHeight"); }
  });

  it("does not pull a chat to its end under a finger when the viewport moves", async () => {
    const listeners: Record<string, () => void> = {};
    const viewport = { height: 800, offsetTop: 0, scale: 1, addEventListener: (type: string, listener: () => void) => { listeners[type] = listener; } };
    const { app, root } = mount(undefined, { viewport, frame: (run) => { run(); } });
    const main = scrollBox(root);
    app.openChat("B1");
    await flush();
    main.dispatchEvent(new Event("touchstart"));
    main.scrollTop = 680; // dragged 20 px up from the end
    listeners.scroll!();
    expect(main.scrollTop).toBe(680);
    main.dispatchEvent(new Event("touchend"));
    listeners.resize!();
    expect(main.scrollTop).toBe(1000);
  });

  it("keeps a chat at its end when the composer below it grows; a finger on the composer holds the chat and moves no page", async () => {
    const listeners: Record<string, () => void> = {};
    const viewport = { height: 800, offsetTop: 0, scale: 1, addEventListener: (type: string, listener: () => void) => { listeners[type] = listener; } };
    const { app, root } = mount(undefined, { viewport, frame: (run) => { run(); } });
    const main = scrollBox(root);
    app.openChat("B1");
    await flush();
    const box = root.querySelector<HTMLElement>(".composer")!;
    const composer = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
    let tall = 48;
    Object.defineProperty(box, "offsetHeight", { configurable: true, get: () => tall });
    Object.defineProperty(composer, "scrollHeight", { configurable: true, get: () => { tall = 48 + composer.value.length; return tall - 8; } });
    main.scrollTop = 690; // 10 px above the end
    composer.value = "a\nb\nc";
    composer.dispatchEvent(new Event("input"));
    expect(main.scrollTop).toBe(1000);
    // A finger on the composer: the viewport pulls nothing until it lifts.
    main.scrollTop = 690;
    composer.dispatchEvent(new Event("touchstart", { bubbles: true }));
    listeners.resize!();
    expect(main.scrollTop).toBe(690);
    composer.dispatchEvent(new Event("touchend", { bubbles: true }));
    listeners.resize!();
    expect(main.scrollTop).toBe(1000);
    // Up or down moves nothing; sideways, two fingers, a button, words being edited and a field with more words than it
    // shows are left to the browser.
    const finger = (type: string, x: number, y: number, on: Element = composer, fingers = 1): Event => {
      const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches: Array.from({ length: fingers }, () => ({ clientX: x, clientY: y })) });
      on.dispatchEvent(event);
      return event;
    };
    let shows = 1000;
    Object.defineProperty(composer, "clientHeight", { configurable: true, get: () => shows });
    finger("touchstart", 100, 700);
    expect(finger("touchmove", 102, 660).defaultPrevented).toBe(true);
    expect(finger("touchmove", 160, 705).defaultPrevented).toBe(false);
    expect(finger("touchmove", 102, 660, composer, 2).defaultPrevented).toBe(false);
    expect(finger("touchmove", 102, 660, box.querySelector(".send .icon")!).defaultPrevented).toBe(false);
    composer.focus();
    expect(finger("touchmove", 102, 660).defaultPrevented).toBe(false); // its words are being edited
    composer.value = "";
    expect(finger("touchmove", 102, 660).defaultPrevented).toBe(true);
    composer.blur();
    shows = 1;
    composer.value = "a\nb\nc";
    expect(finger("touchmove", 102, 660).defaultPrevented).toBe(false);
  });

  it("keeps a chat at its end when the work pill appears with no new line: the last line is not left under it", async () => {
    let shown: RemoteChat = chat;
    const { app, root, host } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: shown } : defaultAuto(op) });
    const main = scrollBox(root);
    app.openChat("B1");
    await flush();
    main.scrollTop = 690; // at its end but for the room the pill takes
    shown = { ...chat, running: { turnId: "t1", replyId: "none", steps: ["Run make"], since: "" } };
    host().options.onChanged?.(["B1"]);
    await later(20);
    expect([root.querySelector(".pane-chat")!.classList.contains("with-work"), main.scrollTop]).toEqual([true, 1000]);
  });

  it("sends with Ctrl+Enter or Cmd+Enter; a plain Enter is a new line", async () => {
    const { app, root, host } = mount();
    host().auto = (op, args) => op === "chat.send" ? { ok: true, result: { key: args.key, state: "done" } } : defaultAuto(op);
    app.openChat("B1");
    await flush();
    const composer = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
    composer.value = "one";
    const plain = new KeyboardEvent("keydown", { key: "Enter", cancelable: true });
    composer.dispatchEvent(plain);
    await flush();
    expect([plain.defaultPrevented, host().ops("chat.send").length]).toEqual([false, 0]);
    const cmd = new KeyboardEvent("keydown", { key: "Enter", metaKey: true, cancelable: true });
    composer.dispatchEvent(cmd);
    await flush();
    composer.value = "two";
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, cancelable: true }));
    await flush();
    expect(cmd.defaultPrevented).toBe(true);
    expect(host().ops("chat.send").map((item) => item.args.text)).toEqual(["one", "two"]);
  });
});

describe("remote v1 page: an empty bot list and pairing again (first real phone, 2026-12-16)", () => {
  const link = Buffer.from(JSON.stringify({ v: 1, relayRoom: "r".repeat(43), hostId: "H1", hostName: "Studio", secret: "s".repeat(43) })).toString("base64url");

  it("says why the bot list did not come instead of showing an empty host", async () => {
    const { app, root, host } = mount(undefined, { auto: () => (op) => op === "bots.list" ? { ok: false, error: { code: "too_large", message: "The answer is too large to send." } } : null });
    await app.loadHost(app.hosts.get("H1")!);
    expect(host().ops("bots.list").length).toBeGreaterThan(0);
    expect(root.querySelector(".notice")?.textContent).toContain("The answer is too large to send.");
  });

  it("says under the bot list when the host had to cut its list to fit", async () => {
    const { app, root } = mount(undefined, { auto: () => (op) => op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha")], waiting: [], cut: true } } : null });
    await app.loadHost(app.hosts.get("H1")!);
    expect(root.querySelector(".pick .list-cut")).not.toBeNull();
    expect(root.querySelector(".pick .bot-name")?.textContent).toBe("alpha");
  });

  it("with no pairing (a home-screen app keeps its own storage and has no address bar), takes a pasted pairing link", async () => {
    const asked: Array<{ hostId: string; secret: string; name: string }> = [];
    let calls = 0;
    const { app, root } = mount(undefined, { pairings: [], pair: async (_url, got, name) => { calls++; asked.push({ hostId: got.hostId, secret: got.secret, name }); return pairing; } });
    const paste = root.querySelector<HTMLInputElement>(".pair-paste");
    expect(paste).not.toBeNull();
    expect(paste!.hidden).toBe(false);
    // Not a pairing link: said, nothing asked.
    paste!.value = "hello";
    root.querySelector<HTMLButtonElement>(".pair-btn")!.click();
    await flush();
    expect(calls).toBe(0);
    expect(asked).toEqual([]);
    expect(root.querySelector(".notice")?.textContent).toContain("Not a pairing link");
    expect(root.querySelector(".pair-btn")?.textContent).not.toBe("Pairing…");
    // The whole link as the host printed it.
    paste!.value = ` https://relay.test/#pair=${link} `;
    root.querySelector<HTMLButtonElement>(".pair-btn")!.click();
    await flush();
    await flush();
    expect(asked).toEqual([{ hostId: "H1", secret: "s".repeat(43), name: expect.any(String) }]);
    expect([...app.hosts.keys()]).toEqual(["H1"]);
    expect(root.querySelector(".pair-card")).toBeNull();
  });

  it("with a host paired, the paste field is one tap away (another host) and gone otherwise", async () => {
    const { root } = mount();
    expect(root.querySelector(".pair-card")).toBeNull();
    root.querySelector<HTMLButtonElement>(".host-add")!.click();
    expect(root.querySelector<HTMLInputElement>(".pair-paste")?.hidden).toBe(false);
    root.querySelector<HTMLButtonElement>(".host-add")!.click();
    expect(root.querySelector(".pair-card")).toBeNull();
  });

  it("pairs once when Pair is tapped twice while the first pairing is still out", async () => {
    let calls = 0;
    let open!: () => void;
    const held = new Promise<void>((resolve) => { open = resolve; });
    const { app } = mount(undefined, { pairings: [], fragment: `#pair=${link}`, pair: async () => { calls++; await held; return pairing; } });
    const first = app.pairNow("Phone");
    const second = app.pairNow("Phone");
    open();
    await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect([...app.hosts.keys()]).toEqual(["H1"]);
  });

  it("a failed pairing from the opened link leaves its link in the paste field, so a retry needs no new link", async () => {
    let tries = 0;
    const { app, root } = mount(undefined, { pairings: [], fragment: `#pair=${link}`, pair: async () => { if (++tries === 1) throw new Error("The host is not connected to the relay."); return pairing; } });
    expect(root.querySelector<HTMLInputElement>(".pair-paste")!.hidden).toBe(true);
    root.querySelector<HTMLButtonElement>(".pair-btn")!.click();
    await flush();
    await flush();
    expect(root.querySelector(".notice")?.textContent).toContain("not connected");
    const paste = root.querySelector<HTMLInputElement>(".pair-paste")!;
    expect(paste.hidden).toBe(false);
    expect(paste.value).toContain("pair=");
    root.querySelector<HTMLButtonElement>(".pair-btn")!.click();
    await flush();
    await flush();
    expect(tries).toBe(2);
    expect([...app.hosts.keys()]).toEqual(["H1"]);
  });
});

describe("remote v1 page: catching up without notices", () => {
  const waitingB2 = { botId: "B2", messageId: "w2", text: "Beta asks", at: null, answerable: true };
  const news = { id: "n1", role: "bot", text: "News", time: "", state: "done", cut: false };

  it("reads a visible live host's bot list and open chat again 30 s after its last list read: a bot never opened, a chat no longer followed (fake clock)", async () => {
    vi.useFakeTimers();
    try {
      let waiting: unknown[] = [];
      let lines = chat.lines;
      const { app, root, host } = mount(undefined, { syncMs: 30_000, readGapMs: 1_000, auto: () => (op) => op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha"), bot("B2", "beta")], waiting } }
        : op === "chat.read" ? { ok: true, result: { ...chat, lines } } : null });
      const counts = () => [host().ops("bots.list").length, host().ops("chat.read").length];
      await app.loadHost(app.hosts.get("H1")!);
      app.openChat("B1");
      await vi.advanceTimersByTimeAsync(0);
      expect(counts()).toEqual([1, 1]);
      // From here no notice comes: B2 was never opened (the agent does not follow it), and the agent dropped B1 from the
      // streams it follows (more than 8 read since).
      waiting = [waitingB2];
      lines = [...chat.lines, news];
      await vi.advanceTimersByTimeAsync(29_000);
      expect(counts()).toEqual([1, 1]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(counts()).toEqual([2, 2]);
      expect(app.hosts.get("H1")!.waiting.map((item) => item.text)).toEqual(["Beta asks"]);
      expect(root.querySelector("[data-line='n1']")?.textContent).toContain("News");
      // Another bot's notice reads the list (its deadline is then 30 s after that read, at 70 s); the open chat keeps its
      // own deadline, 30 s after its last read (at 60 s): the notice does not put it off.
      await vi.advanceTimersByTimeAsync(10_000);
      host().options.onChanged?.(["B2"]);
      await vi.advanceTimersByTimeAsync(0);
      expect(counts()).toEqual([3, 2]);
      await vi.advanceTimersByTimeAsync(19_000);
      expect(counts()).toEqual([3, 2]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(counts()).toEqual([3, 3]);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(counts()).toEqual([3, 3]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(counts()).toEqual([4, 3]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an open chat no longer followed fresh on its own deadline while another bot's notices come every 5 s, also while the list keeps failing; failures back off, bounded; reads never overlap (fake clock)", async () => {
    vi.useFakeTimers();
    try {
      let lines = chat.lines;
      let listFails = false;
      let chatFails = false;
      const chatReads: number[] = [];
      const { app, root, host } = mount(undefined, { syncMs: 30_000, readGapMs: 1_000, auto: () => (op) => {
        if (op === "bots.list") return listFails ? { ok: false, error: { code: "unavailable", message: "x" } } : { ok: true, result: { bots: [bot("B1", "alpha"), bot("B2", "beta")], waiting: [] } };
        if (op === "chat.read") { chatReads.push(Date.now()); return chatFails ? { ok: false, error: { code: "timeout", message: "x" } } : { ok: true, result: { ...chat, lines } }; }
        return null;
      } });
      host().lag = 200; // every answer takes 200 ms: a read can still be out when the next is due
      const loading = app.loadHost(app.hosts.get("H1")!);
      await vi.advanceTimersByTimeAsync(200);
      await loading;
      app.openChat("B1");
      await vi.advanceTimersByTimeAsync(200);
      expect(chatReads).toHaveLength(1);
      const lists = () => host().ops("bots.list").length;
      const gaps = (from: number) => chatReads.slice(from).map((at, i) => at - chatReads[from + i - 1]!);
      // B1's reply comes, but no notice names B1 (the agent pushed it out of the 8 it follows); B2's notices come every
      // 5 s for 120 s.
      lines = [...chat.lines, news];
      const start = Date.now();
      let shownAfter: number | null = null;
      // `count` × 5 s in 500 ms steps (when the reply shows is seen to the half second), B2's notice every 5 s.
      const notices = async (count: number, notify: boolean) => {
        for (let step = 0; step < count * 10; step++) {
          if (notify && step % 10 === 0) host().options.onChanged?.(["B2"]);
          await vi.advanceTimersByTimeAsync(500);
          if (shownAfter === null && root.querySelector("[data-line='n1']")) shownAfter = Date.now() - start;
        }
      };
      await notices(24, true);
      expect(shownAfter).not.toBeNull();
      expect(shownAfter!).toBeLessThanOrEqual(31_000);
      // Read about every 30 s all along (3 more in 120 s), never put off by the notices.
      expect(chatReads).toHaveLength(4);
      for (const gap of gaps(1)) { expect(gap).toBeGreaterThanOrEqual(30_000); expect(gap).toBeLessThanOrEqual(31_000); }
      const listsAfterNotices = lists();
      expect(listsAfterNotices).toBeGreaterThanOrEqual(24);
      expect(listsAfterNotices).toBeLessThanOrEqual(26);
      // The list now fails every time, B2's notices still every 5 s: the chat's deadline is untouched (4 more in 120 s),
      // and the failing list is read about once per notice, not in a loop.
      listFails = true;
      await notices(24, true);
      expect(chatReads).toHaveLength(8);
      for (const gap of gaps(4)) { expect(gap).toBeGreaterThanOrEqual(30_000); expect(gap).toBeLessThanOrEqual(31_000); }
      expect(lists() - listsAfterNotices).toBeLessThanOrEqual(26);
      // No notices, the list and the chat both failing for 120 s: each is tried again after a doubling wait, at most the
      // 30 s sync time (5, 10, 20, 30, 30 s for the chat), never in a loop.
      const listsBefore = lists();
      const readsBefore = chatReads.length;
      chatFails = true;
      await notices(24, false);
      const failing = gaps(readsBefore + 1);
      expect(failing.length).toBeGreaterThanOrEqual(3);
      expect(chatReads.length - readsBefore).toBeLessThanOrEqual(7);
      for (let i = 0; i < failing.length; i++) {
        expect(failing[i]!).toBeGreaterThanOrEqual(5_000);
        expect(failing[i]!).toBeLessThanOrEqual(31_000);
        if (i > 0) expect(failing[i]!).toBeGreaterThanOrEqual(failing[i - 1]!);
      }
      expect(lists() - listsBefore).toBeGreaterThanOrEqual(3);
      expect(lists() - listsBefore).toBeLessThanOrEqual(5);
      // Never two reads of the chat, nor two of the list, out at once.
      expect(host().most.get("chat.read")).toBe(1);
      expect(host().most.get("bots.list")).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off a failing list and a failing open chat from their first failure: 5, 10, 20, 30, 30 s (answers 200 ms late); a success puts it back to 30 s (fake clock)", async () => {
    vi.useFakeTimers();
    try {
      let fails = false;
      const listAt: number[] = [];
      const chatAt: number[] = [];
      const { app, host } = mount(undefined, { syncMs: 30_000, readGapMs: 1_000, auto: () => (op) => {
        if (op === "bots.list") { listAt.push(Date.now()); return fails ? { ok: false, error: { code: "unavailable", message: "x" } } : { ok: true, result: { bots: [bot("B1", "alpha")], waiting: [] } }; }
        if (op === "chat.read") { chatAt.push(Date.now()); return fails ? { ok: false, error: { code: "timeout", message: "x" } } : { ok: true, result: chat }; }
        return null;
      } });
      host().lag = 200;
      const t0 = Date.now();
      const loading = app.loadHost(app.hosts.get("H1")!);
      await vi.advanceTimersByTimeAsync(200);
      await loading;
      app.openChat("B1");
      await vi.advanceTimersByTimeAsync(200);
      // List read at 0 (answered at 0.2 s), chat at 0.2 s (answered at 0.4 s). Both fail from here on.
      fails = true;
      await vi.advanceTimersByTimeAsync(129_600); // to 130 s
      const since = (times: number[]) => times.map((at) => at - t0);
      const gaps = (times: number[]) => times.slice(1).map((at, i) => at - times[i]!);
      // First failure 30 s after the last success, then each retry the backoff after the failed answer (200 ms later).
      expect(since(listAt)).toEqual([0, 30_200, 35_400, 45_600, 65_800, 96_000, 126_200]);
      expect(gaps(listAt.slice(1))).toEqual([5_200, 10_200, 20_200, 30_200, 30_200]);
      expect(since(chatAt)).toEqual([200, 30_400, 35_600, 45_800, 66_000, 96_200, 126_400]);
      expect(gaps(chatAt.slice(1))).toEqual([5_200, 10_200, 20_200, 30_200, 30_200]);
      // Back: the next read succeeds and the one after is 30 s after it (not the backoff).
      fails = false;
      await vi.advanceTimersByTimeAsync(60_000); // to 190 s
      expect(since(listAt).slice(7)).toEqual([156_400, 186_600]);
      expect(since(chatAt).slice(7)).toEqual([156_600, 186_800]);
      // Failing again: the backoff starts over at 5 s.
      fails = true;
      await vi.advanceTimersByTimeAsync(35_000); // to 225 s
      expect(since(listAt).slice(9)).toEqual([216_800, 222_000]);
      expect(since(chatAt).slice(9)).toEqual([217_000, 222_200]);
      expect(host().most.get("chat.read")).toBe(1);
      expect(host().most.get("bots.list")).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never reads a left chat again on a timer, and its late answer starts none: another chat, another host, closed, its host connecting (answers 200 ms late; fake clock)", async () => {
    vi.useFakeTimers();
    try {
      const h2: Pairing = { ...pairing, hostId: "H2", hostName: "Laptop", room: "q".repeat(43) };
      const { app, hosts } = mount(undefined, { pairings: [pairing, h2], syncMs: 30_000, auto: () => (op, args) => op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha"), bot("B2", "beta")], waiting: [] } }
        : op === "chat.read" ? { ok: true, result: { ...chat, botId: args.botId as string } } : null });
      const one = hosts.get("H1")!, two = hosts.get("H2")!;
      one.lag = 200;
      two.lag = 200;
      const reads = (host: ScriptedHost, botId: string) => host.ops("chat.read").filter((item) => item.args.botId === botId).length;
      app.selectHost("H1");
      await vi.advanceTimersByTimeAsync(200);
      /** Opens B1 on Studio and waits until its timed read (30 s after the first read's answer) is out, not answered. */
      const openUntilTimedReadOut = async (): Promise<number> => {
        const base = reads(one, "B1");
        app.openChat("B1");
        await vi.advanceTimersByTimeAsync(30_300); // read at 0 (answered 0.2 s), timed read at 30.2 s, its answer due at 30.4 s
        expect(reads(one, "B1")).toBe(base + 2);
        expect(one.out.get("chat.read")).toBe(1);
        return base + 2;
      };
      /** The late answer comes, then two minutes: B1 is never read again. */
      const noMoreReads = async (count: number): Promise<void> => {
        await vi.advanceTimersByTimeAsync(200);
        expect(one.out.get("chat.read")).toBe(0);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(reads(one, "B1")).toBe(count);
      };
      // Another chat: B1 stops; B2 runs on its own deadline.
      let count = await openUntilTimedReadOut();
      const b2 = reads(one, "B2");
      app.openChat("B2");
      await noMoreReads(count);
      expect(reads(one, "B2") - b2).toBeGreaterThanOrEqual(4);
      // Another host: nothing of Studio's chat afterwards, and Laptop has no chat open. (Opening B1 left B2: it is not
      // read again either.)
      const b2Left = reads(one, "B2");
      count = await openUntilTimedReadOut();
      app.selectHost("H2");
      await noMoreReads(count);
      expect(two.ops("chat.read")).toHaveLength(0);
      app.selectHost("H1");
      // Closed.
      count = await openUntilTimedReadOut();
      app.closeChat();
      await noMoreReads(count);
      // Its host connecting.
      count = await openUntilTimedReadOut();
      one.connState = "connecting";
      one.options.onState?.("connecting");
      await noMoreReads(count);
      expect(reads(one, "B2")).toBe(b2Left);
    } finally {
      vi.useRealTimers();
    }
  });

  it("only while visible and live, per host; back in front once at once; removal and a reconnect leave no stray timer (fake clock)", async () => {
    vi.useFakeTimers();
    try {
      let visible = true;
      const h2: Pairing = { ...pairing, hostId: "H2", hostName: "Laptop", room: "q".repeat(43) };
      const { app, hosts } = mount(undefined, { pairings: [pairing, h2], syncMs: 30_000, visible: () => visible });
      const one = hosts.get("H1")!, two = hosts.get("H2")!;
      const lists = () => [one.ops("bots.list").length, two.ops("bots.list").length];
      await app.loadHost(app.hosts.get("H1")!);
      await app.loadHost(app.hosts.get("H2")!);
      app.selectHost("H1"); // loaded already: no read of its own
      app.openChat("B1");
      await vi.advanceTimersByTimeAsync(0);
      expect(lists()).toEqual([1, 1]);
      // Laptop drops: only Studio is read again.
      two.connState = "connecting";
      two.options.onState?.("connecting");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(lists()).toEqual([2, 1]);
      // Hidden: nothing, however long (the open chat not read either).
      const readsBeforePause = one.ops("chat.read").length;
      visible = false;
      app.pause();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(lists()).toEqual([2, 1]);
      expect(one.ops("chat.read")).toHaveLength(readsBeforePause);
      const readsHidden = one.ops("chat.read").length;
      // Back in front (focus, pageshow and visibilitychange together): one read now for the live host, none for the one
      // still connecting, and the open chat read with it.
      visible = true;
      app.resume(); app.resume(); app.resume();
      await vi.advanceTimersByTimeAsync(0);
      expect(lists()).toEqual([3, 1]);
      expect(one.ops("chat.read")).toHaveLength(readsHidden + 1);
      // Laptop back: its catch-up after the reconnect reads it, and its own timer runs from then.
      two.connState = "live";
      two.options.onState?.("live");
      two.options.onChanged?.(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(lists()).toEqual([3, 2]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(lists()).toEqual([4, 3]);
      // Laptop's reads never touch Studio's open chat.
      expect(two.ops("chat.read")).toHaveLength(0);
      // Studio removed: its timer goes with it; Laptop goes on.
      const studioReads = one.ops("chat.read").length;
      app.removeHost("H1");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lists()).toEqual([4, 5]);
      expect(one.ops("chat.read")).toHaveLength(studioReads);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A WebSocket the test drives by hand: each `new` is one connection attempt. */
class FakeSocket {
  static made: FakeSocket[] = [];
  private readonly handlers = new Map<string, Array<(event: { data?: unknown }) => void>>();
  constructor(readonly url: string) { FakeSocket.made.push(this); }
  addEventListener(type: string, handler: (event: { data?: unknown }) => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
  }
  send(_frame?: string): void {}
  close(): void {}
  emit(type: string, data?: unknown): void { for (const handler of this.handlers.get(type) ?? []) handler({ data }); }
}

describe("remote v1 page: relay refusals", () => {
  it("quick refusals (a relay restarting) only reconnect; refusals over at least 10 s mark the device revoked", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    FakeSocket.made = [];
    const states: ConnState[] = [];
    const conn = new LiveConnection(pairing, { url: "ws://relay/ws", backoffMs: [100], onState: (state) => states.push(state) });
    /** The relay refuses the newest attempt and closes it; the page waits out its backoff (≤ 100 ms) and tries again. */
    const refuse = () => {
      const socket = FakeSocket.made.at(-1)!;
      socket.emit("message", JSON.stringify({ t: "error", code: "denied" }));
      socket.emit("close");
      vi.advanceTimersByTime(100);
    };
    try {
      conn.start();
      for (let i = 0; i < 5; i++) refuse();
      expect(conn.connState).not.toBe("revoked");
      expect(FakeSocket.made).toHaveLength(6);
      vi.advanceTimersByTime(5_000);
      // A join that goes through starts the run over: the refusals before it no longer count toward the 10 s.
      FakeSocket.made.at(-1)!.emit("message", JSON.stringify({ t: "joined", peer: "p" }));
      FakeSocket.made.at(-1)!.emit("close");
      vi.advanceTimersByTime(100);
      const runStart = Date.now();
      // Refused once a second from here on: revoked once the run has lasted 10 s, not before.
      const revoked = (): boolean => conn.connState === "revoked";
      while (!revoked() && FakeSocket.made.length < 100) { refuse(); if (!revoked()) vi.advanceTimersByTime(900); }
      expect(Date.now() - runStart).toBeGreaterThanOrEqual(10_000);
      expect(Date.now() - runStart).toBeLessThan(12_000);
      expect(conn.connState).toBe("revoked");
      expect(states.at(-1)).toBe("revoked");
      expect(await conn.call("bots.list")).toMatchObject({ ok: false, error: { code: "revoked" } });
    } finally {
      conn.stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe("remote v1 page: an older host agent", () => {
  it("is told of the watched chat only when it says it sends running text", () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    FakeSocket.made = [];
    const conn = new LiveConnection(pairing, { url: "ws://relay/ws" });
    const sent: string[] = [];
    try {
      conn.start();
      const socket = FakeSocket.made.at(-1)!;
      socket.send = (frame?: string) => { sent.push(String(frame)); };
      const ready = (features?: number) => socket.emit("message", JSON.stringify({ t: "d", d: JSON.stringify({ t: "ready", features }) }));
      ready();
      conn.watch("B1");
      expect(sent.join()).not.toContain("watch");
      ready(1);
      expect(sent.join()).toContain("watch");
    } finally {
      conn.stop();
      vi.unstubAllGlobals();
    }
  });
});

describe("remote v1 page: the first real iPhone's screenshots (2026-12-16)", () => {
  const css = readFileSync(join(__dirname, "../../web-remote/remote.css"), "utf8");
  const withCss = () => { const style = document.createElement("style"); style.textContent = css; document.head.append(style); return style; };

  it("lays a bot's chat line out as a bubble, not as a 40 px bot list row (the lines piled up on each other)", async () => {
    const style = withCss();
    try {
      const lines = [
        { id: "b1", role: "bot", text: "a long answer\nover several lines", time: "", state: "done", cut: false },
        { id: "n1", role: "notice", text: "a notice", time: "", state: null, cut: false },
        { id: "u1", role: "user", text: "mine", time: "", state: null, cut: false },
      ];
      const { app, root } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines } } : defaultAuto(op) });
      app.openChat("B1");
      await flush();
      const line = (id: string) => root.querySelector<HTMLElement>(`[data-line='${id}']`)!;
      // `.bot` and `.notice` are other parts' classes (bot list row, page notice): a line never wears them.
      for (const id of ["b1", "n1", "u1"]) expect([...line(id).classList].filter((name) => ["bot", "notice", "user", "error", "host"].includes(name))).toEqual([]);
      expect(getComputedStyle(line("b1")).height).not.toBe("40px");
      expect(getComputedStyle(line("b1")).display).not.toBe("flex");
      expect(getComputedStyle(line("u1")).alignSelf).toBe("flex-end");
      expect(getComputedStyle(line("n1")).alignSelf).toBe("center");
      // The composer is below the scroll box, not in it: what bounces does not take it along.
      const composer = root.querySelector(".composer")!;
      expect(composer.closest(".main")).toBeNull();
      expect(composer.previousElementSibling).toBe(root.querySelector(".main"));
      expect(getComputedStyle(composer).position).toBe("relative");
      // Hidden with no chat open (jsdom's cascade does not weigh specificity: the rule and what it matches).
      expect(css).toContain(".app:not(.chat-open) .composer { display: none; }");
      app.closeChat();
      expect(composer.matches(".app:not(.chat-open) .composer")).toBe(true);
    } finally { style.remove(); }
  });

  it("draws a bot's avatar as its shape (an SVG), never the shape's name as text", async () => {
    const shapes = ["burst", "clover", "diamond", "circle", "square", "triangle", "hexagon", "moon"];
    const bots = shapes.map((shape, i) => bot(`B${i}`, `bot ${i}`, { avatar: shape }));
    const waiting = bots.map((item) => ({ ...waitingQ1, botId: item.id }));
    const { app, root } = mount(undefined, { auto: () => (op) => op === "bots.list" ? { ok: true, result: { bots, waiting } } : defaultAuto(op) });
    await app.loadHost(app.hosts.get("H1")!);
    const check = (selector: string) => {
      const avatars = [...root.querySelectorAll<HTMLElement>(selector)];
      expect(avatars).toHaveLength(shapes.length);
      avatars.forEach((avatar, i) => {
        expect(avatar.textContent).toBe("");
        const svg = avatar.querySelector("svg")!;
        expect(svg).not.toBeNull();
        expect(svg.dataset.shape).toBe(shapes[i]);
        expect(svg.querySelector("g")!.childElementCount).toBeGreaterThan(0);
      });
    };
    check(".pick .bot .avatar");
    // An unknown or empty shape draws as the main bot's circle.
    app.hosts.get("H1")!.bots = [bot("B1", "odd", { avatar: "🤖" }), bot("B2", "none")];
    app.render();
    expect([...root.querySelectorAll<SVGElement>(".pick .avatar svg")].map((svg) => svg.dataset.shape)).toEqual(["circle", "circle"]);
    expect(root.querySelector(".pick .avatar")!.textContent).toBe("");
  });

  it("shows **bold** and `code` in chat lines and notes for the computer, built as elements (text never parsed as HTML)", async () => {
    const text = "Run `npm i` then **check <b>it</b>** and `**not bold**`; a lone ** stays.";
    const lines = [{ id: "m1", role: "bot", text, time: "", state: "done", cut: false }];
    const { app, root } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines } }
      : op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha")], waiting: [{ ...waitingQ1, messageId: null, answerable: false, text: "Pick `--car none` or **stop**" }] } } : null });
    await app.loadHost(app.hosts.get("H1")!);
    app.openChat("B1");
    await flush();
    const waitingText = root.querySelector(".waiting-text")!;
    expect(waitingText.textContent).toBe("Pick --car none or stop");
    expect([...waitingText.querySelectorAll("code")].map((el) => el.textContent)).toEqual(["--car none"]);
    expect([...waitingText.querySelectorAll("strong")].map((el) => el.textContent)).toEqual(["stop"]);
    const body = root.querySelector("[data-line='m1'] .text")!;
    expect(body.textContent).toBe("Run npm i then check <b>it</b> and **not bold**; a lone ** stays.");
    expect([...body.querySelectorAll("code")].map((el) => el.textContent)).toEqual(["npm i", "**not bold**"]);
    expect([...body.querySelectorAll("strong")].map((el) => el.textContent)).toEqual(["check <b>it</b>"]);
    expect(body.querySelector("b")).toBeNull();
    // Two bold runs on one line are two (a one-character run included), never one from the first ** to the last.
    const two = document.createElement("div");
    two.append(...inline("**1** of **3**"));
    expect([...two.querySelectorAll("strong")].map((el) => el.textContent)).toEqual(["1", "3"]);
  });
});

describe("remote v1 page: the redesign (design 2026-12-16)", () => {
  const css = readFileSync(join(__dirname, "../../web-remote/remote.css"), "utf8");
  const ask = (over: Record<string, unknown> = {}) => ({
    botId: "B1", messageId: "q1", text: "1. Fast / 2. Slow", at: null, answerable: true, question: "Which way?",
    choices: [{ label: "Fast", detail: null, recommended: true }, { label: "Slow", detail: "careful", recommended: false }], ...over,
  });
  const listOf = (bots: unknown[], waiting: unknown[]) => (op: string): CallResult | null => op === "bots.list" ? { ok: true, result: { bots, waiting } } : null;

  it("counts waiting questions in indigo badges, apart from unread", async () => {
    const { app, root } = mount(undefined, { auto: () => listOf([bot("B1", "alpha", { unread: 3 }), bot("B2", "beta", { unread: 2 })], [ask()]) });
    await app.loadHost(app.hosts.get("H1")!);
    expect(root.querySelector(".pick [data-bot='B1'] .badge")!.className).toBe("badge waiting");
    expect(root.querySelector(".pick [data-bot='B2'] .badge")!.className).toBe("badge");
    expect(css).toContain(".badge.waiting { background: var(--ask); color: var(--on-ask); }");
  });

  const NOW = Date.parse("2026-12-22T12:00:00.000Z");
  const WEEK = 7 * 24 * 60 * 60_000;
  const ago = (ms: number) => new Date(NOW - ms).toISOString();
  const open = async (bots: unknown[], waiting: unknown[]) => {
    const rig = mount(undefined, { now: () => NOW, auto: () => listOf(bots, waiting) });
    await rig.app.loadHost(rig.app.hosts.get("H1")!);
    return rig;
  };
  const texts = (root: ParentNode, selector: string) => [...root.querySelectorAll(selector)].map((el) => el.textContent);
  /** A host answering the list, and a chat with these lines. */
  const serving = async (bots: unknown[], waiting: unknown[], lines: unknown[] = []) => {
    const rig = mount(undefined, { now: () => NOW, auto: () => (op: string) => op === "chat.read" ? { ok: true, result: { botId: "B1", lines, more: false, running: null } } : listOf(bots, waiting)(op) });
    await rig.app.loadHost(rig.app.hosts.get("H1")!);
    return rig;
  };

  it("counts only current questions, everywhere; a row marks earlier ones and what is for the computer", async () => {
    const { root } = await open(
      [bot("B1", "alpha", { unread: 4 }), bot("B2", "beta")],
      [
        ask({ messageId: "old", question: "Old one?", at: ago(WEEK + 1) }),
        ask({ messageId: "replied", question: "Replied one?", at: ago(60_000), replied: true }),
        ask({ botId: "B2", messageId: "edge", question: "Week old?", at: ago(WEEK) }),
        ask({ botId: "B2", messageId: "unknown", question: "No time?", at: null }),
        ask({ botId: "B2", messageId: "desk", question: "On the computer?", at: ago(1_000), answerable: false }),
      ]);
    const row = (id: string) => root.querySelector(`.pick [data-bot='${id}']`)!;
    // The boundary: exactly 7 days is current, a millisecond more is earlier; an unknown time is current.
    expect(texts(root, ".host-menu .badge")).toEqual(["2"]);
    expect(row("B1").querySelector(".preview.ask-line")).toBeNull();
    expect(row("B1").querySelector(".badge")!.className).toBe("badge");
    expect(row("B1").querySelector(".badge")!.textContent).toBe("4");
    expect(row("B1").querySelector(".mark.earlier")!.getAttribute("aria-label")).toBeTruthy();
    expect(row("B1").querySelector(".mark.computer")).toBeNull();
    // Its row keeps counting what needs you on the computer.
    expect(row("B2").querySelector(".badge.waiting")!.textContent).toBe("3");
    expect(row("B2").querySelector(".mark.computer")).not.toBeNull();
    expect(row("B2").querySelector(".mark.earlier")).toBeNull();
  });

  it("answers in the chat a question further back than the lines read, once", async () => {
    const { app, root, host } = await serving([bot("B1", "alpha"), bot("B2", "beta")], [ask({ replied: true }), ask({ botId: "B2", messageId: "q2" })]);
    app.openChat("B1");
    await flush();
    // Another bot's question never comes into this chat.
    expect(root.querySelector(".lines [data-line='q2']")).toBeNull();
    const line = () => root.querySelector<HTMLElement>(".lines [data-line='q1']")!;
    const choices = () => [...line().querySelectorAll<HTMLButtonElement>(".choice")];
    expect(choices().map((c) => c.querySelector(".label")!.textContent)).toEqual(["Fast", "Slow"]);
    expect(choices().map((c) => c.classList.contains("recommended"))).toEqual([true, false]);
    choices()[1]!.click();
    expect(host().ops("chat.choose")).toHaveLength(0);
    line().querySelector<HTMLButtonElement>(".answer")!.click();
    line().querySelector<HTMLButtonElement>(".answer")?.click();
    await flush();
    expect(host().ops("chat.choose").map((item) => [item.args.botId, item.args.messageId, item.args.index])).toEqual([["B1", "q1", 1]]);
  });

  it("shows the lines seen when a row's question is not among them and the host is not live", async () => {
    const { app, root, host } = await serving([bot("B1", "alpha")], [ask({ answerable: false, question: undefined, choices: undefined })],
      [{ id: "b1", role: "bot", text: "Seen before.", time: ago(1_000), state: "done", cut: false }]);
    app.openChat("B1");
    await flush();
    const seen = () => root.querySelector(".lines [data-line='b1']")?.textContent;
    expect(seen()).toContain("Seen before.");
    app.closeChat();
    host().options.onState?.("offline");
    root.querySelector<HTMLButtonElement>(".pick .bot-row[data-bot='B1'] .bot")!.click();
    expect(app.botId).toBe("B1");
    expect(seen()).toContain("Seen before.");
  });

  it("adds no question from a list that is still the kept one", async () => {
    const { app, root } = await serving([bot("B1", "alpha")], [ask()]);
    app.hosts.get("H1")!.stored = true;
    app.openChat("B1");
    await flush();
    expect(root.querySelector(".lines [data-line='q1']")).toBeNull();
  });

  it("leaves earlier questions out of the chat head's count", async () => {
    const options = [{ label: "Red", detail: null, recommended: false }];
    const asks = (id: string, age: number) => ({ id, role: "bot", text: `${id}?`, time: ago(age), state: "done", cut: false, answerable: true, choices: options, chosen: null });
    const said = { id: "u1", role: "user", text: "later words", time: ago(3_000), state: "done", cut: false };
    // Unlisted: `stale` is over 7 days old, `before` has the user's words after it; `replied` is listed as written after.
    const lines = [asks("stale", WEEK + 1), asks("before", 5_000), said, asks("replied", 2_000), asks("now", 1_000)];
    const listed = [ask({ messageId: "replied", at: ago(2_000), replied: true }), ask({ messageId: "now", at: ago(1_000) })];
    const pill = async (chatLines: unknown[], waiting: unknown[]) => {
      document.body.replaceChildren();
      const rig = mount(undefined, {
        now: () => NOW,
        auto: () => (op: string) => op === "chat.read" ? { ok: true, result: { botId: "B1", lines: chatLines, more: false, running: null } } : listOf([bot("B1", "alpha")], waiting)(op),
      });
      await rig.app.loadHost(rig.app.hosts.get("H1")!);
      rig.app.openChat("B1");
      await flush();
      return rig.root.querySelector(".top .pill.wait")?.textContent ?? null;
    };
    expect(await pill(lines, listed)).toBe("1");
    expect(await pill(lines.slice(0, 4), listed.slice(0, 1))).toBeNull();
  });

  it("with an older host (no `replied`) files by age alone", async () => {
    const { root } = await open([bot("B1", "alpha")], [ask({ at: ago(1_000) }), ask({ messageId: "q2", at: ago(WEEK + 1) })]);
    expect(root.querySelector(".pick .badge.waiting")!.textContent).toBe("1");
    expect(root.querySelector(".pick .mark.earlier")).not.toBeNull();
  });

  it("shows no heading marks in a row's question", async () => {
    const { root } = await open([bot("B1", "alpha")], [ask({ question: "### Decide\nWhen to update?" })]);
    expect(root.querySelector(".pick .preview.ask-line")!.textContent).not.toContain("#");
  });

  it("a decision the host has no record of yet stays unconfirmed: picking and Send again send nothing", async () => {
    const { app, root, host } = await serving([bot("B1", "alpha")], [ask()]);
    app.openChat("B1");
    await flush();
    const line = () => root.querySelector<HTMLElement>(".lines [data-line='q1']")!;
    const choices = () => [...line().querySelectorAll<HTMLButtonElement>(".choice")];
    choices()[1]!.click();
    line().querySelector<HTMLButtonElement>(".answer")!.click();
    await flush();
    const sent = host().ops("chat.choose")[0]!;
    sent.answer({ ok: true, result: { key: sent.args.key, state: "unknown" } });
    await flush();
    await flush();
    choices()[1]?.click();
    line().querySelector<HTMLButtonElement>(".answer")?.click();
    await flush();
    expect(host().ops("chat.choose")).toHaveLength(1);
  });

  it("a question group further back takes one pick per question; Send is ready once each has one", async () => {
    const options = (a: string, b: string) => [{ label: a, detail: null, recommended: false }, { label: b, detail: null, recommended: false }];
    const group = { botId: "B1", messageId: "g1", text: "1. Colour? 2. Size?", at: null, answerable: true, question: "Two things", questions: [{ question: "Colour?", options: options("Red", "Blue") }, { question: "Size?", options: options("S", "L") }] };
    const { app, root, host } = await serving([bot("B1", "alpha")], [group]);
    app.openChat("B1");
    await flush();
    const line = () => root.querySelector<HTMLElement>(".lines [data-line='g1']")!;
    const option = (q: number, o: number) => line().querySelectorAll(".question")[q]!.querySelectorAll<HTMLButtonElement>(".choice")[o]!;
    expect([...line().querySelectorAll(".q")].map((el) => el.textContent)).toEqual(["Colour?", "Size?"]);
    option(0, 1).click();
    expect(line().querySelector<HTMLButtonElement>(".answer")!.disabled).toBe(true);
    option(1, 0).click();
    line().querySelector<HTMLButtonElement>(".answer")!.click();
    await flush();
    expect(host().ops("chat.answer").map((item) => [item.args.messageId, item.args.picks])).toEqual([["g1", [1, 0]]]);
  });

  it("under a chat's lines, says what is for the computer: tool approvals and questions not answerable here", async () => {
    const { app, root } = await serving([bot("B1", "alpha", { approvals: 2, problem: "Merge blocked" })], [{ botId: "B1", messageId: null, text: "From memory", at: null, answerable: false }]);
    expect(root.querySelector(".pick .mark.computer")).not.toBeNull();
    root.querySelector<HTMLButtonElement>(".pick .bot")!.click();
    await flush();
    expect(app.botId).toBe("B1");
    const foot = root.querySelector(".chat-foot")!;
    expect(foot.textContent).toContain("Merge blocked");
    expect(foot.textContent).toContain("From memory");
    expect(foot.textContent).toMatch(/2 tool approvals/);
  });

  it("says what stopped a bot in amber, not as a question waiting on the user", async () => {
    const { root } = await serving([bot("B1", "alpha", { problem: "Out of quota" })], []);
    expect(root.querySelector(".pick .preview.problem-line")!.textContent).toBe("Out of quota");
    expect(root.querySelector(".pick .preview.ask-line")).toBeNull();
  });

  it("brings a line into view above the work pill and jump button, not only above the composer", async () => {
    const { app, root } = await serving([bot("B1", "alpha")], []);
    const main = scrollBox(root);
    app.openChat("B1");
    await flush();
    const clear = (): number => remoteAppPrivates(app).clearBottom();
    main.scrollTop = 700; // at the end, nothing over the composer
    const bare = clear();
    main.scrollTop = 100; // read further back: the jump button shows
    expect(bare - clear()).toBe(48);
  });

  it("one host button (name, state, ▾) replaces the two host rows; its menu lists every host with its state and count, switches, removes, and adds by a pasted link", async () => {
    const h2: Pairing = { ...pairing, hostId: "H2", hostName: "Laptop", room: "q".repeat(43) };
    const { app, root } = mount(undefined, { pairings: [pairing, h2], auto: (hostId) => listOf([bot("B1", "alpha")], hostId === "H1" ? [waitingQ1] : []) });
    await app.loadHost(app.hosts.get("H1")!);
    await app.loadHost(app.hosts.get("H2")!);
    const chip = () => root.querySelector<HTMLButtonElement>(".top .host-chip")!;
    expect(chip().textContent).toContain("Laptop");
    expect(chip().querySelector(".dot.live")).not.toBeNull();
    expect(root.querySelector(".side .hosts, .side .host")).toBeNull();
    const menu = () => root.querySelector<HTMLElement>(".host-menu")!;
    expect(menu().hidden).toBe(true);
    chip().click();
    expect(menu().hidden).toBe(false);
    const rows = [...menu().querySelectorAll(".host")];
    expect(rows.map((row) => row.querySelector(".host-label")!.textContent)).toEqual(["Laptop", "Studio"]);
    expect(rows.map((row) => row.querySelector(".badge")?.textContent ?? null)).toEqual([null, "1"]);
    expect(rows[0]!.textContent).toContain("Connected");
    rows[1]!.querySelector<HTMLButtonElement>(".host-pick")!.click();
    expect(app.hostId).toBe("H1");
    expect(menu().hidden).toBe(true);
    chip().click();
    menu().querySelector<HTMLButtonElement>(".host-add")!.click();
    expect(menu().querySelector<HTMLInputElement>(".pair-card .pair-paste")?.hidden).toBe(false);
  });

  it("with an older host (no `idle`) groups as before: Main bot, Maintainer, Pinned, bots with questions or work, the rest under Idle; search finds any", async () => {
    const running = { id: "w1", title: "job", status: "running", startedAt: 0, endedAt: null, waiting: null, engine: "claude", step: null };
    const bots = [
      bot("I1", "idle one", { lastAt: "2026-12-16T01:00:00.000Z" }),
      bot("W1", "working", { working: true, lastAt: "2026-12-16T05:00:00.000Z" }),
      bot("Q1", "asks", { lastAt: "2026-12-16T02:00:00.000Z" }),
      bot("P1", "pinned one", { pinned: true }),
      bot("M1", "Maintainer", { maintainer: true, avatar: "diamond" }),
      bot("R1", "runner", { workers: [running] }),
      bot("MB", "Main bot", { role: "main", avatar: "square", color: "#00A37A" }),
    ];
    const { app, root } = mount(undefined, { auto: () => listOf(bots, [{ ...waitingQ1, botId: "Q1" }]) });
    await app.loadHost(app.hosts.get("H1")!);
    const names = (selector: string) => [...root.querySelectorAll(`${selector} .bot .bot-name`)].map((el) => el.textContent);
    expect(names(".pick .bot-group.top")).toEqual(["Main bot", "Maintainer"]);
    expect(names(".pick .bot-group.pinned")).toEqual(["pinned one"]);
    expect(names(".pick .bot-group.rest")).toEqual(["asks", "working", "runner"]);
    const idle = root.querySelector<HTMLDetailsElement>(".pick details.idle")!;
    expect(idle.open).toBe(true);
    expect(idle.querySelector("summary")!.textContent).toMatch(/Idle.*1 bot/);
    expect(names(".pick details.idle")).toEqual(["idle one"]);
    // The face in the colour the desktop settled; a running worker's count on its row.
    expect(root.querySelector(".pick .bot-group.top .avatar svg g")!.getAttribute("fill")).toBe("#00A37A");
    expect(root.querySelector(".pick [data-bot='R1'] .mini")?.textContent).toContain("1");
    // Search: one list across the groups (Idle too); the field stays the same element while typing.
    const search = root.querySelector<HTMLInputElement>(".pick .search-input")!;
    search.focus();
    search.value = "ONE";
    search.dispatchEvent(new Event("input"));
    expect(root.querySelector(".pick .search-input")).toBe(search);
    expect(document.activeElement).toBe(search);
    expect(names(".pick")).toEqual(["pinned one", "idle one"]);
  });

  const worker = (id: string, over: Record<string, unknown> = {}) => ({ id, title: `job ${id}`, status: "running", startedAt: NOW - 12 * 60_000, endedAt: null, waiting: null, engine: "claude", step: null, ...over });
  const names = (root: ParentNode, selector: string) => texts(root, `${selector} .bot .bot-name`);
  const at = (hour: number) => `2026-12-22T0${hour}:00:00.000Z`;
  const column = () => [
    bot("I2", "idle two", { idle: true, rank: 1, pinned: true }),
    bot("I1", "idle one", { idle: true, rank: 0, lastAt: at(9) }),
    bot("R1", "older", { idle: false, lastAt: at(1) }),
    bot("R2", "newer", { idle: false, lastAt: at(2) }),
    bot("P2", "pin second", { idle: false, pinned: true, rank: 1 }),
    bot("P1", "pin first", { idle: false, pinned: true, rank: 0 }),
    bot("S1", "helper", { idle: false, parent: "R1" }),
    bot("M1", "Maintainer", { idle: false, maintainer: true }),
    bot("MB", "Main bot", { idle: false, role: "main" }),
  ];

  it("follows the desktop's left column: pinned in their order, the rest newest first, a folded Idle group that wins over pinned and keeps its waiting count; sub bots under their parent and in a search", async () => {
    const { app, root } = await open(column(), [ask({ botId: "I2" }), ask({ botId: "S1", messageId: "s1", question: "Sub asks?" })]);
    expect(names(root, ".pick .bot-group.top")).toEqual(["Main bot", "Maintainer"]);
    expect(names(root, ".pick .bot-group.pinned")).toEqual(["pin first", "pin second"]);
    // A question moves nobody: by newest activity alone.
    expect(names(root, ".pick .bot-group.rest")).toEqual(["newer", "older"]);
    const idle = root.querySelector<HTMLDetailsElement>(".pick details.idle")!;
    expect(idle.open).toBe(false);
    expect(idle.querySelector(".fold-count")!.textContent).toBe("2 bots");
    expect(idle.querySelector("summary .badge.waiting")!.textContent).toBe("1");
    expect(names(root, ".pick details.idle")).toEqual(["idle one", "idle two"]);
    // The sub bot is no row; its question counts on its parent's, which unfolds it.
    const parent = () => root.querySelector<HTMLElement>(".pick .bot-row[data-bot='R1']")!;
    expect(parent().querySelector(".bot-line .badge.waiting")!.textContent).toBe("1");
    parent().querySelector<HTMLButtonElement>(".mini")!.click();
    expect(parent().querySelector(".sub-bot")!.textContent).toContain("helper");
    const search = root.querySelector<HTMLInputElement>(".pick .search-input")!;
    search.value = "helper";
    search.dispatchEvent(new Event("input"));
    expect(names(root, ".pick")).toEqual(["helper"]);
    search.value = "idle";
    search.dispatchEvent(new Event("input"));
    expect(names(root, ".pick")).toEqual(["idle one", "idle two"]);
    search.value = "";
    search.dispatchEvent(new Event("input"));
    parent().querySelector<HTMLButtonElement>(".sub-bot")!.click();
    expect(app.botId).toBe("S1");
  });

  it("shows a change of the Idle group made on the computer on the open page", async () => {
    let bots = [bot("B1", "alpha", { idle: false }), bot("B2", "beta", { idle: false })];
    const { app, root, host } = mount(undefined, { auto: () => (op) => listOf(bots, [])(op) });
    await app.loadHost(app.hosts.get("H1")!);
    expect(root.querySelector(".pick details.idle")).toBeNull();
    bots = [bot("B1", "alpha", { idle: false }), bot("B2", "beta", { idle: true, rank: 0 })];
    host().options.onChanged?.(null);
    await later(200);
    expect(names(root, ".pick details.idle")).toEqual(["beta"]);
    expect(names(root, ".pick .bot-group.rest")).toEqual(["alpha"]);
  });

  it("unfolds a row's running workers with step or wait, engine and time; ended ones are listed nowhere", async () => {
    const bots = [
      bot("B1", "alpha", { idle: false, workers: [worker("w0", { status: "completed", endedAt: NOW - 1_000, title: "old job" }), worker("w1", { step: "Read core/x.ts" }), worker("w2", { engine: "codex", waiting: "job 3649", startedAt: NOW - 62 * 60_000 })] }),
      bot("B3", "done", { idle: false, workers: [worker("w9", { status: "completed", endedAt: NOW, title: "shipped" })] }),
    ];
    const { app, root } = await serving(bots, []);
    const row = (id: string) => root.querySelector<HTMLElement>(`.pick .bot-row[data-bot='${id}']`)!;
    expect(row("B3").querySelector(".mini")).toBeNull();
    const mini = row("B1").querySelector<HTMLButtonElement>(".mini")!;
    expect(mini.textContent).toBe("2");
    mini.click();
    const running = [...row("B1").querySelectorAll(".sub")];
    expect(running.map((item) => item.querySelector(".sub-title")!.textContent)).toEqual(["job w1", "job w2"]);
    expect(running[0]!.querySelector(".sub-step")!.textContent).toBe("Read core/x.ts");
    expect(running[1]!.querySelector(".sub-step.waiting")!.textContent).toContain("job 3649");
    expect(running.map((item) => item.querySelector<SVGElement>(".eng")!.dataset.engine)).toEqual(["claude", "codex"]);
    expect(running.map((item) => item.querySelector(".sub-time")!.textContent)).toEqual(["12m", "1h 2m"]);
    expect(row("B1").textContent).not.toContain("old job");
    app.openChat("B3");
    await flush();
    expect(root.querySelector(".chat-foot")?.textContent ?? "").not.toContain("shipped");
    expect(root.querySelector(".crew")).toBeNull();
  });

  it("has no tab bar, and opens the list whatever the page held before", async () => {
    const kv = new MemoryKeyValue();
    kv.setItem("botling-remote.v1.tab", "progress");
    const { app, root } = mount(kv, { nav: { push: () => undefined, back: () => undefined, onPop: () => undefined, onChat: () => true } as never });
    await app.loadHost(app.hosts.get("H1")!);
    expect(root.querySelector(".tabs, .tab, .pane-waiting, .pane-progress")).toBeNull();
    expect(app.botId).toBeNull();
    expect(root.querySelector(".pick .bot")).not.toBeNull();
  });

  it("a chat reads like the desktop's: a 40 px face beside a bot's bubble, yours on the right in --user-bubble; the head has back, the bot, its state and a waiting pill; an option is picked, then sent", async () => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    try {
      const lines = [
        { id: "u1", role: "user", text: "mine", time: "", state: null, cut: false },
        { id: "b1", role: "bot", text: "an answer", time: "", state: "done", cut: false },
        chat.lines[0]!,
      ];
      const { app, root, host } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines } }
        : op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha", { working: true })], waiting: [waitingQ1] } } : null });
      await app.loadHost(app.hosts.get("H1")!);
      app.openChat("B1");
      await flush();
      const head = root.querySelector(".top")!;
      expect(head.querySelector(".host-chip")).toBeNull();
      expect(head.querySelector(".back")).not.toBeNull();
      expect(head.querySelector(".chat-who .bot-name")!.textContent).toBe("alpha");
      expect(head.querySelector(".chat-state")!.textContent).toMatch(/Writing/);
      expect(head.querySelector(".pill.wait")).not.toBeNull();
      // No face on a line; the head's still shows the bot (awake: it works).
      expect(root.querySelector(".lines .avatar")).toBeNull();
      expect(head.querySelector(".chat-who .avatar svg")).not.toBeNull();
      expect(css).toMatch(/--user-bubble:\s*#161616/);
      expect(css).toMatch(/\.line\.role-user \.bubble\s*\{[^}]*background:\s*var\(--user-bubble\)/);
      // The bot name goes back to the bot list.
      const line = () => root.querySelector("[data-line='q1']")!;
      line().querySelectorAll<HTMLButtonElement>(".choice")[1]!.click();
      expect(host().ops("chat.choose")).toHaveLength(0);
      line().querySelector<HTMLButtonElement>(".answer")!.click();
      await flush();
      expect(host().ops("chat.choose").map((item) => item.args.index)).toEqual([1]);
      head.querySelector<HTMLButtonElement>(".chat-who")!.click();
      expect(app.botId).toBeNull();
    } finally { style.remove(); }
  });
});

describe("remote v1 page: charts (html_render)", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const DOC = "<!doctype html><html><head><meta charset=\"utf-8\">\n<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'\">\n"
    + "<style>:root{--bg:#FFFFFF}</style><style>.mine{--bg:red}</style></head><body><svg id=\"probe\"></svg></body></html>";
  const chartLine = { id: "r1", role: "bot", text: `Before\n\n<render id="${A}"/>\n\nAfter`, time: "", state: "done", cut: false,
    renders: [{ id: A, title: "Chart", height: 300 }, { id: B, title: "Second", height: null }] };

  /** A stand-in IntersectionObserver: a card counts as near only when the test says so. */
  class FakeObserver {
    static all: FakeObserver[] = [];
    readonly targets = new Set<Element>();
    constructor(readonly callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void, readonly options: { root?: Element | null; rootMargin?: string }) { FakeObserver.all.push(this); }
    observe(target: Element): void { this.targets.add(target); }
    unobserve(target: Element): void { this.targets.delete(target); }
    disconnect(): void { this.targets.clear(); }
    static near(target: Element): void { for (const observer of FakeObserver.all) if (observer.targets.has(target)) observer.callback([{ target, isIntersecting: true }]); }
  }
  afterEach(() => { vi.unstubAllGlobals(); FakeObserver.all = []; });

  const open = async (lines: unknown[] = [chartLine]) => {
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    let shown = lines;
    const mounted = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines: shown } } : op === "render.get" ? null : defaultAuto(op) });
    mounted.app.openChat("B1");
    await flush();
    return { ...mounted, setLines: (next: unknown[]) => { shown = next; } };
  };
  const card = (root: HTMLElement, id: string) => root.querySelector<HTMLElement>(`[data-line='r1'] [data-render='${id}']`)!;
  const answerLast = async (host: ScriptedHost, result: CallResult) => { host.ops("render.get").at(-1)!.answer(result); await flush(); await flush(); };
  const fromFrame = (frame: HTMLIFrameElement, data: unknown, origin = "null", source: Window | null = frame.contentWindow) =>
    window.dispatchEvent(new MessageEvent("message", { source, origin, data }));

  it("places charts at their marker line (the rest above), reads one only near the view, and shows it in a sandboxed card.html frame, never in the page", async () => {
    const { root, host } = await open();
    const parts = [...root.querySelector("[data-line='r1'] > .bubble")!.children].map((el) => el.classList.contains("text") ? `text:${el.textContent}` : `chart:${(el as HTMLElement).dataset.render}`);
    expect(parts).toEqual([`chart:${B}`, "text:Before", `chart:${A}`, "text:After"]);
    expect(root.querySelector("[data-line='r1']")!.classList.contains("has-renders")).toBe(true);
    expect(root.querySelector("[data-line='r1']")!.textContent).not.toContain("<render");
    // Not near yet: nothing read; the placeholder holds the height the bot asked for.
    expect(host().ops("render.get")).toEqual([]);
    expect(card(root, A).style.minHeight).toBe("300px");
    expect(FakeObserver.all[0]!.options.root).toBe(root.querySelector(".main"));
    FakeObserver.near(card(root, A));
    expect(host().ops("render.get").map((call) => call.args)).toEqual([{ botId: "B1", id: A }]);
    await answerLast(host(), { ok: true, result: { botId: "B1", id: A, html: DOC } });
    const frame = card(root, A).querySelector("iframe")!;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("src")).toBe("/card.html");
    expect(frame.hasAttribute("srcdoc")).toBe(false);
    expect(frame.style.height).toBe("300px");
    expect(frame.getAttribute("title")).toBe("Chart");
    // The bot's HTML is never part of this page.
    expect(document.getElementById("probe")).toBeNull();
    expect(root.innerHTML).not.toContain("probe");
    // The chart goes to that frame's own window when it says it is ready, from an opaque origin only.
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    fromFrame(frame, { type: "botling-card-ready" }, "https://elsewhere.test");
    fromFrame(frame, { type: "botling-card-ready" }, "null", window);
    expect(post).not.toHaveBeenCalled();
    fromFrame(frame, { type: "botling-card-ready" });
    expect(post).toHaveBeenCalledTimes(1);
    const [sent, target] = post.mock.calls[0]! as unknown as [{ type: string; html: string }, string];
    expect(target).toBe("*");
    expect(sent.type).toBe("botling-card");
    // The page's theme variables, right after the chart's base style, ahead of its own styles.
    const dark = "<style>@media (prefers-color-scheme: dark){:root{color-scheme:dark;";
    expect(sent.html).toContain(`<style>:root{--bg:#FFFFFF}</style>${dark}--bg:#0A0A0A;`);
    expect(sent.html.indexOf("--bg:#0A0A0A")).toBeLessThan(sent.html.indexOf(".mine"));
    expect(sent.html.replace(/<style>@media \(prefers-color-scheme: dark\)\{:root\{color-scheme:dark;[^<]*<\/style>/, "")).toBe(DOC);
    // Its height comes from the chart, bounded; anything else is ignored.
    fromFrame(frame, { type: "botling-html-height", height: 512 });
    expect(frame.style.height).toBe("512px");
    for (const height of [-1, 1.5, "900", null]) fromFrame(frame, { type: "botling-html-height", height });
    fromFrame(frame, { type: "botling-html-height", height: 900 }, "https://elsewhere.test");
    expect(frame.style.height).toBe("512px");
    fromFrame(frame, { type: "botling-html-height", height: 99_999 });
    expect(frame.style.height).toBe("4096px");
    // The other chart was never near: never read.
    expect(host().ops("render.get")).toHaveLength(1);
  });

  it("reads a chart once: a new line leaves its frame in place, and the chat opened again shows it without reading", async () => {
    const { app, root, host, setLines } = await open();
    FakeObserver.near(card(root, A));
    await answerLast(host(), { ok: true, result: { botId: "B1", id: A, html: DOC } });
    const frame = card(root, A).querySelector("iframe")!;
    let moved = 0;
    new MutationObserver((records) => { for (const record of records) for (const node of record.removedNodes) if (node.contains(frame)) moved++; }).observe(root, { childList: true, subtree: true });
    setLines([chartLine, { id: "n1", role: "bot", text: "a new line", time: "", state: "done", cut: false }]);
    host().options.onChanged?.(["B1"]);
    for (let i = 0; i < 5; i++) await flush();
    expect(root.querySelector("[data-line='n1']")).not.toBeNull();
    expect(card(root, A).querySelector("iframe")).toBe(frame);
    await flush();
    expect(moved).toBe(0);
    app.closeChat();
    app.openChat("B1");
    await flush();
    FakeObserver.near(card(root, A));
    await flush();
    await flush();
    expect(card(root, A).querySelector("iframe")).not.toBeNull();
    expect(card(root, A).querySelector("iframe")).not.toBe(frame);
    expect(host().ops("render.get")).toHaveLength(1);
  });

  it("says a chart too large or gone is for the computer; any other failure offers to try again", async () => {
    const { root, host } = await open();
    FakeObserver.near(card(root, A));
    await answerLast(host(), { ok: false, error: { code: "too_large", message: "" } });
    expect(card(root, A).querySelector("iframe")).toBeNull();
    expect(card(root, A).querySelector(".render-note")!.textContent).toMatch(/computer|電腦/);
    expect(card(root, A).querySelector("button")).toBeNull();
    FakeObserver.near(card(root, B));
    await answerLast(host(), { ok: false, error: { code: "unavailable", message: "" } });
    const retry = card(root, B).querySelector<HTMLButtonElement>(".render-retry")!;
    expect(retry.getAttribute("aria-label")).toBeTruthy();
    expect(retry.querySelector("svg")).not.toBeNull();
    expect(card(root, B).querySelector(".render-note")!.textContent).not.toMatch(/computer|電腦/);
    retry.click();
    expect(host().ops("render.get").map((call) => call.args.id)).toEqual([A, B, B]);
    await answerLast(host(), { ok: true, result: { botId: "B1", id: B, html: DOC } });
    expect(card(root, B).querySelector("iframe")!.style.height).toBe("240px");
  });

  it("reads at most two charts at once, the nearest to the screen next, and tries a busy answer again", async () => {
    const ids = ["1", "2", "3", "4", "5"].map((c) => c.repeat(64));
    const line = { id: "r1", role: "bot", text: "", time: "", state: "done", cut: false, renders: ids.map((id) => ({ id, title: "Chart", height: 100 })) };
    const { root, host } = await open([line]);
    // The chat's visible part is 0..600; where each chart's card is.
    const tops = [-500, -350, -200, 1100, 100];
    root.querySelector<HTMLElement>(".main")!.getBoundingClientRect = () => ({ top: 0, bottom: 600 }) as DOMRect;
    ids.forEach((id, i) => { card(root, id).getBoundingClientRect = () => ({ top: tops[i]!, bottom: tops[i]! + 100 }) as DOMRect; });
    for (const id of ids) FakeObserver.near(card(root, id));
    const asked = () => host().ops("render.get").map((call) => call.args.id);
    const answer = async (n: number, result: CallResult) => { host().ops("render.get")[n]!.answer(result); await flush(); await flush(); };
    const drawn = (id: string): CallResult => ({ ok: true, result: { botId: "B1", id, html: DOC } });
    expect(asked()).toEqual([ids[0], ids[1]]);
    await answer(0, drawn(ids[0]!));
    expect(asked()).toEqual([ids[0], ids[1], ids[4]]);
    await answer(1, drawn(ids[1]!));
    expect(asked()).toEqual([ids[0], ids[1], ids[4], ids[2]]);
    await answer(2, { ok: false, error: { code: "busy", message: "" } });
    await vi.waitFor(() => expect(asked()).toEqual([ids[0], ids[1], ids[4], ids[2], ids[4]]), { timeout: 5_000 });
    expect(card(root, ids[4]!).querySelector(".render-note")).toBeNull();
    await answer(4, drawn(ids[4]!));
    expect(card(root, ids[4]!).querySelector("iframe")).not.toBeNull();
    expect(asked().at(-1)).toBe(ids[3]);
  });

  const charts = (count: number) => ({ id: "r1", role: "bot", text: "", time: "", state: "done", cut: false,
    renders: Array.from({ length: count }, (_, i) => ({ id: String(i + 1).repeat(64), title: "Chart", height: 100 })) });

  it("does not read a chart still waiting when its chat was closed", async () => {
    const line = charts(4);
    const { app, root, host } = await open([line]);
    for (const { id } of line.renders) FakeObserver.near(card(root, id));
    expect(host().ops("render.get")).toHaveLength(2);
    app.closeChat();
    for (const call of host().ops("render.get")) call.answer({ ok: true, result: { botId: "B1", id: call.args.id, html: DOC } });
    await flush();
    await flush();
    expect(host().ops("render.get")).toHaveLength(2);
  });

  it("counts the reads out per computer: one computer's unanswered charts do not hold another's", async () => {
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    const line = charts(3);
    const h2: Pairing = { ...pairing, hostId: "H2", hostName: "Laptop", room: "q".repeat(43) };
    const { app, root, hosts } = mount(undefined, { pairings: [pairing, h2], auto: () => (op) => op === "chat.read"
      ? { ok: true, result: { botId: "B1", more: false, running: null, lines: [line] } } : op === "render.get" ? null : defaultAuto(op) });
    const near = async (hostId: string) => {
      app.selectHost(hostId);
      app.openChat("B1");
      await flush();
      for (const { id } of line.renders) FakeObserver.near(card(root, id));
    };
    await near("H1");
    expect(hosts.get("H1")!.ops("render.get")).toHaveLength(2);
    await near("H2");
    expect(hosts.get("H2")!.ops("render.get")).toHaveLength(2);
  });

  it("puts a chart frame in the page only once it is sandboxed (its sandbox set before its src and before it is inserted)", async () => {
    const { root, host } = await open();
    const inserted: Array<[string | null, string | null]> = [];
    const original = Element.prototype.replaceChildren;
    const spy = vi.spyOn(Element.prototype, "replaceChildren").mockImplementation(function (this: Element, ...nodes: Array<Node | string>) {
      for (const node of nodes) if (node instanceof HTMLIFrameElement) inserted.push([node.getAttribute("sandbox"), node.getAttribute("src")]);
      return original.apply(this, nodes);
    });
    try {
      FakeObserver.near(card(root, A));
      await answerLast(host(), { ok: true, result: { botId: "B1", id: A, html: DOC } });
    } finally { spy.mockRestore(); }
    expect(card(root, A).querySelector("iframe")).not.toBeNull();
    expect(inserted).toEqual([["allow-scripts", "/card.html"]]);
  });

  it("keeps a chat at its end when a chart grows once loaded; not under a finger, not when read further back", async () => {
    // iOS has no scroll anchoring: a chart that reports its height after it loaded pushed the chat's end down, and the
    // next replies no longer followed (the chat was over 48 px from its end).
    const { root, host } = await open();
    const main = root.querySelector<HTMLElement>(".main")!;
    const frameHeight = () => Number.parseInt(root.querySelector<HTMLElement>("iframe")?.style.height || "300", 10);
    let top = 0;
    Object.defineProperty(main, "scrollHeight", { configurable: true, get: () => 700 + frameHeight() });
    Object.defineProperty(main, "clientHeight", { configurable: true, get: () => 300 });
    Object.defineProperty(main, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = value; } });
    FakeObserver.near(card(root, A));
    await answerLast(host(), { ok: true, result: { botId: "B1", id: A, html: DOC } });
    const frame = card(root, A).querySelector("iframe")!;
    main.scrollTop = 700; // at its end: 1000 - 300
    fromFrame(frame, { type: "botling-html-height", height: 512 });
    expect([frame.style.height, main.scrollTop]).toEqual(["512px", 1212]);
    // A finger on the chat: it grows, the chat is left where the finger holds it.
    main.dispatchEvent(new Event("touchstart"));
    fromFrame(frame, { type: "botling-html-height", height: 600 });
    expect([frame.style.height, main.scrollTop]).toEqual(["600px", 1212]);
    main.dispatchEvent(new Event("touchend"));
    // Read further back: left there.
    main.scrollTop = 400;
    fromFrame(frame, { type: "botling-html-height", height: 700 });
    expect([frame.style.height, main.scrollTop]).toEqual(["700px", 400]);
  });
});

describe("remote v1 page: card.html, the chart frame's own script", () => {
  const script = /<script>([\s\S]*?)<\/script>/.exec(readFileSync(join(__dirname, "../../web-remote/card.html"), "utf8"))![1]!;
  type Listener = (event: { source: unknown; data: unknown }) => void;

  /** Runs card.html's script with its window, parent, listeners and document stood in for. */
  const run = (framed: boolean) => {
    const listeners: Listener[] = [];
    const parent = { postMessage: vi.fn() };
    const self: { parent?: unknown; postMessage: ReturnType<typeof vi.fn> } = { postMessage: vi.fn() };
    self.parent = framed ? parent : self;
    const add = vi.fn((type: string, listener: Listener) => { if (type === "message") listeners.push(listener); });
    const remove = vi.fn((type: string, listener: Listener) => { const at = listeners.indexOf(listener); if (type === "message" && at >= 0) listeners.splice(at, 1); });
    const written: string[] = [];
    const doc = { open: () => { written.push("<open>"); }, write: (html: string) => { written.push(html); }, close: () => { written.push("<close>"); } };
    new Function("window", "addEventListener", "removeEventListener", "document", script)(self, add, remove, doc);
    const send = (data: unknown, source: unknown = parent) => { for (const listener of [...listeners]) listener({ source, data }); };
    return { parent, self, add, written, send };
  };

  it("says it is ready to its parent, then writes the first chart its parent sends, once; anything else changes nothing", () => {
    const { parent, written, send } = run(true);
    expect(parent.postMessage.mock.calls).toEqual([[{ type: "botling-card-ready" }, "*"]]);
    send({ type: "botling-card", html: "<p>from elsewhere</p>" }, { postMessage: vi.fn() });
    send({ type: "botling-card-ready", html: "<p>wrong type</p>" });
    send({ type: "botling-card", html: 42 });
    send({ type: "botling-card" });
    send(null);
    expect(written).toEqual([]);
    send({ type: "botling-card", html: "<p>one</p>" });
    expect(written).toEqual(["<open>", "<p>one</p>", "<close>"]);
    send({ type: "botling-card", html: "<p>two</p>" });
    expect(written).toEqual(["<open>", "<p>one</p>", "<close>"]);
  });

  it("does nothing opened on its own (not in a frame): no ready message, no listener", () => {
    const { self, add, written, send } = run(false);
    expect(self.postMessage).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    send({ type: "botling-card", html: "<p>one</p>" }, self);
    expect(written).toEqual([]);
  });
});

describe("remote v1 page: the iPhone's second look (2026-12-16)", () => {
  const css = readFileSync(join(__dirname, "../../web-remote/remote.css"), "utf8");
  const row = (id: string, over: Record<string, unknown> = {}) => ({ id, role: "bot", text: `line ${id}`, time: "", state: "done", cut: false, ...over });

  it("leaves the chat where the finger put it: a redraw with nothing new, or a new line while touching, never pulls it to its end", async () => {
    // A real iPhone: dragged up slowly from the newest line, the chat snapped back on every redraw (any bot's notice redraws
    // the page) while it was still within 48 px of its end, so it could not be scrolled at all.
    let shown: RemoteChat = { botId: "B1", more: false, running: null, lines: [row("l1")] };
    const { app, root, host } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: shown } : defaultAuto(op) });
    const main = scrollBox(root);
    app.openChat("B1");
    await flush();
    expect(main.scrollTop).toBe(1000);
    main.scrollTop = 680; // 20 px above the end
    app.render();
    expect(main.scrollTop).toBe(680);
    host().options.onChanged?.(["B2"]);
    await later(20);
    expect(main.scrollTop).toBe(680);
    // A finger on the chat: this chat's new line does not pull it either.
    main.dispatchEvent(new Event("touchstart"));
    shown = { ...shown, lines: [...shown.lines, row("l2")] };
    host().options.onChanged?.(["B1"]);
    await later(20);
    expect(root.querySelector("[data-line='l2']")).not.toBeNull();
    expect(main.scrollTop).toBe(680);
    // The finger lifted near the end: the next new line follows to the end, as before.
    main.dispatchEvent(new Event("touchend"));
    shown = { ...shown, lines: [...shown.lines, row("l3")] };
    host().options.onChanged?.(["B1"]);
    await later(20);
    expect(main.scrollTop).toBe(1000);
  });

  it("does not set the scroll of a chat read further back when a redraw moves nothing (a set under the finger stops it)", async () => {
    const { app, root } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines: [1, 2, 3, 4, 5].map((n) => row(`l${n}`)) } } : defaultAuto(op) });
    const main = scrollBox(root);
    let top = 0;
    let sets = 0;
    Object.defineProperty(main, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { sets++; top = value; } });
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const index = (this as HTMLElement).dataset?.line ? [...this.parentElement!.querySelectorAll("[data-line]")].indexOf(this) : -1;
      const y = index < 0 ? 0 : index * 200 - main.scrollTop;
      return { top: y, bottom: y + (index < 0 ? 300 : 200), left: 0, right: 390, width: 390, height: 200, x: 0, y, toJSON: () => ({}) } as DOMRect;
    };
    try {
      app.openChat("B1");
      await flush();
      top = 230;
      sets = 0;
      app.render();
      app.render();
      expect([sets, main.scrollTop]).toEqual([0, 230]);
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });

  it("draws a relay line apart from the replies, a long worker note folded to its title and first line, as the computer does", async () => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    try {
      const long = `Note from worker "importer": Finished the import.\n${"row ".repeat(80)}\nthird\nfourth`;
      const lines = [
        row("n1", { role: "relay", text: long }),
        row("n2", { role: "relay", text: 'Note from worker "importer": short news' }),
        row("n3", { role: "relay", text: `Question from worker "importer": ${"why ".repeat(80)}` }),
        row("b1"),
      ];
      const { app, root } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines } } : defaultAuto(op) });
      app.openChat("B1");
      await flush();
      const line = (id: string) => root.querySelector<HTMLElement>(`[data-line='${id}']`)!;
      for (const id of ["n1", "n2", "n3"]) {
        expect(line(id).classList.contains("role-relay")).toBe(true);
        expect(getComputedStyle(line(id)).alignSelf).toBe("center");
        expect(getComputedStyle(line(id)).fontSize).toBe("13px");
      }
      expect(getComputedStyle(line("b1")).alignSelf).not.toBe("center");
      // Folded: the title and the first line; the whole note behind a toggle.
      expect(line("n1").querySelector(".relay-title")!.textContent).toBe('Note from worker "importer"');
      expect(line("n1").querySelector(".relay-preview")!.textContent).toBe("Finished the import.…");
      const full = () => line("n1").querySelector<HTMLElement>(".relay-full")!;
      expect(full().hidden).toBe(true);
      const toggle = line("n1").querySelector<HTMLButtonElement>(".relay-toggle")!;
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      toggle.click();
      expect([full().hidden, full().textContent, toggle.getAttribute("aria-expanded")]).toEqual([false, long, "true"]);
      app.render();
      expect(full().hidden).toBe(false);
      // Short notes and questions are shown whole, as on the computer.
      for (const id of ["n2", "n3"]) {
        expect(line(id).querySelector(".relay-toggle")).toBeNull();
        expect(line(id).querySelector(".text")!.textContent).toBe(lines.find((item) => item.id === id)!.text);
      }
    } finally { style.remove(); }
  });

  it("hears a touch end on the line it started on even when a redraw took that line away; leaving the page clears a touch", async () => {
    // Review of 294aa178: a finger on the streaming last line, taken away mid-touch; its touchend goes to the detached line.
    let shown: RemoteChat = { botId: "B1", more: false, running: null, lines: [row("l1", { state: "streaming", text: "a" })] };
    const { app, root, host } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: shown } : defaultAuto(op) });
    const main = scrollBox(root);
    app.openChat("B1");
    await flush();
    main.scrollTop = 700; // at its end
    const finger = root.querySelector<HTMLElement>("[data-line='l1'] .text")!;
    finger.dispatchEvent(new Event("touchstart", { bubbles: true }));
    shown = { ...shown, lines: [row("l1b", { state: "streaming", text: "ab" })] };
    host().options.onChanged?.(["B1"]);
    await later(20);
    expect([finger.isConnected, main.scrollTop]).toEqual([false, 700]);
    finger.dispatchEvent(new Event("touchend", { bubbles: true }));
    shown = { ...shown, lines: [row("l1", { text: "abc" }), row("l2")] };
    host().options.onChanged?.(["B1"]);
    await later(20);
    expect([root.querySelector("[data-line='l2']") !== null, main.scrollTop]).toEqual([true, 1000]);
    // A touch whose end never came (the page went to the background mid-touch): over once the page is left.
    main.scrollTop = 700;
    main.dispatchEvent(new Event("touchstart"));
    app.pause();
    app.resume();
    shown = { ...shown, lines: [...shown.lines, row("l3")] };
    host().options.onChanged?.(["B1"]);
    await later(20);
    expect([root.querySelector("[data-line='l3']") !== null, main.scrollTop]).toEqual([true, 1000]);
  });

  it("keeps a chat at its end when its last line grows in place (same count, the streaming reply rebuilt)", async () => {
    let shown: RemoteChat = { botId: "B1", more: false, running: null, lines: [row("l1"), row("l2", { state: "streaming", text: "a" })] };
    const { app, root, host } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: shown } : defaultAuto(op) });
    const main = scrollBox(root);
    app.openChat("B1");
    await flush();
    main.scrollTop = 680; // 20 px above the end, no finger
    shown = { ...shown, lines: [row("l1"), row("l2", { state: "streaming", text: "ab" })] };
    host().options.onChanged?.(["B1"]);
    await later(20);
    expect(root.querySelector("[data-line='l2'] .text")!.textContent).toBe("ab");
    expect(main.scrollTop).toBe(1000);
  });

  it("folds a worker note over 240 characters or over 3 lines, exactly 240 in 3 lines whole; an opened one stays open when rebuilt", async () => {
    const head = 'Note from worker "importer": ';
    let lines = [
      row("long", { role: "relay", text: head + "x".repeat(241) }), // one line, 241 characters
      row("edge", { role: "relay", text: head + `${"a".repeat(78)}\n${"b".repeat(80)}\n${"c".repeat(80)}` }), // 240 characters, 3 lines
      row("rows", { role: "relay", text: head + "one\ntwo\nthree\nfour" }), // 4 short lines
    ];
    const { app, root, host } = mount(undefined, { auto: () => (op) => op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines } } : defaultAuto(op) });
    app.openChat("B1");
    await flush();
    const line = (id: string) => root.querySelector<HTMLElement>(`[data-line='${id}']`)!;
    expect(["long", "edge", "rows"].map((id) => line(id).querySelector(".relay-toggle") !== null)).toEqual([true, false, true]);
    expect(line("edge").querySelector(".text")!.textContent).toBe(lines[1]!.text);
    line("rows").querySelector<HTMLButtonElement>(".relay-toggle")!.click();
    const before = line("rows");
    lines = lines.map((item) => item.id === "rows" ? { ...item, time: "2026-12-16T12:00:00.000Z" } : item);
    host().options.onChanged?.(["B1"]);
    await later(20);
    expect(line("rows")).not.toBe(before);
    expect([line("rows").querySelector<HTMLElement>(".relay-full")!.hidden, line("rows").querySelector(".relay-toggle")!.getAttribute("aria-expanded")]).toEqual([false, "true"]);
  });
});

describe("remote v1 page: the phone's screens", () => {
  const running = { turnId: "T1", replyId: "r1", steps: ["Read a.ts"] };
  const reading = (lines: unknown[], turn: () => unknown) => () => (op: string): CallResult | null =>
    op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: turn(), lines } }
      : op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha", { working: true })], waiting: [] } } : null;

  /** The chat open on a host that announces `features`. */
  async function opened(features: number, lines: unknown[] = chat.lines, turn: () => unknown = () => running, options: MountOptions = {}) {
    const page = mount(undefined, { auto: reading(lines, turn), ...options });
    Object.assign(page.host(), { features });
    page.host().options.onState!("live");
    await page.app.loadHost(page.app.hosts.get("H1")!);
    page.app.openChat("B1");
    await flush();
    await flush();
    return page;
  }
  const stopButton = (root: HTMLElement) => root.querySelector<HTMLButtonElement>(".work-stop")!;

  it("shows one busy sign, the work strip with its dots, and says writing until the reply has words", async () => {
    let turn: unknown = running;
    const lines: unknown[] = [];
    const { root, host } = await opened(2, lines, () => turn);
    const strip = () => root.querySelector<HTMLElement>(".work")!;
    const read = async (step: string) => { host().options.onChanged!(["B1"]); await vi.waitFor(() => expect(strip().querySelector(".work-text")!.textContent).toBe(step)); };
    const signs = () => [...root.querySelectorAll<HTMLElement>(".dots")].map((dots) => dots.parentElement === strip() && !strip().hidden);
    const said = () => strip().querySelector(".sr")!.textContent;
    expect(signs()).toEqual([true]);
    expect(strip().getAttribute("aria-atomic")).toBe("false");
    expect(root.querySelector(".lines .running, .lines .typing")).toBeNull();
    expect([strip().getAttribute("role"), strip().querySelector(".work-text")!.textContent, said()]).toEqual(["status", "Read a.ts", "Writing…"]);
    // No step yet: the strip's words already say writing, once.
    turn = { turnId: "T1", replyId: "r1", steps: [] };
    await read("Writing…");
    expect(said()).toBe("");
    turn = running;
    lines.push({ h: "bbbbbbbbbbbb", id: "r1", role: "bot", text: "so far", time: "", state: "streaming", cut: false });
    await read("Read a.ts");
    expect([signs(), said()]).toEqual([[true], ""]);
  });

  it("floats the work pill over the composer, clear of the jump button, and the composer nearer the keyboard", () => {
    const css = readFileSync(join(__dirname, "../../web-remote/remote.css"), "utf8");
    expect(css).toMatch(/^\.work \{[^}]*left: 50%; transform: translateX\(-50%\); width: max-content; max-width: calc\(100% - 96px\);/m);
    expect(css).toMatch(/^\.jump \{[^}]*right: -1px;[^}]*width: 36px;/m);
    expect(css).toContain(".app.kb .composer { margin-bottom: 4px; }");
    expect(css).toContain(".chat-open .main { padding: 12px 16px 14px; }");
    // Nothing solid behind the pill or the jump button: the chat shows beside them.
    expect(css).not.toMatch(/\.composer:has\(> \.(work|jump)/);
    expect(css).toMatch(/prefers-reduced-motion: reduce\) \{[^}]*\.work \.dots i \{ animation: none; \}/);
  });

  it("stops the reply on screen by its turn and shows stopping until a read shows it over", async () => {
    let turn: unknown = running;
    const { root, host, store } = await opened(2, [], () => turn);
    expect(root.querySelector(".work-text")!.textContent).toBe("Read a.ts");
    stopButton(root).click();
    await flush();
    const sent = host().ops("turn.stop");
    expect(sent.map((item) => [item.args.botId, item.args.turnId])).toEqual([["B1", "T1"]]);
    expect(root.querySelector(".work-text")!.textContent).toBe("Stopping…");
    expect(stopButton(root).disabled).toBe(true);
    sent[0]!.answer({ ok: true, result: { key: sent[0]!.args.key, state: "done" } });
    await flush();
    await flush();
    expect(store.unconfirmed()).toEqual([]);
    expect(root.querySelector(".work-text")!.textContent).toBe("Stopping…");
    turn = null;
    host().options.onChanged!(["B1"]);
    await flush();
    await flush();
    expect(root.querySelector<HTMLElement>(".work")!.hidden).toBe(true);
  });

  it("keeps a stop tapped offline for that turn only, and says quietly that it had finished", async () => {
    let turn: unknown = running;
    const { root, host, store } = await opened(2, [], () => turn);
    host().connState = "offline";
    host().options.onState!("offline");
    stopButton(root).click();
    await flush();
    expect(host().ops("turn.stop")).toHaveLength(0);
    expect(store.unconfirmed()).toMatchObject([{ op: "turn.stop", turnId: "T1", queued: true }]);
    // A newer reply runs by the time the connection is back: the stop still names the old one.
    turn = { turnId: "T2", replyId: "r2", steps: [] };
    host().connState = "live";
    host().options.onState!("live");
    await flush();
    await flush();
    const sent = host().ops("turn.stop");
    expect(sent.map((item) => item.args.turnId)).toEqual(["T1"]);
    sent[0]!.answer({ ok: false, error: { code: "finished", message: "That reply already finished." } });
    await flush();
    await flush();
    expect(store.unconfirmed()).toEqual([]);
    expect(root.querySelector(".notice")!.textContent).toBe("That reply had already finished");
    expect(host().ops("turn.stop")).toHaveLength(1);
  });

  it("sends a stored stop for the turn it names, not the one the chat shows now", async () => {
    const { host, store } = await opened(2);
    store.addUnconfirmed({ key: "stored-stop-01", hostId: "H1", botId: "B1", op: "turn.stop", text: "", turnId: "T0", at: Date.now(), queued: true });
    host().options.onState!("live");
    await flush();
    await flush();
    expect(host().ops("turn.stop").map((item) => item.args.turnId)).toEqual(["T0"]);
  });

  it("refuses a stop at once while not connected, never holding it to go later", async () => {
    const conn = new LiveConnection({ hostId: "H1", hostName: "Mac", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d", expiresAt: 0 }, { url: "ws://127.0.0.1:1/ws" });
    expect(await conn.call("turn.stop", { botId: "B1", turnId: "T1", key: "stop-offline-1" })).toMatchObject({ ok: false, error: { code: "offline" } });
    conn.stop();
  });

  /** `q1`'s card with words typed in its own-words field; `answered` then makes the chat show the question taken. */
  async function typed(words: string) {
    let lines = chat.lines;
    const page = await opened(2, [], () => null, { auto: () => (op) => op === "chat.read" ? { ok: true, result: { ...chat, lines } } : op === "bots.list" ? defaultAuto(op) : null });
    const field = page.root.querySelector<HTMLInputElement>(".other-input")!;
    field.value = words;
    field.dispatchEvent(new Event("input"));
    const answered = async () => {
      lines = chat.lines.map((line) => ({ ...line, answerable: false, chosen: 0 }));
      page.host().options.onChanged!(["B1"]);
      await later(20);
    };
    const composer = () => page.root.querySelector<HTMLTextAreaElement>(".composer-input")!.value;
    return { ...page, answered, composer };
  }
  const send = (root: HTMLElement) => root.querySelector<HTMLButtonElement>(".lines .ic .answer")!;

  it("puts words typed on a card into the draft, once, when the question is answered elsewhere", async () => {
    const { root, store, host, answered, composer } = await typed("Neither of them");
    await answered();
    expect([composer(), store.draft("H1", "B1")]).toEqual(["Neither of them", "Neither of them"]);
    expect(root.querySelector(".notice")!.textContent).toBe("That question had already been answered");
    host().options.onChanged!(["B1"]);
    await later(20);
    expect(composer()).toBe("Neither of them");
  });

  it("hands back nothing for words the host took, and hands back refused ones", async () => {
    for (const [result, draft] of [[{ state: "done" }, ""], [{ state: "failed", error: { code: "already_answered", message: "This question was already answered." } }, "My own way"]] as const) {
      const { root, host, answered, composer } = await typed("My own way");
      send(root).click();
      await flush();
      const [sent] = host().ops("chat.answer");
      // The chat shows it over before the call is answered: nothing is handed back yet.
      await answered();
      expect(composer()).toBe("");
      sent!.answer({ ok: true, result: { key: sent!.args.key, ...result } });
      await later(20);
      host().options.onChanged!(["B1"]);
      await later(20);
      expect(composer()).toBe(draft);
      document.body.replaceChildren();
    }
  });

  it("drops the chat entry a reload left, so the first back press works", async () => {
    const calls: string[] = [];
    let pop = () => {};
    const nav = { push: () => calls.push("push"), back: () => { calls.push("back"); pop(); }, onPop: (run: () => void) => { pop = run; }, onChat: () => true };
    const { app } = await opened(2, [], () => null, { nav });
    expect(calls).toEqual(["back", "push"]);
    pop();
    expect(app.botId).toBeNull();
  });

  it("says quietly that a stop waiting too long was dropped", async () => {
    const { root, host, store } = await opened(2, [], () => null);
    store.addUnconfirmed({ key: "stale-stop-01", hostId: "H1", botId: "B1", op: "turn.stop", text: "", turnId: "T0", at: Date.now() - 25 * 60 * 60_000, queued: true });
    host().options.onState!("live");
    await later(20);
    expect(host().ops("turn.stop")).toHaveLength(0);
    expect(store.unconfirmed()).toEqual([]);
    expect(root.querySelector(".notice")!.textContent).toBe("A stop waited too long to be sent and was dropped");
  });

  it("offers neither stop nor own words to a host that does not announce them", async () => {
    const { root } = await opened(1);
    expect(stopButton(root).hidden).toBe(true);
    expect(root.querySelectorAll(".lines .choice").length).toBe(2);
    expect(root.querySelector(".other-input")).toBeNull();
  });

  it("answers on the card: a pick sends nothing until Send; words take the pick's place and go as the question's answer", async () => {
    const { root, host } = await opened(2, chat.lines, () => null);
    expect(root.querySelector(".sheet")).toBeNull();
    expect(send(root).disabled).toBe(true);
    root.querySelectorAll<HTMLButtonElement>(".lines .choice")[1]!.click();
    expect(host().ops("chat.choose")).toHaveLength(0);
    const field = root.querySelector<HTMLInputElement>(".other-input")!;
    field.value = "Neither";
    field.dispatchEvent(new Event("input"));
    expect(root.querySelector(".lines .choice.picked")).toBeNull();
    // Changed in place: the field being typed in is the same element.
    expect(root.querySelector(".other-input")).toBe(field);
    // A pick empties it again.
    root.querySelector<HTMLButtonElement>(".lines .choice")!.click();
    expect([field.value, root.querySelector(".other-input") === field]).toEqual(["", true]);
    field.value = "Neither";
    field.dispatchEvent(new Event("input"));
    send(root).click();
    await flush();
    expect(host().ops("chat.answer").map((item) => [item.args.messageId, item.args.text])).toEqual([["q1", "Neither"]]);
    expect(host().ops("chat.choose")).toHaveLength(0);
  });

  it("does not send on the Enter that ends an IME composition", async () => {
    const { root, host } = await opened(2, chat.lines, () => null);
    const field = root.querySelector<HTMLInputElement>(".other-input")!;
    field.dispatchEvent(new Event("compositionstart"));
    field.value = "zhu";
    field.dispatchEvent(new Event("input"));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true }));
    await flush();
    expect(host().ops("chat.answer")).toHaveLength(0);
    field.value = "注";
    field.dispatchEvent(new Event("compositionend"));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await flush();
    expect(host().ops("chat.answer").map((item) => item.args.text)).toEqual(["注"]);
  });

  it("sends a group's picks and own words together, once every question has one", async () => {
    const options = [{ label: "Red", detail: null, recommended: false }];
    const group = { id: "g1", role: "bot", text: "Two", time: "", state: "done", cut: false, answerable: true, questions: [{ question: "Colour?", options }, { question: "Size?", options }] };
    const { root, host } = await opened(2, [group], () => null);
    expect(root.querySelectorAll(".other-input")).toHaveLength(2);
    root.querySelector<HTMLButtonElement>(".lines .choice")!.click();
    expect(send(root).disabled).toBe(true);
    const field = root.querySelectorAll<HTMLInputElement>(".other-input")[1]!;
    field.value = "XXL";
    field.dispatchEvent(new Event("input"));
    send(root).click();
    await flush();
    expect(host().ops("chat.answer").map((item) => item.args.picks)).toEqual([[0, { other: "XXL" }]]);
  });

  it("draws a card an older agent sent as one question again as the group, with no reload", async () => {
    const options = [{ label: "Red", detail: null, recommended: false }, { label: "Blue", detail: null, recommended: false }];
    const old = { id: "g1", role: "bot", text: "Two", time: "", state: "done", cut: false, answerable: true, choices: options, chosen: null };
    let lines: RemoteChat["lines"] = [old];
    const { root, host } = await opened(2, [], () => null, { auto: () => (op) => op === "chat.read" ? { ok: true, result: { ...chat, lines } } : op === "bots.list" ? defaultAuto(op) : null });
    // A tap made on the old card is kept: it was the first question's.
    root.querySelectorAll<HTMLButtonElement>(".lines .choice")[1]!.click();
    const { choices: _choices, chosen: _chosen, ...rest } = old;
    lines = [{ ...rest, questions: [{ question: "Colour?", options }, { question: "Size?", options }], picked: null }];
    host().options.onChanged!(null);
    await later(20);
    expect(root.querySelectorAll(".lines .question")).toHaveLength(2);
    expect(send(root).disabled).toBe(true);
    root.querySelectorAll(".lines .question")[1]!.querySelector<HTMLButtonElement>(".choice")!.click();
    send(root).click();
    await flush();
    expect(host().ops("chat.answer").map((item) => item.args.picks)).toEqual([[1, 0]]);
    expect(host().ops("chat.choose")).toHaveLength(0);
  });

  it("counts the current open questions on the head's pill and steps through exactly those", async () => {
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const question = (id: string, minutes: number) => ({ ...chat.lines[0]!, id, time: at(minutes) });
    // `old` was asked before the user wrote again: earlier, on its card but not counted.
    const lines = [question("old", 50), { id: "u1", role: "user", text: "hm", time: at(40), state: "done", cut: false }, question("q1", 30), question("q2", 20)];
    const { root } = await opened(2, lines, () => null);
    const pill = () => root.querySelector<HTMLButtonElement>(".top .pill.wait")!;
    expect(pill().textContent).toBe("2");
    const flashed = () => [...root.querySelectorAll<HTMLElement>(".line.flash")].map((el) => el.dataset.line);
    const seen: Array<Array<string | undefined>> = [];
    for (let i = 0; i < 3; i++) { pill().click(); seen.push(flashed()); }
    expect(seen).toEqual([["q1"], ["q2"], ["q1"]]);
    expect(root.querySelectorAll("[data-line='old'] .choice")).toHaveLength(2);
  });

  it("closes the chat on the system's back, and takes its history entry off on its own back", async () => {
    let pop = () => {};
    const calls: string[] = [];
    const nav = { push: () => calls.push("push"), back: () => { calls.push("back"); pop(); }, onPop: (run: () => void) => { pop = run; } };
    const { app, root } = await opened(2, [], () => null, { nav });
    pop();
    expect(app.botId).toBeNull();
    app.openChat("B1");
    root.querySelector<HTMLButtonElement>(".top .back")!.click();
    expect(app.botId).toBeNull();
    expect(calls).toEqual(["push", "push", "back"]);
  });

  it("shows on each row what the bot waits for, is doing, or said last", async () => {
    const now = Date.parse("2026-12-22T12:00:00.000Z");
    const bots = [
      bot("B1", "asks", { lastAt: "2026-12-22T11:00:00.000Z" }),
      bot("B2", "busy", { working: true, doing: "Editing composer" }),
      bot("B3", "idle", { last: "All done.", unread: 2, lastAt: "2026-12-21T11:00:00.000Z" }),
    ];
    const { app, root } = mount(undefined, { now: () => now, auto: () => (op) => op === "bots.list" ? { ok: true, result: { bots, waiting: [{ ...waitingQ1, botId: "B1" }] } } : null });
    await app.loadHost(app.hosts.get("H1")!);
    const row = (id: string) => root.querySelector(`.pick [data-bot='${id}']`)!;
    expect(row("B1").querySelector(".preview.ask-line")!.textContent).toContain(waitingQ1.text);
    expect(row("B2").querySelector(".preview.doing-line")!.textContent).toBe("Editing composer");
    expect(row("B3").querySelector(".preview")!.textContent).toBe("All done.");
    expect(row("B3").querySelector(".bot-time")!.textContent).toBe("Yesterday");
    expect(row("B3").querySelector(".badge:not(.waiting)")!.textContent).toBe("2");
  });
});

describe("remote v1 page: tool approvals", () => {
  const approval = {
    hash: "h".repeat(43), tool: "Bash", asker: null, blocked: false, command: "rm -rf build\u202e && echo done", note: "",
    buttons: [{ label: "Allow once", detail: null, action: "allowOnce" }, { label: "Always allow this command", detail: "For alpha, from now on", action: "alwaysAllow" }, { label: "Don't allow", detail: null, action: "deny" }],
  };
  const card = { id: "a1", role: "bot", text: "Wants to use `Bash`", time: "", state: "done", cut: false, elsewhere: true as const, approval, answerable: true, chosen: null };
  const answers = (lines: unknown[], over: Record<string, unknown> = {}) => (): ScriptedHost["auto"] => (op) =>
    op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha", { approvals: 1, ...over })], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: { ...chat, lines } } : null;
  const buttons = (root: HTMLElement) => [...root.querySelectorAll<HTMLButtonElement>(".approval-btn")];

  it("shows the whole command with hidden characters written out, sends the tapped button once, then says what was picked", async () => {
    const { app, root, store, host } = mount(new MemoryKeyValue(), { auto: answers([card]) });
    await flush();
    app.openChat("B1");
    await flush();
    expect(root.querySelector(".approval-command")!.textContent).toBe("rm -rf buildU+202E && echo done");
    expect(buttons(root).map((b) => b.dataset.action)).toEqual(["deny", "allowOnce", "alwaysAllow"]);
    expect(root.querySelector(".approval-always")!.textContent).toMatch(/Always allow this command.*For alpha, from now on/);
    buttons(root)[1]!.click();
    buttons(root)[1]!.click();
    await flush();
    expect(host().ops("approval.answer").map((item) => item.args)).toEqual([{ botId: "B1", messageId: "a1", index: 0, action: "allowOnce", hash: approval.hash, key: expect.any(String) }]);
    expect(host().ops("chat.choose")).toEqual([]);
    expect(buttons(root).every((b) => b.disabled)).toBe(true);
    const sent = host().ops("approval.answer")[0]!;
    sent.answer({ ok: true, result: { key: sent.args.key, state: "done" } });
    await flush();
    expect(buttons(root)).toEqual([]);
    expect(root.querySelector(".ic.approval .sent")!.textContent).toBe("Sent · Allow once");
    expect(store.unconfirmed()).toEqual([]);
  });

  it("says a refusal and leaves the buttons to try again", async () => {
    const { app, root, host } = mount(new MemoryKeyValue(), { auto: answers([card]) });
    await flush();
    app.openChat("B1");
    await flush();
    buttons(root)[1]!.click();
    await flush();
    host().ops("approval.answer")[0]!.answer({ ok: false, error: { code: "changed", message: "That card changed; nothing was sent." } });
    await flush();
    expect(root.querySelector(".notice")?.textContent).toMatch(/approval card changed/);
    expect(buttons(root).some((b) => b.disabled)).toBe(false);
  });

  it("offline, sends nothing and keeps nothing to send later", async () => {
    const { app, root, store, host } = mount(new MemoryKeyValue(), { auto: answers([card]) });
    await flush();
    app.openChat("B1");
    await flush();
    const tap = buttons(root)[1]!;
    host().connState = "offline";
    host().options.onState?.("offline");
    await flush();
    expect(buttons(root).every((b) => b.disabled)).toBe(true);
    // The button as it was before the connection went.
    tap.disabled = false;
    tap.click();
    await flush();
    expect(store.unconfirmed()).toEqual([]);
    host().options.onState?.("live");
    await flush();
    expect(host().ops("approval.answer")).toEqual([]);
  });

  it("gives a cut card, and an older host's approval, no buttons", async () => {
    const cut = { ...card, approval: undefined, approvalCut: true as const };
    const old = { ...card, id: "a2", approval: undefined };
    const { app, root } = mount(new MemoryKeyValue(), { auto: answers([cut, old]) });
    await flush();
    app.openChat("B1");
    await flush();
    expect(root.querySelector("[data-line='a1']")!.textContent).toMatch(/Not all it would do is shown here/);
    expect(root.querySelector("[data-line='a2']")!.textContent).toMatch(/Answer this on the computer/);
    expect(root.querySelectorAll(".approval-btn")).toHaveLength(0);
  });

  it("says on the bot's row what waits, opens at its card, and keeps the lock only for what is for the computer", async () => {
    const ask = { here: 1, messageId: "a1", tool: "Bash", text: "rm -rf build" };
    const { app, root } = mount(new MemoryKeyValue(), { auto: answers([card], { ask }) });
    await app.loadHost(app.hosts.get("H1")!);
    const row = root.querySelector("[data-bot='B1']")!;
    expect(row.querySelector(".preview")!.textContent).toBe("Bash rm -rf build");
    expect(row.querySelector(".badge.waiting")!.textContent).toBe("1");
    expect(row.querySelector(".mark.computer")).toBeNull();
    row.querySelector<HTMLButtonElement>(".bot")!.click();
    await flush();
    expect(app.botId).toBe("B1");
    expect(root.querySelector("[data-line='a1']")!.classList.contains("flash")).toBe(true);
    expect(root.querySelector(".chat-foot")).toBeNull();
  });

  it("counts open approval cards on the head's pill and steps through them; a blocked call's earlier one is not counted", async () => {
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const user = { id: "u1", role: "user", text: "leave the first", time: at(20), state: "done", cut: false };
    const lines = [
      // Blocked long ago, written past since: earlier. The one that expires is waited on whatever came after it.
      { ...card, id: "old", time: at(30), lasts: true },
      { ...card, id: "live", time: at(25) },
      user,
      { ...card, id: "new", time: at(10), lasts: true },
      { ...card, id: "long", time: at(5), approval: undefined, approvalCut: true },
    ];
    // The host's count: the one that expires, the new one, the too long one.
    const { app, root } = mount(new MemoryKeyValue(), { auto: answers(lines, { approvals: 3 }) });
    await flush();
    app.openChat("B1");
    await flush();
    const pill = () => root.querySelector<HTMLButtonElement>(".top .pill.wait")!;
    expect(pill().textContent).toBe("3");
    // The whole list: jsdom 27 answers a repeated `querySelector(".line.flash")` with its first result, after the class moved.
    const flashed = () => [...root.querySelectorAll<HTMLElement>(".line.flash")].map((el) => el.dataset.line);
    const seen: unknown[] = [];
    for (let i = 0; i < 3; i++) { pill().click(); seen.push(flashed()); }
    expect(seen).toEqual([["live"], ["new"], ["long"]]);
    // All three are cards in the chat: nothing more is said under it.
    expect(root.querySelector(".chat-foot")).toBeNull();
    expect(root.querySelectorAll("[data-line='old'] .approval-btn")).toHaveLength(3);
  });
});

describe("remote v1 page: where a chat opens, and marking it read", () => {
  const say = (id: string) => ({ id, role: "bot", text: id, time: "", state: "done", cut: false });
  const long = { botId: "B1", more: false, running: null, lines: ["a", "b", "c", "d", "e"].map(say) };
  const settle = async () => { for (let i = 0; i < 8; i++) await flush(); };

  /** A page over one host with one unread bot; `list` and `lines` can be changed between reads. */
  function reading(options: MountOptions = {}, reads = true) {
    const state = { unread: 3, lines: long.lines, waiting: [] as unknown[] };
    const page = mount(undefined, {
      ...options,
      auto: () => (op) => op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha", { unread: state.unread })], waiting: state.waiting } }
        : op === "chat.read" ? { ok: true, result: { ...long, lines: state.lines } } : null,
    });
    Object.assign(page.host(), { reads });
    const badge = () => page.root.querySelector(".pick .bot .badge:not(.waiting)")?.textContent ?? null;
    const marks = () => page.host().ops("chat.markRead");
    const list = async () => { await page.app.loadHost(page.app.hosts.get("H1")!); await settle(); };
    const tapRow = async () => { page.root.querySelector<HTMLButtonElement>(".pick .bot")!.click(); await settle(); };
    return { ...page, state, badge, marks, list, tapRow };
  }

  it("opens a row's chat at its newest line, going to its question only when that is among the newest lines", async () => {
    const seen: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) { seen.push((this as HTMLElement).dataset.line ?? ""); };
    try {
      for (const [messageId, reached] of [["b", []], ["c", ["c"]]] as const) {
        const page = reading();
        const main = scrollBox(page.root);
        page.state.waiting = [{ ...waitingQ1, messageId }];
        await page.list();
        seen.length = 0;
        await page.tapRow();
        expect(seen).toEqual(reached);
        if (!reached.length) expect(main.scrollTop).toBe(1000);
        expect(page.root.querySelector(".notice")?.textContent ?? "").toBe("");
        document.body.replaceChildren();
      }
    } finally { Element.prototype.scrollIntoView = original; }
  });

  it("puts the bot list back where it was on the way back from a chat", async () => {
    const page = reading();
    const main = scrollBox(page.root);
    await page.list();
    main.scrollTop = 300;
    await page.tapRow();
    expect(main.scrollTop).toBe(1000);
    page.app.closeChat();
    expect(main.scrollTop).toBe(300);
  });

  it("holds the lines in view when a chart above them grows, where the browser does not", async () => {
    const page = reading();
    const main = scrollBox(page.root);
    await page.list();
    await page.tapRow();
    main.scrollTop = 100;
    let above = 0;
    const rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const index = long.lines.findIndex((line) => line.id === this.dataset.line);
      const top = index < 0 ? 0 : index * 100 + above - main.scrollTop;
      return { top, bottom: top + (index < 0 ? 300 : 100), height: index < 0 ? 300 : 100 } as DOMRect;
    };
    try {
      remoteAppPrivates(page.app).cards.onResize(() => { above = 180; });
      expect(main.scrollTop).toBe(280);
    } finally { HTMLElement.prototype.getBoundingClientRect = rect; }
  });

  it("marks a chat read once its newest line is on screen, and takes the count away at once", async () => {
    const page = reading();
    scrollBox(page.root);
    await page.list();
    expect([page.badge(), page.marks().length]).toEqual(["3", 0]);
    await page.tapRow();
    expect(page.marks().map((sent) => sent.args)).toEqual([{ botId: "B1", through: "e" }]);
    page.app.closeChat();
    expect(page.badge()).toBeNull();
    page.marks()[0]!.answer({ ok: true, result: {} });
    await settle();
    expect(page.badge()).toBeNull();
    // A list asked after the host took it is believed again: newly unread.
    await later(5);
    page.state.unread = 1;
    await page.list();
    expect([page.badge(), page.marks().length]).toEqual(["1", 1]);
  });

  it("brings the count back when the host refuses, and does not ask again and again", async () => {
    const page = reading();
    scrollBox(page.root);
    await page.list();
    await page.tapRow();
    page.marks()[0]!.answer({ ok: false, error: { code: "unavailable", message: "no" } });
    await settle();
    await page.list();
    page.app.closeChat();
    expect([page.badge(), page.marks().length]).toEqual(["3", 1]);
  });

  it("marks what arrives while the chat is read at its end, after reading it", async () => {
    const page = reading();
    scrollBox(page.root);
    page.state.unread = 0;
    await page.list();
    await page.tapRow();
    expect(page.marks()).toHaveLength(0);
    const before = page.host().ops("chat.read").length;
    await later(5);
    page.state.unread = 1;
    page.state.lines = [...long.lines, say("f")];
    await page.list();
    expect(page.host().ops("chat.read").length).toBe(before + 1);
    expect(page.root.querySelector(".lines [data-line='f']")).not.toBeNull();
    expect(page.marks()).toHaveLength(1);
  });

  it("reads again soon after a sent message is taken, until its reply shows, then at the usual gap", async () => {
    const mine = { ...say("m1"), role: "user", text: "hi" };
    const state = { lines: [say("a")] as unknown[] };
    const { app, root, host } = mount(undefined, { readGapMs: 60_000, auto: () => (op, args) => op === "chat.read" ? { ok: true, result: { ...long, lines: state.lines } }
      : op === "chat.send" ? { ok: true, result: { key: args.key, state: "done", messageId: "r1" } } : defaultAuto(op) });
    app.openChat("B1");
    await settle();
    const reads = () => host().ops("chat.read").length;
    state.lines = [say("a"), mine];
    root.querySelector<HTMLTextAreaElement>(".composer-input")!.value = "hi";
    await app.sendMessage();
    await settle();
    const after = reads();
    // The reply lands right after that read: a notice gets it within the short gap, not the usual one.
    state.lines = [say("a"), mine, say("r1")];
    host().options.onChanged?.(["B1"]);
    await later(400);
    expect(reads()).toBe(after + 1);
    expect(root.querySelector(".lines [data-line='r1']")).not.toBeNull();
    host().options.onChanged?.(["B1"]);
    await later(400);
    expect(reads()).toBe(after + 1);
  });

  it("marks nothing while scrolled up, hidden, offline, or with an agent that does not take it", async () => {
    for (const how of ["up", "hidden", "offline", "old", "preview"] as const) {
      const page = reading(how === "hidden" ? { visible: () => false } : {}, how !== "old");
      const main = scrollBox(page.root);
      if (how === "preview") Object.defineProperty(remoteAppPrivates(page.app).files, "open", { get: () => true });
      page.state.unread = how === "up" ? 0 : 3;
      await page.list();
      if (how === "offline") page.host().options.onState!("offline");
      await page.tapRow();
      if (how === "up") {
        main.scrollTop = 100;
        await later(5);
        page.state.unread = 2;
        page.state.lines = [...long.lines, say("f")];
        await page.list();
        await page.app.readChat();
        await settle();
      }
      expect([how, page.marks().length]).toEqual([how, 0]);
      if (how === "up") {
        main.scrollTop = 700;
        main.dispatchEvent(new Event("scroll"));
        await settle();
        expect(page.marks()).toHaveLength(1);
      }
      document.body.replaceChildren();
    }
  });

  it("marks a chat opened on an older copy once its fresh lines are drawn, though read further up by then", async () => {
    const page = reading();
    const main = scrollBox(page.root);
    page.state.unread = 0;
    await page.list();
    await page.tapRow();
    page.app.closeChat();
    await later(5);
    page.state.unread = 3;
    page.state.lines = [...long.lines, say("f")];
    await page.list();
    // The read is slow: the copy shows, and the finger goes up to read before the answer.
    page.host().lag = 40;
    page.root.querySelector<HTMLButtonElement>(".pick .bot")!.click();
    await flush();
    expect(page.marks()).toHaveLength(0);
    main.scrollTop = 100;
    await later(150);
    expect(page.root.querySelector(".lines [data-line='f']")).not.toBeNull();
    expect(main.scrollTop).toBe(100);
    expect(page.marks().map((sent) => sent.args)).toEqual([{ botId: "B1", through: "f" }]);
    // What arrives after that, while still further up, stays unread.
    page.marks()[0]!.answer({ ok: true, result: {} });
    page.host().lag = 0;
    await later(5);
    page.state.unread = 1;
    page.state.lines = [...page.state.lines, say("g")];
    await page.list();
    await page.app.readChat();
    await settle();
    expect(page.root.querySelector(".lines [data-line='g']")).not.toBeNull();
    expect(page.marks()).toHaveLength(1);
  });

  it("keeps a reply that was still being written when the chat was opened unread, if it finishes while read further up", async () => {
    const page = reading();
    const main = scrollBox(page.root);
    page.state.unread = 0;
    page.state.lines = [...long.lines, { ...say("f"), state: "streaming" }];
    await page.list();
    await page.tapRow();
    main.scrollTop = 100;
    await later(5);
    page.state.unread = 1;
    page.state.lines = [...long.lines, say("f")];
    await page.list();
    await page.app.readChat();
    await settle();
    expect(page.marks()).toHaveLength(0);
    main.scrollTop = 700;
    main.dispatchEvent(new Event("scroll"));
    await settle();
    expect(page.marks().map((sent) => sent.args)).toEqual([{ botId: "B1", through: "f" }]);
  });

  it("marks a chat a row's tap opens at a question far from its end", async () => {
    const original = Element.prototype.scrollIntoView;
    let main: HTMLElement | null = null;
    Element.prototype.scrollIntoView = function () { main!.scrollTop = 100; };
    try {
      const page = reading();
      main = scrollBox(page.root);
      page.state.waiting = [{ ...waitingQ1, messageId: "c" }];
      await page.list();
      await page.tapRow();
      expect(main.scrollTop).toBeLessThan(1000 - 300 - 48);
      expect(page.marks().map((sent) => sent.args)).toEqual([{ botId: "B1", through: "e" }]);
    } finally { Element.prototype.scrollIntoView = original; }
  });

  it("does not take a redraw that drops lines above for the end of the chat, before its place is restored", async () => {
    const page = reading();
    const main = scrollBox(page.root);
    page.state.unread = 0;
    await page.list();
    await page.tapRow();
    // Read further up; the next read drops the oldest line above and adds two below.
    main.scrollTop = 500;
    const next = [...long.lines.slice(1), say("f"), say("g")];
    // Until the place is restored, the shorter content looks like its end.
    Object.defineProperty(main, "scrollHeight", { configurable: true, get: () => (main.scrollTop === 500 && page.root.querySelector(".lines [data-line='g']") ? 800 : 1000) });
    const rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const index = [...page.root.querySelectorAll(".lines [data-line]")].indexOf(this);
      const top = index < 0 ? 0 : index * 200 - main.scrollTop;
      return { top, bottom: top + (index < 0 ? 300 : 200), height: index < 0 ? 300 : 200 } as DOMRect;
    };
    try {
      await later(5);
      page.state.unread = 2;
      page.state.lines = next;
      await page.list();
      await page.app.readChat();
      await settle();
      expect(main.scrollTop).toBe(300);
      expect(page.marks()).toHaveLength(0);
    } finally { HTMLElement.prototype.getBoundingClientRect = rect; }
  });
});

describe("remote v1 page: older lines, copy and quote", () => {
  const said = (i: number) => ({ id: `n${i}`, role: i % 2 ? "bot" : "user", text: `words ${i}`, time: "", state: "done", cut: false });
  const run = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => said(from + i));
  const settle = async () => { await later(220); await flush(); await flush(); };
  const drawn = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(".chat [data-line], [data-line]")].map((el) => el.dataset.line!);

  /** Opens B1, whose read gives lines `n<total-10>` on; `older` answers `chat.older` (null: the host is an old one). */
  async function opened(total: number, older: ((args: Record<string, unknown>) => CallResult) | null) {
    const auto = (op: string, args: Record<string, unknown>): CallResult | null => op === "chat.read"
      ? { ok: true, result: { botId: "B1", more: true, from: `n${total - 10}`, running: null, lines: run(total - 10, total) } }
      : op === "chat.older" && older ? older(args) : defaultAuto(op);
    const page = mount(new MemoryKeyValue(), { auto: () => auto });
    if (older) page.host().history = true;
    await flush();
    page.app.openChat("B1");
    await flush();
    const main = scrollBox(page.root, 5000, 600);
    const top = async () => { main.scrollTop = 0; main.dispatchEvent(new Event("scroll")); await settle(); };
    return { ...page, main, top };
  }
  const pageOf = (args: Record<string, unknown>): CallResult => {
    const end = Number(String(args.before).slice(1)), start = Math.max(0, end - (args.limit as number));
    return { ok: true, result: { lines: run(start, end), more: start > 0 } };
  };

  it("reads page by page back to the chat's start, each line once, with at most 300 in the page and nothing above the first", async () => {
    const { root, host, top } = await opened(500, pageOf);
    for (let i = 0; i < 30 && drawn(root)[0] !== "n0"; i++) await top();
    expect(drawn(root)[0]).toBe("n0");
    expect(drawn(root)).toEqual(run(0, drawn(root).length).map((line) => line.id));
    expect(drawn(root).length).toBeLessThanOrEqual(300);
    await top();
    expect(root.querySelector(".older, .more")).toBeNull();
    const befores = host().ops("chat.older").map((sent) => sent.args.before);
    expect(new Set(befores).size).toBe(befores.length);
  });

  it("reads the charts of older lines two at a time, each naming the line after it", async () => {
    const charted = (args: Record<string, unknown>): CallResult => ({ ok: true, result: { more: false,
      lines: run(0, Number(String(args.before).slice(1))).map((line, i) => ({ ...line, role: "bot", renders: [{ id: `c${i}`, title: "c", height: null }] })) } });
    const { host, top } = await opened(15, charted);
    await top();
    const asked = () => host().ops("render.get");
    expect(asked()).toHaveLength(2);
    for (let i = 0; i < asked().length; i++) { asked()[i]!.answer({ ok: true, result: { botId: "B1", id: String(asked()[i]!.args.id), html: "<style></style>" } }); await flush(); }
    expect(asked()).toHaveLength(5);
    expect(asked().map((sent) => sent.args.before).sort()).toEqual(["n1", "n2", "n3", "n4", "n5"]);
    expect(asked().map((sent) => sent.args.before)).toEqual(asked().map((sent) => `n${Number(String(sent.args.id).slice(1)) + 1}`));
  });

  it("asks an old agent nothing and says the older lines are on the computer", async () => {
    const { root, host, top } = await opened(500, null);
    await top();
    expect(host().ops("chat.older")).toHaveLength(0);
    expect(root.querySelector(".more")).not.toBeNull();
  });

  it("keeps what is shown when a page fails, and reads it on the retry button only", async () => {
    let fail = true;
    const { root, host, top } = await opened(100, (args) => fail ? { ok: false, error: { code: "timeout", message: "" } } : pageOf(args));
    await top();
    await top();
    expect(host().ops("chat.older")).toHaveLength(1);
    expect(drawn(root)).toEqual(run(90, 100).map((line) => line.id));
    fail = false;
    root.querySelector<HTMLButtonElement>(".older-retry")!.click();
    await settle();
    expect(drawn(root).slice(-10)).toEqual(run(90, 100).map((line) => line.id));
    expect(drawn(root).length).toBeGreaterThan(10);
  });

  it("keeps naming the line after a chart's line once the chat is left, for a busy chart asked again", () => {
    let now: { before?: string } = {};
    const before = lastBefore(() => now);
    expect(before()).toEqual({});
    now = { before: "n5" };
    expect(before()).toEqual({ before: "n5" });
    now = {};
    expect(before()).toEqual({ before: "n5" });
  });

  it("keeps a page that came in front while it read back to close a gap", async () => {
    const past = new Past("k");
    const prev = { botId: "B1", more: true, from: "n90", running: null, lines: run(90, 100) };
    const next = { botId: "B1", more: true, from: "n200", running: null, lines: run(200, 210) };
    past.add(prev, "n90", { lines: run(50, 90), more: true });
    expect(past.slide(prev, next, false)).toBe(false);
    let added = false;
    await past.bridge(prev, next, async (before) => {
      if (!added) { added = true; expect(past.add(prev, "n50", { lines: run(0, 50), more: false })).toBe(true); }
      const end = Number(before.slice(1));
      return { lines: run(Math.max(0, end - 40), end), more: true };
    });
    expect([past.lines[0]!.id, past.lines.length]).toEqual(["n0", 200]);
    expect(past.more(next)).toBe(false);
  });

  it("puts the buttons on a tapped message's own element and takes them off it, and says a copied long one was shortened", async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { written.push(text); } } });
    const lines = [said(0), { ...said(1), cut: true }];
    const { app, root } = mount(new MemoryKeyValue(), { auto: () => (op) => op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, from: "n0", running: null, lines } } : defaultAuto(op) });
    await flush();
    app.openChat("B1");
    await flush();
    const line = root.querySelector<HTMLElement>('[data-line="n1"]')!;
    const bubble = line.querySelector<HTMLElement>(".bubble")!;
    bubble.click();
    expect(root.querySelector('[data-line="n1"]')).toBe(line);
    line.querySelector<HTMLButtonElement>('.line-actions button[data-act="copy"]')!.click();
    await flush();
    expect(written[0]!.startsWith("words 1\n")).toBe(true);
    expect(written[0]!.length).toBeGreaterThan("words 1\n".length);
    bubble.click();
    expect(root.querySelector(".line-actions")).toBeNull();
    expect(line.querySelector(".bubble")).toBe(bubble);
  });

  it("keeps a waiting question answerable after paging back to it", async () => {
    const choices = [{ label: "Fast", detail: null, recommended: false }];
    const waiting = [{ botId: "B1", messageId: "n51", text: "Which?", question: "Which?", at: null, answerable: true, choices }];
    const auto = (op: string, args: Record<string, unknown>): CallResult | null => {
      if (op === "bots.list") return { ok: true, result: { bots: [bot("B1", "alpha")], waiting } };
      if (op === "chat.read") return { ok: true, result: { botId: "B1", more: true, from: "n90", running: null, lines: run(90, 100) } };
      if (op === "chat.older") {
        const end = Number(String(args.before).slice(1)), start = Math.max(0, end - 40);
        return { ok: true, result: { lines: run(start, end).map((line) => line.id === "n51" ? { ...line, choices, chosen: null, answerable: false, elsewhere: true } : line), more: start > 0 } };
      }
      return defaultAuto(op);
    };
    const page = mount(new MemoryKeyValue(), { auto: () => auto });
    page.host().history = true;
    await flush();
    await page.app.loadHost(page.app.hosts.get("H1")!);
    page.app.openChat("B1");
    await flush();
    const main = scrollBox(page.root, 5000, 600);
    const usable = () => page.root.querySelectorAll('[data-line="n51"] .choices button:not([disabled])').length;
    expect(usable()).toBe(1);
    main.scrollTop = 0; main.dispatchEvent(new Event("scroll")); await settle();
    expect(page.host().ops("chat.older").length).toBeGreaterThan(0);
    expect(page.root.querySelectorAll('[data-line="n51"]')).toHaveLength(1);
    expect(drawn(page.root).indexOf("n51")).toBe(drawn(page.root).indexOf("n50") + 1);
    expect(usable()).toBe(1);
  });

  it("does not say a question read only further back was answered", async () => {
    const question = { id: "q", role: "bot", text: "Which?", time: "", state: "done", cut: false, choices: [{ label: "A", detail: null, recommended: false }], chosen: null, answerable: false, elsewhere: true };
    const approval = { id: "ap", role: "bot", text: "Run?", time: "", state: "done", cut: false, answerable: false, elsewhere: true, chosen: null,
      approval: { tool: "Bash", command: "ls", note: null, asker: null, blocked: false, hash: "h", buttons: [{ label: "Allow", action: "allowOnce", detail: null }] } };
    const { app, root } = mount(new MemoryKeyValue(), { auto: () => (op) => op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, from: "q", running: null, lines: [question, approval] } } : defaultAuto(op) });
    await flush();
    app.openChat("B1");
    await flush();
    for (const id of ["q", "ap"]) {
      const card = root.querySelector(`[data-line="${id}"]`)!;
      expect(card.querySelector(".ic-head")!.textContent, id).not.toMatch(/Answered|已回答/);
      expect(card.querySelector(".elsewhere"), id).not.toBeNull();
      expect(card.querySelector(".sent, .answered, .faded"), id).toBeNull();
    }
  });

  it("copies a message and a code block, and quotes a reply into the composer", async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { written.push(text); } } });
    const reply = { id: "r1", role: "bot", text: "First\n\n```\nnpm run build\n```", time: "", state: "done", cut: false };
    const { app, root } = mount(new MemoryKeyValue(), { auto: () => (op) => op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, from: "r1", running: null, lines: [reply] } } : defaultAuto(op) });
    await flush();
    app.openChat("B1");
    await flush();
    expect(root.querySelector(".line-actions")).toBeNull();
    root.querySelector<HTMLButtonElement>('.code-wrap button[data-act="code"]')!.click();
    await flush();
    expect(written).toEqual(["npm run build"]);
    const tap = () => root.querySelector<HTMLElement>('[data-line="r1"] .bubble')!.click();
    tap();
    root.querySelector<HTMLButtonElement>('.line-actions button[data-act="copy"]')!.click();
    await flush();
    expect(written.at(-1)).toBe(reply.text);
    const input = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
    input.value = "my words";
    root.querySelector<HTMLButtonElement>('.line-actions button[data-act="quote"]')!.click();
    expect(input.value.startsWith("my words\n\n> First\n")).toBe(true);
    expect(input.value).toContain("> npm run build");
    expect(root.querySelector(".line-actions")).toBeNull();
  });
});

describe("remote v1 page: a reply's and a worker's steps", () => {
  const reply = { id: "r1", role: "bot", text: "Done.", time: "", state: "done", cut: false, work: 2 };
  const steps = [{ id: "a", kind: "tool", title: "Read notes.md", state: "done" }, { id: "b", kind: "tool", title: "Run tests", state: "failed" }];
  const worker = { id: "w1", title: "Tally", status: "running", startedAt: 1, endedAt: null, waiting: null, engine: "claude", step: null };

  async function opened(work: boolean, read: (args: Record<string, unknown>) => CallResult) {
    const auto = (op: string, args: Record<string, unknown>): CallResult | null => op === "bots.list" ? { ok: true, result: { bots: [{ ...bot("B1", "alpha"), workers: [worker] }], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines: [reply] } }
      : op === "work.read" ? read(args) : defaultAuto(op);
    const page = mount(new MemoryKeyValue(), { auto: () => auto });
    page.host().work = work;
    page.host().options.onState?.("live");
    await page.app.loadHost(page.app.hosts.get("H1")!);
    page.app.openChat("B1");
    await flush();
    return page;
  }
  const answer = (over: Record<string, unknown> = {}): CallResult => ({ ok: true, result: { botId: "B1", steps, more: false, running: false, ...over } });
  const press = async (root: HTMLElement, selector: string) => { root.querySelector<HTMLElement>(selector)!.click(); await flush(); await flush(); };

  it("reads nothing until a list is opened, then lists the steps in place and closes again", async () => {
    const { root, host } = await opened(true, () => answer());
    expect(host().ops("work.read")).toHaveLength(0);
    await press(root, '[data-line="r1"] .log-head');
    expect(host().ops("work.read").map((sent) => sent.args)).toEqual([{ botId: "B1", messageId: "r1" }]);
    expect([...root.querySelectorAll('[data-line="r1"] .log-title')].map((el) => el.textContent)).toEqual(["Read notes.md", "Run tests"]);
    await press(root, '[data-line="r1"] .log-head');
    expect(root.querySelector<HTMLElement>('[data-line="r1"] .log-body')!.hidden).toBe(true);
    expect(host().ops("work.read")).toHaveLength(1);
  });

  it("opens a worker's steps and report", async () => {
    const { root, host } = await opened(true, (args) => answer(args.workerId ? { task: "Add them up", report: "All **added**." } : {}));
    await press(root, ".crew > summary");
    await press(root, ".crew .log-head");
    expect(host().ops("work.read").at(-1)!.args).toEqual({ botId: "B1", workerId: "w1" });
    expect(root.querySelector(".crew .log-report")!.textContent).toBe("All added.");
    expect(root.querySelector(".crew .log-row.message")!.textContent).toBe("Add them up");
  });

  it("keeps a retry row when the steps cannot be read, and loads earlier ones on request", async () => {
    let fail = true;
    const { root, host } = await opened(true, (args) => fail ? { ok: false, error: { code: "timeout", message: "" } }
      : args.step ? answer({ steps: [{ id: "z", kind: "tool", title: "First", state: "done" }] }) : answer({ more: true }));
    await press(root, '[data-line="r1"] .log-head');
    fail = false;
    await press(root, ".log-retry");
    await press(root, ".log-more");
    expect(host().ops("work.read").at(-1)!.args).toEqual({ botId: "B1", messageId: "r1", step: "a" });
    expect([...root.querySelectorAll('[data-line="r1"] .log-title')].map((el) => el.textContent)).toEqual(["First", "Read notes.md", "Run tests"]);
    expect(root.querySelector(".log-more")).toBeNull();
  });

  it("offers nothing on an older agent", async () => {
    const { root, host } = await opened(false, () => answer());
    expect(root.querySelector(".log, .crew")).toBeNull();
    expect(host().ops("work.read")).toHaveLength(0);
  });
});

describe("remote v1 page: a running worker's progress", () => {
  const worker = (id: string, over: Record<string, unknown> = {}) => ({ id, title: id, status: "running", startedAt: 1, endedAt: null, waiting: null, engine: "claude", step: null, ...over });

  async function opened(progress: () => unknown) {
    const auto = (op: string): CallResult | null => op === "bots.list" ? { ok: true, result: { bots: [{ ...bot("B1", "alpha"), workers: [worker("w1"), worker("w2"), worker("w3", { startedAt: 0 })] }], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines: [], ...(progress() ? { progress: progress() } : {}) } } : defaultAuto(op);
    const page = mount(new MemoryKeyValue(), { auto: () => auto });
    page.host().work = true;
    page.host().options.onState?.("live");
    await page.app.loadHost(page.app.hosts.get("H1")!);
    page.app.openChat("B1");
    await flush();
    return page;
  }
  const rows = (root: HTMLElement) => [...root.querySelectorAll(".crew .log")].map((el) => [el.querySelector(".log-label")!.textContent, el.querySelector(".log-progress")?.textContent ?? null]);

  it("shows the label and figure of each worker that has one, without reading its steps, and follows the next read", async () => {
    let progress: unknown = [{ id: "w1", percent: 100 / 146, current: 1, total: 146, label: "cases" }, { id: "w2", percent: 40.6 }];
    const { app, root, host } = await opened(() => progress);
    root.querySelector<HTMLElement>(".crew > summary")!.click();
    await flush();
    expect(rows(root)).toEqual([["w1", "cases1/146"], ["w2", "40%"], ["w3", null]]);
    expect(root.querySelector<HTMLElement>(".log-progress-fill")!.style.width).toBe(`${100 / 146}%`);
    expect(root.querySelector('[role="progressbar"]')!.getAttribute("aria-valuetext")).toBe("1/146");
    expect(host().ops("work.read")).toHaveLength(0);
    progress = [{ id: "w1", percent: 50, current: 73, total: 146, label: "cases" }];
    await app.readChat();
    await flush();
    expect(rows(root)).toEqual([["w1", "cases73/146"], ["w2", null], ["w3", null]]);
    // Nothing known (a failed read, an older agent): the list as before.
    progress = null;
    await app.readChat();
    await flush();
    expect(root.querySelector(".log-progress, .crew-bar")).toBeNull();
    expect(rows(root)).toHaveLength(3);
  });

  const head = (root: HTMLElement) => [root.querySelector(".crew > summary .fold-label")!.textContent, root.querySelector(".crew > summary .crew-bar")?.textContent ?? null];

  it("says the first known progress on the closed list's head line, and nothing more when none is known", async () => {
    let progress: unknown = [{ id: "w2", percent: 40 }, { id: "w3", percent: 5, label: "later" }];
    const { app, root } = await opened(() => progress);
    expect(root.querySelector<HTMLDetailsElement>(".crew")!.open).toBe(false);
    // The newest worker that has one, under its own name where it has no label.
    expect(head(root)).toEqual(["3 workers running", "w240%"]);
    progress = null;
    await app.readChat();
    await flush();
    expect(head(root)).toEqual(["3 workers running", null]);
    expect(root.querySelector(".crew > summary")!.children).toHaveLength(2);
  });

  it("puts a running worker's progress on the closed head line before that of a waiting one listed above it", async () => {
    const workers = [worker("r1", { startedAt: 1 }), worker("h1", { startedAt: 2, status: "completed", endedAt: 3, held: "remote job" })];
    const auto = (op: string): CallResult | null => op === "bots.list" ? { ok: true, result: { bots: [{ ...bot("B1", "alpha"), workers }], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines: [], progress: [{ id: "h1", percent: 80, label: "job" }, { id: "r1", percent: 10, label: "cases" }] } } : defaultAuto(op);
    const { app, root, host } = mount(new MemoryKeyValue(), { auto: () => auto });
    host().work = true;
    host().options.onState?.("live");
    await app.loadHost(app.hosts.get("H1")!);
    app.openChat("B1");
    await flush();
    expect(rows(root).map((row) => row[0])).toEqual(["h1", "r1"]);
    expect(head(root)[1]).toBe("cases10%");
  });

  it("writes new numbers into the drawn bars, keeping the list's own nodes", async () => {
    let progress: unknown = [{ id: "w1", percent: 25, current: 1, total: 4, label: "cases" }];
    const { app, root } = await opened(() => progress);
    const nodes = () => [".chat-foot", ".crew", ".crew > summary", ".crew > summary .crew-bar", ".crew .log-progress", ".crew .log-head"].map((at) => root.querySelector(at));
    const before = nodes();
    progress = [{ id: "w1", percent: 50, current: 2, total: 4, label: "files" }];
    await app.readChat();
    await flush();
    expect(nodes().every((node, i) => node !== null && node === before[i])).toBe(true);
    expect(head(root)[1]).toBe("files2/4");
    expect(rows(root).find((row) => row[0] === "w1")).toEqual(["w1", "files2/4"]);
    expect([...root.querySelectorAll<HTMLElement>(".log-progress-fill")].map((el) => el.style.width)).toEqual(["50%", "50%"]);
    expect(root.querySelector('.crew [role="progressbar"]')!.getAttribute("aria-valuetext")).toBe("2/4");
    // A label gone: drawn anew, the head bar under the worker's name.
    progress = [{ id: "w1", percent: 75 }];
    await app.readChat();
    await flush();
    expect(head(root)[1]).toBe("w175%");
    expect(rows(root).find((row) => row[0] === "w1")).toEqual(["w1", "75%"]);
  });

  it("shows no numbers of a worker that ended while its list is open, and follows a change of what a worker waits for", async () => {
    let workers = [worker("w1"), worker("h1", { status: "completed", endedAt: 2, held: "job A" })];
    const auto = (op: string): CallResult | null => op === "bots.list" ? { ok: true, result: { bots: [{ ...bot("B1", "alpha"), workers }], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines: [], progress: [{ id: "w1", percent: 40 }] } }
      : op === "work.read" ? { ok: true, result: { botId: "B1", steps: [], more: false, running: false } } : defaultAuto(op);
    const { app, root, host } = mount(new MemoryKeyValue(), { auto: () => auto });
    host().work = true;
    host().options.onState?.("live");
    await app.loadHost(app.hosts.get("H1")!);
    app.openChat("B1");
    await flush();
    const again = async () => { await app.loadHost(app.hosts.get("H1")!); await app.readChat(); await flush(); };
    root.querySelector<HTMLElement>(".crew > summary")!.click();
    await flush();
    root.querySelector<HTMLElement>(".crew .log-head")!.click();
    await flush();
    workers = [workers[0]!, worker("h1", { status: "completed", endedAt: 2, held: "job B" })];
    await again();
    expect(rows(root)).toEqual([["w1", "40%"], ["h1", "job B"]]);
    workers = [worker("w1", { status: "completed", endedAt: 3 }), workers[1]!];
    await again();
    expect(rows(root)).toEqual([["w1", null], ["h1", "job B"]]);
    expect(root.querySelector(".crew-bar")).toBeNull();
  });

  it("lists a worker waiting for its job as waiting, with its label and bar, and never counts it as running", async () => {
    let workers = [worker("w1"), worker("h1", { status: "completed", endedAt: 2, held: "remote job" }), worker("old", { status: "completed", endedAt: 2 })];
    let progress: unknown = [{ id: "h1", percent: 25, current: 1, total: 4, label: "remote job" }];
    const auto = (op: string): CallResult | null => op === "bots.list" ? { ok: true, result: { bots: [{ ...bot("B1", "alpha"), workers }], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines: [], ...(progress ? { progress } : {}) } } : defaultAuto(op);
    const { app, root, host } = mount(new MemoryKeyValue(), { auto: () => auto });
    host().work = true;
    host().options.onState?.("live");
    await app.loadHost(app.hosts.get("H1")!);
    app.openChat("B1");
    await flush();
    expect(head(root)).toEqual(["1 running · 1 waiting", "remote job1/4"]);
    expect(root.querySelector('.crew-bar [title="Waiting"]')).not.toBeNull();
    expect(rows(root)).toEqual([["w1", null], ["h1", "remote job1/4"]]);
    const held = root.querySelectorAll(".crew .log")[1]!;
    expect(held.querySelector('.log-lead [title="Waiting"]')).not.toBeNull();
    expect(held.querySelector(".log-head.running")).toBeNull();
    // The pill is the one running worker's, by name: the waiting one is not in it.
    expect(root.querySelector(".work-text")!.textContent).toBe("w1");
    // Alone, and with no numbers: its label, and a head that claims nothing is running.
    workers = [workers[1]!];
    progress = null;
    await app.loadHost(app.hosts.get("H1")!);
    await app.readChat();
    await flush();
    expect(head(root)).toEqual(["1 worker waiting", null]);
    expect(rows(root)).toEqual([["h1", "remote job"]]);
  });
});

describe("remote v1 page: lists of steps while the page is read again", () => {
  const reply = { id: "r1", role: "bot", text: "Done.", time: "", state: "done", cut: false, work: 2 };
  const steps = [{ id: "a", kind: "tool", title: "Read notes.md", state: "done" }, { id: "b", kind: "tool", title: "Run tests", state: "done" }];
  const worker = { id: "w1", title: "Tally", status: "running", startedAt: 1, endedAt: null, waiting: null, engine: "claude", step: null };

  async function opened(lines: unknown[], running: unknown = null, over: Record<string, unknown> = {}) {
    const clock = { now: 100_000 };
    const auto = (op: string): CallResult | null => op === "bots.list" ? { ok: true, result: { bots: [{ ...bot("B1", "alpha"), workers: [worker] }], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running, lines } }
      : op === "work.read" ? { ok: true, result: { botId: "B1", steps, more: false, running: running !== null, ...over } } : defaultAuto(op);
    const page = mount(new MemoryKeyValue(), { auto: () => auto, now: () => clock.now });
    page.host().work = true;
    page.host().options.onState?.("live");
    await page.app.loadHost(page.app.hosts.get("H1")!);
    page.app.openChat("B1");
    await flush();
    return { ...page, clock };
  }
  const press = async (root: HTMLElement, selector: string) => { root.querySelector<HTMLElement>(selector)!.click(); await flush(); await flush(); };

  it("a finished reply's list opened while offline loads once connected", async () => {
    const { root, host } = await opened([reply]);
    host().options.onState?.("connecting");
    host().state = "connecting";
    await press(root, '[data-line="r1"] .log-head');
    expect(root.querySelector('[data-line="r1"] .log-note')).not.toBeNull();
    host().state = "live";
    host().options.onState?.("live");
    await later(3_400); await flush();
    expect(root.querySelectorAll('[data-line="r1"] .log-row')).toHaveLength(2);
  }, 15_000);

  it("a step opened to read it all stays open when a running list is read again", async () => {
    const { root, host } = await opened([{ ...reply, state: "streaming" }], { turnId: "T", replyId: "r1", steps: ["x"] });
    await press(root, '[data-line="r1"] .log-head');
    root.querySelector<HTMLElement>('[data-step="a"]')!.click();
    expect(root.querySelector('[data-step="a"]')!.classList.contains("all")).toBe(true);
    const reads = host().ops("work.read").length;
    await later(3_400); await flush();
    expect(host().ops("work.read").length).toBeGreaterThan(reads);
    expect(root.querySelector('[data-step="a"]')!.classList.contains("all")).toBe(true);
  }, 15_000);

  it("a running worker's elapsed time in the chat's list moves on", async () => {
    const { app, root, clock } = await opened([reply]);
    const time = () => root.querySelector(".crew .elapsed")!.textContent;
    const before = time();
    clock.now += 600_000;
    await app.loadHost(app.hosts.get("H1")!);
    await app.readChat();
    await flush();
    expect(time()).not.toBe(before);
  });

  it("a worker list under a closed workers fold is not read", async () => {
    const { root, host } = await opened([reply], null, { running: true });
    await press(root, ".crew > summary");
    await press(root, ".crew .log-head");
    const fold = root.querySelector<HTMLDetailsElement>(".crew")!;
    root.querySelector<HTMLElement>(".crew > summary")!.click();
    await flush();
    expect(fold.open).toBe(false);
    const reads = host().ops("work.read").length;
    await later(3_400); await flush();
    expect(host().ops("work.read").length).toBe(reads);
  }, 15_000);

  it("an expired approval read further back is not said to wait", async () => {
    const approval = { id: "ap", role: "bot", text: "Run?", time: "", state: "done", cut: false, answerable: false, elsewhere: true, chosen: null, closed: "No answer in time",
      approval: { tool: "Bash", command: "ls", note: null, asker: null, blocked: false, hash: "h", buttons: [{ label: "Allow", action: "allowOnce", detail: null }] } };
    const { root } = await opened([approval]);
    const card = root.querySelector('[data-line="ap"]')!;
    expect(card.querySelector(".ic-head")!.textContent).toMatch(/Answered|已回答/);
    expect(card.querySelector(".elsewhere")).toBeNull();
    expect(card.querySelector(".sent")!.textContent).toContain("No answer in time");
  });

  it("changes a running list in place: a list inside it and a step's line are not moved as steps come in", async () => {
    let extra: Array<Record<string, unknown>> = [];
    let state = "running";
    const sub = { id: "w1", kind: "subagent", title: "Tally", state: "running", worker: true };
    const auto = (op: string, args: Record<string, unknown>): CallResult | null => op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha")], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: { turnId: "T", replyId: "r1", steps: ["x"] }, lines: [{ ...reply, state: "streaming" }] } }
      : op === "work.read" ? { ok: true, result: { botId: "B1", more: !args.workerId && !args.step, running: true,
        steps: args.workerId ? steps : args.step ? [{ id: "z", kind: "tool", title: "First", state: "done" }] : [sub, { id: "c", kind: "tool", title: "Run it", state }, ...extra] } } : defaultAuto(op);
    const page = mount(new MemoryKeyValue(), { auto: () => auto });
    page.host().work = true;
    page.host().options.onState?.("live");
    await page.app.loadHost(page.app.hosts.get("H1")!);
    page.app.openChat("B1");
    await flush();
    const { root } = page;
    await press(root, '[data-line="r1"] .log-head');
    await press(root, '[data-line="r1"] .log-box .log-head');
    const box = root.querySelector<HTMLElement>('[data-line="r1"] .log-box')!;
    const inner = box.querySelector<HTMLElement>(".log")!;
    const row = box.querySelector<HTMLElement>('[data-step="c"]')!;
    const removed: Node[] = [];
    const watch = new MutationObserver((records) => { for (const record of records) removed.push(...record.removedNodes); });
    watch.observe(box, { childList: true });
    // A step comes in and one finishes; then the earlier ones are asked for, and their button goes.
    extra = [{ id: "d", kind: "tool", title: "Then this", state: "running" }];
    state = "failed";
    await later(3_400); await flush();
    await press(root, '[data-line="r1"] .log-more');
    watch.disconnect();
    expect(box.querySelector('[data-step="d"]')).not.toBeNull();
    expect(box.querySelector(".log-more")).toBeNull();
    expect(box.querySelector('[data-step="z"]')).not.toBeNull();
    expect(removed).not.toContain(inner);
    expect(removed).not.toContain(row);
    expect(box.querySelector('[data-step="c"]')).toBe(row);
    expect(row.classList.contains("failed")).toBe(true);
    expect(row.querySelector(".log-mark")!.className).toBe("log-mark failed");
    expect(inner.querySelectorAll(".log-row")).toHaveLength(2);
  }, 15_000);

  const crewOfTwo = async (work = true) => {
    let workers: Array<Record<string, unknown>> = [];
    const set = (first: string, second: string) => {
      workers = [first, second].map((status, i) => ({ ...worker, id: `w${i + 1}`, title: `job ${i + 1}`, status, startedAt: 2 - i, endedAt: status === "running" ? null : 3 }));
    };
    set("running", "running");
    const auto = (op: string): CallResult | null => op === "bots.list" ? { ok: true, result: { bots: [{ ...bot("B1", "alpha"), workers }], waiting: [] } }
      : op === "chat.read" ? { ok: true, result: { botId: "B1", more: false, running: null, lines: [reply] } }
      : op === "work.read" ? { ok: true, result: { botId: "B1", steps, more: false, running: false, report: "All added." } } : defaultAuto(op);
    const page = mount(new MemoryKeyValue(), { auto: () => auto });
    page.host().work = work;
    page.host().options.onState?.("live");
    await page.app.loadHost(page.app.hosts.get("H1")!);
    page.app.openChat("B1");
    await flush();
    const end = async (first: string, second: string) => { set(first, second); await page.app.loadHost(page.app.hosts.get("H1")!); await flush(); await flush(); };
    const listed = () => [...page.root.querySelectorAll(".crew > .log .log-label")].map((el) => el.textContent);
    return { ...page, end, listed };
  };

  it("lists only running workers: one that ends or fails leaves, and with none running there is no part", async () => {
    const { root, end, listed } = await crewOfTwo();
    await press(root, ".crew > summary");
    expect(listed()).toEqual(["job 1", "job 2"]);
    await end("completed", "running");
    expect(listed()).toEqual(["job 2"]);
    expect(root.querySelector(".crew > summary")!.textContent).toMatch(/1 (worker running|個 worker 執行中)$/);
    await end("completed", "failed");
    expect(root.querySelector(".crew, .chat-foot")).toBeNull();
  });

  it("keeps the worker whose list is open when it ends, until the user closes it", async () => {
    const { root, end, listed } = await crewOfTwo();
    await press(root, ".crew > summary");
    await press(root, ".crew .log-head");
    await end("completed", "failed");
    expect(listed()).toEqual(["job 1"]);
    expect(root.querySelector(".crew .log-report")!.textContent).toBe("All added.");
    await press(root, ".crew .log-head");
    expect(root.querySelector(".crew, .chat-foot")).toBeNull();
  });

  it("lets a kept ended worker go when the part is closed", async () => {
    const { root, end } = await crewOfTwo();
    await press(root, ".crew > summary");
    await press(root, ".crew .log-head");
    await end("cancelled", "completed");
    await press(root, ".crew > summary");
    expect(root.querySelector(".crew")).toBeNull();
  });

  it("does not keep an ended worker whose list is out of sight in a closed part", async () => {
    const { root, end, listed } = await crewOfTwo();
    await press(root, ".crew > summary");
    await press(root, ".crew .log-head");
    await press(root, ".crew > summary");
    await end("completed", "running");
    expect(listed()).toEqual(["job 2"]);
  });

  it("lists no workers for an older agent, running or ended", async () => {
    const { root, end } = await crewOfTwo(false);
    expect(root.querySelector(".crew, .chat-foot")).toBeNull();
    await end("completed", "failed");
    expect(root.querySelector(".crew, .chat-foot")).toBeNull();
  });

  it("a question or approval held further back that the host no longer lists does not say it waits", async () => {
    const said = (i: number) => ({ id: `n${i}`, role: "bot", text: `words ${i}`, time: "", state: "done", cut: false });
    const question = { id: "q", role: "bot", text: "Which way?", time: "", state: "done", cut: false, choices: [{ label: "Fast", detail: null, recommended: false }], chosen: null, answerable: true };
    const approval = { id: "ap", role: "bot", text: "Run?", time: "", state: "done", cut: false, answerable: true, chosen: null,
      approval: { tool: "Bash", command: "ls", note: null, asker: null, blocked: false, hash: "h", buttons: [{ label: "Allow", action: "allowOnce", detail: null }] } };
    let read: RemoteChat = { botId: "B1", more: true, from: "q", running: null, lines: [question, approval, said(1)] };
    let waiting: unknown[] = [{ botId: "B1", messageId: "q", text: "Which way?", at: null, answerable: true }];
    const auto = (op: string): CallResult | null => op === "bots.list" ? { ok: true, result: { bots: [bot("B1", "alpha")], waiting } }
      : op === "chat.read" ? { ok: true, result: read } : defaultAuto(op);
    const { app, root } = mount(new MemoryKeyValue(), { auto: () => auto });
    await flush();
    await app.loadHost(app.hosts.get("H1")!);
    app.openChat("B1");
    await flush();
    scrollBox(root, 5000, 600).scrollTop = 0;
    read = { botId: "B1", more: true, from: "n1", running: null, lines: [said(1), said(2)] };
    await app.readChat();
    await flush();
    const head = (id: string) => root.querySelector(`[data-line="${id}"] .ic-head`)!.textContent!;
    const elsewhere = (id: string) => root.querySelector(`[data-line="${id}"] .elsewhere`);
    expect(elsewhere("q")).not.toBeNull();
    expect(head("q")).not.toMatch(/No longer waiting|已不在等待回答/);
    expect(head("ap")).toMatch(/No longer waiting|已不在等待回答/);
    expect(elsewhere("ap")).toBeNull();
    waiting = [];
    await app.loadHost(app.hosts.get("H1")!);
    await flush();
    expect(head("q")).toMatch(/Earlier question|較早的提問/);
    expect(elsewhere("q")!.textContent).toMatch(/If not answered yet|若還沒回答/);
  });
});

describe("remote v1 page: on to the next bot that waits", () => {
  it("shows one button only while another bot waits, and goes through them in the list's order", async () => {
    let waiting = ["B2", "B3"];
    const auto = (op: string, args: Record<string, unknown>): CallResult | null => op === "bots.list"
      ? { ok: true, result: { bots: [bot("B1", "alpha"), bot("B2", "beta"), bot("B3", "gamma")], waiting: waiting.map((botId) => ({ botId, messageId: "m", text: "Which?", question: "Which?", at: new Date().toISOString(), answerable: false })) } }
      : op === "chat.read" ? { ok: true, result: { botId: args.botId, more: false, running: null, lines: [] } } : defaultAuto(op);
    const page = mount(new MemoryKeyValue(), { auto: () => auto });
    const list = () => page.app.loadHost(page.app.hosts.get("H1")!);
    await flush();
    await list();
    page.app.openChat("B1");
    await flush();
    const button = () => page.root.querySelector<HTMLButtonElement>(".next-bot");
    expect(button()!.getAttribute("aria-label")).toContain("beta");
    button()!.click();
    await flush();
    expect(page.app.botId).toBe("B2");
    button()!.click();
    await flush();
    expect(page.app.botId).toBe("B3");
    waiting = [];
    await list();
    await flush();
    expect(button()).toBeNull();
  });
});

describe("remote v1 page: a question read further back that the list no longer names", () => {
  const said = (i: number) => ({ id: `n${i}`, role: "bot", text: `words ${i}`, time: "", state: "done", cut: false });
  const question = (id: string) => ({ id, role: "bot", text: `Which ${id}?`, time: "", state: "done", cut: false, choices: [{ label: "Fast", detail: null, recommended: false }], chosen: null, answerable: true });
  const item = (id: string) => ({ botId: "B1", messageId: id, text: `Which ${id}?`, question: `Which ${id}?`, choices: [{ label: "Fast", detail: null, recommended: false }], at: null, answerable: true });

  /** `q1` is shown; `newer` then pushes it further back and the list names only `q2`. */
  async function opened() {
    let read: RemoteChat = { botId: "B1", more: true, from: "q1", running: null, lines: [question("q1"), said(1)] };
    let waiting = [item("q1")];
    let listed = true;
    const auto = (op: string, args: Record<string, unknown>): CallResult | null => op === "bots.list" ? listed ? { ok: true, result: { bots: [bot("B1", "alpha")], waiting } } : null
      : op === "chat.read" ? { ok: true, result: read } : op === "chat.choose" ? { ok: true, result: { key: args.key, state: "done" } } : defaultAuto(op);
    const page = mount(new MemoryKeyValue(), { auto: () => auto });
    await flush();
    await page.app.loadHost(page.app.hosts.get("H1")!);
    page.app.openChat("B1");
    await flush();
    const newer = async () => {
      scrollBox(page.root, 5000, 600).scrollTop = 0;
      read = { botId: "B1", more: true, from: "n1", running: null, lines: [said(1), question("q2")] };
      waiting = [item("q2")];
      if (listed) await page.app.loadHost(page.app.hosts.get("H1")!);
      await page.app.readChat();
      await flush();
    };
    const card = () => page.root.querySelector<HTMLElement>('[data-line="q1"]')!;
    const drop = async () => {
      waiting = [item("q2")];
      await page.app.loadHost(page.app.hosts.get("H1")!);
      await flush();
      listed = false;
    };
    return { ...page, newer, card, drop };
  }

  it("an older question still unanswered but covered by a newer one is not said to be over", async () => {
    const { newer, card } = await opened();
    await newer();
    expect(card().querySelector(".ic-head")!.textContent).toMatch(/Earlier question|較早的提問/);
    expect(card().textContent).not.toMatch(/No longer waiting|已不在等待回答/);
    expect(card().querySelector(".elsewhere")!.textContent).toMatch(/If not answered yet|若還沒回答/);
  });

  it("one answered from the phone shows the sent state alone", async () => {
    // The list has let the question go before the answer's receipt comes, and is not read again meanwhile.
    const { newer, card, drop, host } = await opened();
    await drop();
    card().querySelector<HTMLButtonElement>(".choice")!.click();
    await flush();
    card().querySelector<HTMLButtonElement>(".answer")!.click();
    await flush(); await flush();
    expect(host().ops("chat.choose")).toHaveLength(1);
    await newer();
    expect(card().querySelector(".sent")).not.toBeNull();
    expect(card().querySelector(".elsewhere")).toBeNull();
    expect(card().querySelector(".ic-head")!.textContent).not.toMatch(/Earlier question|較早的提問/);
  });
});

describe("remote v1 page: the next-bot button and memory-file items", () => {
  it("counts and visits only bots whose question or approval is in their chat", async () => {
    const waits = (botId: string, messageId: string | null) => ({ botId, messageId, text: "Which?", at: null, answerable: messageId !== null });
    const auto = (op: string, args: Record<string, unknown>): CallResult | null => op === "bots.list"
      ? { ok: true, result: { bots: [bot("B1", "alpha", { idle: false }), bot("B2", "beta", { idle: false }), bot("B3", "gamma", { idle: false }), bot("B4", "delta", { idle: false, approvals: 1 })], waiting: [waits("B2", null), waits("B3", "m")] } }
      : op === "chat.read" ? { ok: true, result: { botId: args.botId, more: false, running: null, lines: [] } } : defaultAuto(op);
    const page = mount(new MemoryKeyValue(), { auto: () => auto });
    await flush();
    await page.app.loadHost(page.app.hosts.get("H1")!);
    page.app.openChat("B1");
    await flush();
    const button = () => page.root.querySelector<HTMLButtonElement>(".next-bot")!;
    expect(button().getAttribute("aria-label")).toContain("gamma (2)");
    button().click();
    await flush();
    expect(page.app.botId).toBe("B3");
    button().click();
    await flush();
    expect(page.app.botId).toBe("B4");
  });
});

describe("remote v1 page: the next-bot button and the home list's order", () => {
  it("goes to the next waiting bot below the open one as the list shows them, and around to the top", async () => {
    const one = (id: string, over: Record<string, unknown> = {}) => bot(id, id.toLowerCase(), { idle: false, approvals: 1, ...over });
    const day = (n: number) => `2026-12-0${n}T00:00:00.000Z`;
    const bots = [one("OLD", { lastAt: day(1) }), one("SUB", { parent: "PIN", lastAt: day(9) }), one("IDLE", { idle: true, lastAt: day(8) }),
      one("PIN", { pinned: true, lastAt: day(2) }), one("MAIN", { role: "main" }), one("NEW", { lastAt: day(3) })];
    const auto = (op: string, args: Record<string, unknown>): CallResult | null => op === "bots.list" ? { ok: true, result: { bots, waiting: [] } }
      : op === "chat.read" ? { ok: true, result: { botId: args.botId, more: false, running: null, lines: [] } } : defaultAuto(op);
    const page = mount(new MemoryKeyValue(), { auto: () => auto });
    await flush();
    await page.app.loadHost(page.app.hosts.get("H1")!);
    page.app.openChat("PIN");
    await flush();
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      page.root.querySelector<HTMLButtonElement>(".next-bot")!.click();
      await flush();
      seen.push(page.app.botId!);
    }
    expect(seen).toEqual(["SUB", "NEW", "OLD", "IDLE", "MAIN", "PIN"]);
  });
});

describe("remote v1 page: searching the chats", () => {
  const said = (i: number) => ({ id: `n${i}`, role: "bot", text: `words ${i}`, time: "", state: "done", cut: false });
  const run = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => said(from + i));
  const hit = (id: string, match: string) => ({ botId: "B1", id, role: "bot", time: "2026-12-14T00:00:00.000Z", before: "said ", match, after: " then" });
  const pause = async () => { await later(400); await flush(); };

  async function listed(search: boolean) {
    const auto = (op: string, args: Record<string, unknown>): CallResult | null => {
      if (op === "chat.read") return { ok: true, result: { botId: "B1", more: true, from: "n190", running: null, lines: run(190, 200) } };
      if (op !== "chat.older") return op === "chat.search" ? null : defaultAuto(op);
      const end = Number(String(args.before).slice(1)), start = Math.max(0, end - (args.limit as number));
      return { ok: true, result: { lines: run(start, end), more: start > 0 } };
    };
    const page = mount(new MemoryKeyValue(), { auto: () => auto });
    page.host().history = true;
    page.host().search = search;
    await flush();
    await page.app.loadHost(page.app.hosts.get("H1")!);
    const field = page.root.querySelector<HTMLInputElement>(".search input, input[type=search]")!;
    const type = (text: string) => { field.value = text; field.dispatchEvent(new Event("input")); };
    return { ...page, type, field };
  }
  const rows = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(".hit")];

  it("asks once after a pause, and drops the answer to words no longer typed", async () => {
    const { root, host, type } = await listed(true);
    type("w"); type("wo"); type("wor");
    await pause();
    expect(host().ops("chat.search").map((sent) => sent.args)).toEqual([{ query: "wor" }]);
    type("word");
    await pause();
    const [old, now] = host().ops("chat.search");
    old!.answer({ ok: true, result: { hits: [hit("n1", "OLD")], more: false } });
    await flush();
    expect(rows(root)).toHaveLength(0);
    now!.answer({ ok: true, result: { hits: [hit("n20", "word")], more: false } });
    await flush();
    expect(rows(root)).toHaveLength(1);
    expect(rows(root)[0]!.querySelector("mark")!.textContent).toBe("word");
    expect(rows(root)[0]!.textContent).toContain("alpha");
  });

  it("still searches when a space is typed during the pause, and takes at most 100 characters", async () => {
    const { host, type, field } = await listed(true);
    type("hello");
    await later(50);
    type("hello ");
    await pause();
    expect(host().ops("chat.search").map((sent) => sent.args)).toEqual([{ query: "hello" }]);
    expect(field.getAttribute("maxlength")).toBe("100");
  });

  it("searches nothing while words are being composed, and searches them once picked", async () => {
    const { app, host, type, field } = await listed(true);
    field.dispatchEvent(new CompositionEvent("compositionstart"));
    type("ㄌㄨㄛ");
    await app.loadHost(app.hosts.get("H1")!);
    await pause();
    expect(host().ops("chat.search")).toHaveLength(0);
    field.value = "羅勒";
    field.dispatchEvent(new CompositionEvent("compositionend"));
    await pause();
    expect(host().ops("chat.search").map((sent) => sent.args)).toEqual([{ query: "羅勒" }]);
  });

  it("assumes no search of a host that does not say it has one", () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const conn = new LiveConnection(pairing, { url: "ws://relay/ws" });
    const ready = (search?: true) => FakeSocket.made.at(-1)!.emit("message", JSON.stringify({ t: "d", d: JSON.stringify({ t: "ready", search }) }));
    try {
      conn.start();
      ready();
      expect(conn.search).toBe(false);
      ready(true);
      expect(conn.search).toBe(true);
    } finally {
      conn.stop();
      vi.unstubAllGlobals();
    }
  });

  it("opens the chat at a line further back than a read gives, and the jump button goes back to the newest", async () => {
    const { app, root, host, type } = await listed(true);
    type("words");
    await pause();
    host().ops("chat.search")[0]!.answer({ ok: true, result: { hits: [hit("n20", "words")], more: false } });
    await flush();
    rows(root)[0]!.click();
    for (let i = 0; i < 20 && !root.querySelector('[data-line="n20"].flash'); i++) await later(20);
    expect(app.botId).toBe("B1");
    expect(root.querySelector('[data-line="n20"]')!.classList.contains("flash")).toBe(true);
    expect(host().ops("chat.older").length).toBeGreaterThan(1);
    expect(root.querySelector(".jump.seeking")).toBeNull();
  });

  it("still finds every bot by name: the main one, pinned, the rest, idle and sub bots, in the list's order", async () => {
    const bots = [bot("S", "a sub", { parent: "N", idle: false }), bot("I", "a idle", { idle: true }), bot("N", "a new", { idle: false }),
      bot("P", "a pinned", { pinned: true, idle: false }), bot("M", "a main", { role: "main", idle: false })];
    const page = mount(new MemoryKeyValue(), { auto: () => (op) => op === "bots.list" ? { ok: true, result: { bots, waiting: [] } } : defaultAuto(op) });
    await flush();
    await page.app.loadHost(page.app.hosts.get("H1")!);
    const field = page.root.querySelector<HTMLInputElement>("input[type=search]")!;
    field.value = "a";
    field.dispatchEvent(new Event("input"));
    expect([...page.root.querySelectorAll(".found .bot-name")].map((el) => el.textContent)).toEqual(["a main", "a pinned", "a new", "a idle", "a sub"]);
  });

  it("searches the bots' names only where the computer cannot search chats", async () => {
    const { root, host, type } = await listed(false);
    type("alp");
    await pause();
    expect(host().ops("chat.search")).toHaveLength(0);
    expect(root.querySelector(".found")).not.toBeNull();
    expect(root.querySelector(".hits, .found-state")).toBeNull();
  });
});
