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

function mount(kv: KeyValue = new MemoryKeyValue()) {
  const root = document.createElement("div");
  document.body.append(root);
  let host!: ScriptedHost;
  const store = new PageStore(kv);
  store.savePairing(pairing);
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "",
    connect: (p, options) => { host = new ScriptedHost(p); host.options = options; return host as unknown as HostConnection; },
  });
  host.auto = (op) => op === "bots.list" ? { ok: true, result: { bots: [{ id: "B1", name: "alpha", role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, problem: null, job: null, doing: null, workers: [] }], waiting: [] } }
    : op === "chat.read" ? { ok: true, result: chat } : null;
  return { app, root, store, kv, host: () => host };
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
