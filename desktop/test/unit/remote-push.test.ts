// Remote v1's pushed changes (docs/remote-v1.md): a device that reads with `follow` is sent what differs, by the
// gateway's own reads for that device. A real relay, host link, gateway and the page's connection and mirror
// (follow.ts) over a scripted botlingd. "Nothing was sent" is always told by a later push that did arrive, or by the
// feed's own reads, never by waiting a while.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay } from "../../../relay/src/server";
import { diff, patch } from "../../src/remote/delta";
import { DeviceStore, initHost, roomOfKey, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink } from "../../src/remote/host-link";
import { Journal } from "../../src/remote/journal";
import { contentHash } from "../../src/remote/live";
import { PushFeed } from "../../src/remote/push";
import type { HostMessage, RemoteBot, RemoteLine } from "../../src/remote/wire";
import { HostConnection, type PushFrame } from "../../web-remote/src/client";
import { Follows, type Lists, type Pushed } from "../../web-remote/src/follow";
import { until } from "../helpers";
import { FakeDaemon, fakeBot, gate, line } from "../remote-fakes";

const closers: Array<() => unknown> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

const FAST = { gatherMs: 1, chatGapMs: 1, listGapMs: 1, listEveryMs: 60_000, chatEveryMs: 60_000 };

async function setup(scope: DeviceScope = { bots: "*", project: null }) {
  const dir = mkdtempSync(join(tmpdir(), "remote-push-"));
  const made = initHost(dir, { hostName: "mac", relay: "ws://127.0.0.1:1/ws" });
  const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.roomKey)] });
  closers.push(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const devices = new DeviceStore(dir);
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta", { folder: "/other/beta" })];
  daemon.chats.set("B1", [line("a", "first"), line("b", "second")]);
  daemon.chats.set("B2", [line("z", "secret words of beta")]);
  const gateway = new RemoteGateway({ hostId: made.hostId, hostName: "mac", devices, journal: new Journal(dir), daemon });
  const link = new HostLink({ config: { ...made, relay: url }, devices, gateway, push: FAST });
  closers.push(() => link.stop());
  link.start();
  await link.whenReady();
  const offer = devices.createOffer(scope);
  const token = "t".repeat(43);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", token)!;
  link.syncAllow();

  const frames: PushFrame[] = [];
  const pushes: Pushed[] = [];
  let state = "connecting";
  let applying = true;
  let follows!: Follows;
  const conn: HostConnection = new HostConnection(
    { hostId: made.hostId, hostName: "mac", room: roomOfKey(made.roomKey), token, deviceId: device.id, expiresAt: 0 },
    { url, onState: (next) => { state = next; }, onPush: (frame) => { frames.push(frame); if (applying) { const pushed = follows.take(frame); if (pushed) pushes.push(pushed); } } },
  );
  follows = new Follows(() => conn);
  closers.push(() => conn.stop());
  conn.start();
  await until(() => state === "live" && conn.push, { what: "live" });

  const call = async <T>(op: string, args: object): Promise<T> => {
    const answer = await conn.call<T>(op, args);
    if (!answer.ok) throw new Error(`${op}: ${answer.error.code}`);
    return answer.result;
  };
  /** A list read that is followed, as the page does it. */
  const followList = async () => {
    const f = follows.next("list")!;
    const list = await call<{ bots: RemoteBot[]; waiting: object[] }>("bots.list", { have: [], follow: f });
    follows.adopt("list", f, "", undefined, { bots: list.bots, waiting: list.waiting } as Lists);
    return { f, list };
  };
  const followChat = async (botId = "B1") => {
    const f = follows.next("chat")!;
    const chat = await call<{ lines: RemoteLine[] }>("chat.read", { botId, limit: 60, have: [], follow: f });
    follows.adopt("chat", f, botId, 60, { lines: chat.lines } as Lists);
    return { f, chat };
  };
  const say = (botId: string, id: string, text: string) => { daemon.chats.set(botId, [...daemon.chats.get(botId)!, line(id, text)]); daemon.changed([botId]); };
  const lines = (pushed: Pushed | undefined) => ((pushed as { value?: { lines?: RemoteLine[] } })?.value?.lines ?? []).map((item) => item.text);
  return { dir, devices, device, daemon, gateway, link, conn, follows, frames, pushes, call, followList, followChat, say, lines, state: () => state, stopApplying: () => { applying = false; } };
}

describe("remote v1 delta", () => {
  it("sends what is held as runs and the rest whole, and refuses a run that does not fit", () => {
    const item = (h: string) => ({ h });
    expect(diff([item("a"), item("b"), item("x"), item("c")], ["a", "b", "c"])).toEqual([[0, 2], item("x"), [2, 1]]);
    expect(patch([item("a"), item("b"), item("c")], [[1, 2], item("x")])).toEqual([item("b"), item("c"), item("x")]);
    for (const run of [[0, 4], [3, 1], [-1, 1], [0, 0], [0.5, 1]] as Array<[number, number]>) expect(patch([item("a"), item("b"), item("c")], [run]), String(run)).toBeNull();
  });
});

describe("remote v1 pushed changes", () => {
  it("sends only the lines and rows that differ", async () => {
    const t = await setup();
    await t.followList();
    await t.followChat();
    t.say("B1", "c", "third");
    await until(() => t.pushes.some((item) => item.part === "chat"), { what: "chat push" });
    expect(t.lines(t.pushes.find((item) => item.part === "chat"))).toEqual(["first", "second", "third"]);
    expect((t.frames.find((frame) => frame.part === "chat")!.lines as unknown[])).toEqual([[0, 2], expect.objectContaining({ id: "c", text: "third" })]);

    t.daemon.bots_ = [t.daemon.bots_[0]!, fakeBot("B2", "beta", { folder: "/other/beta", working: true })];
    const before = t.frames.filter((frame) => frame.part === "list").length;
    t.daemon.changed(["B2"]);
    await until(() => t.frames.filter((frame) => frame.part === "list").length > before, { what: "list push" });
    expect(t.frames.filter((frame) => frame.part === "list").at(-1)!.bots).toEqual([[0, 1], expect.objectContaining({ id: "B2", working: true })]);
  });

  it("never sends a device a bot outside its scope, in a list or a chat", async () => {
    const t = await setup({ bots: ["B1"], project: null });
    await t.followList();
    expect(await t.conn.call("chat.read", { botId: "B2", follow: 99 })).toMatchObject({ ok: false, error: { code: "not_found" } });
    t.say("B2", "y", "more secret words");
    t.daemon.bots_ = [fakeBot("B1", "alpha", { working: true }), fakeBot("B2", "beta", { folder: "/other/beta", working: true })];
    t.daemon.changed(null);
    await until(() => t.pushes.some((item) => item.part === "list"), { what: "list push" });
    expect(JSON.stringify(t.frames)).not.toMatch(/beta|secret|B2/);
    // Said by a hand-written follow too: the scope is the gateway's to say, at each push.
    t.conn.tell({ t: "follow", part: "chat", f: 500, botId: "B2", lines: [] });
    await until(() => t.frames.some((frame) => frame.f === 500), { what: "answer" });
    expect(t.frames.filter((frame) => frame.f === 500)).toEqual([{ t: "push", part: "chat", f: 500, resync: true }]);
  });

  it("stops at a bot that leaves the device's sight: the device is told to read again", async () => {
    const t = await setup();
    await t.followChat();
    t.daemon.bots_ = [t.daemon.bots_[1]!];
    t.say("B1", "c", "after it left");
    await until(() => t.pushes.some((item) => item.kind === "resync"), { what: "resync" });
    expect(JSON.stringify(t.frames)).not.toContain("after it left");
    expect(t.follows.on("chat", "B1")).toBe(false);
  });

  it("sends nothing to a device revoked while the change was being read", async () => {
    const t = await setup();
    await t.followChat();
    const slow = gate();
    t.daemon.readGate = slow.wait;
    t.say("B1", "c", "too late");
    await until(() => t.daemon.gatedReads > 0, { what: "the push is being read" });
    new DeviceStore(t.dir).revoke(t.device.id);
    t.devices.reload();
    t.daemon.readGate = null;
    slow.open();
    await until(() => t.state() === "revoked", { what: "revoked" });
    expect(t.frames).toEqual([]);
  });

  it("waits for the device after two unanswered pushes, then sends the newest state once", async () => {
    const t = await setup();
    const { f } = await t.followChat();
    t.stopApplying();
    t.say("B1", "c", "one");
    await until(() => t.frames.length === 1, { what: "first" });
    t.say("B1", "d", "two");
    await until(() => t.frames.length === 2, { what: "second" });
    t.say("B1", "e", "three");
    t.say("B1", "g", "four");
    // A later part's push arriving says the feed has been through those changes.
    await t.followList();
    t.daemon.bots_ = [fakeBot("B1", "alpha", { working: true }), t.daemon.bots_[1]!];
    t.daemon.changed(["B1"]);
    await until(() => t.frames.some((frame) => frame.part === "list"), { what: "list push" });
    expect(t.frames.filter((frame) => frame.part === "chat")).toHaveLength(2);
    t.conn.tell({ t: "got", part: "chat", f, n: 2 });
    await until(() => t.frames.filter((frame) => frame.part === "chat").length === 3, { what: "third" });
    const third = t.frames.filter((frame) => frame.part === "chat")[2]!;
    expect((third.lines as unknown[]).slice(1)).toEqual([expect.objectContaining({ text: "three" }), expect.objectContaining({ text: "four" })]);
    expect(third.n).toBe(3);
  });

  it("answers the safety check with `same`, or `resync` for a following it does not have", async () => {
    const t = await setup();
    const { f } = await t.followChat();
    t.follows.ask("chat");
    await until(() => t.pushes.length === 1, { what: "same" });
    expect(t.frames[0]).toEqual({ t: "push", part: "chat", f, n: 0, same: true });
    t.conn.tell({ t: "check", part: "chat", f: f + 1, n: 0 });
    await until(() => t.frames.length === 2, { what: "resync" });
    expect(t.frames[1]).toMatchObject({ f: f + 1, resync: true });
    t.conn.tell({ t: "check", part: "chat", f, n: 7 });
    await until(() => t.frames.length === 3, { what: "resync ahead" });
    expect(t.frames[2]).toMatchObject({ f, resync: true });
  });

  it("follows from what the device says it holds, sending only what it missed", async () => {
    const t = await setup();
    const { chat } = await t.followChat();
    t.follows.stop("chat");
    t.daemon.chats.set("B1", [...t.daemon.chats.get("B1")!, line("c", "missed")]);
    expect(t.follows.follow("chat", "B1", 60, { lines: chat.lines } as Lists)).toBe(true);
    await until(() => t.pushes.some((item) => item.kind === "changed"), { what: "catch up" });
    expect(t.frames.at(-1)!.lines).toEqual([[0, 2], expect.objectContaining({ text: "missed" })]);
    expect(t.lines(t.pushes.at(-1))).toEqual(["first", "second", "missed"]);
  });

  it("follows nothing for a read ahead, an unfollowed part, or a page that never asks", async () => {
    const t = await setup();
    await t.followList();
    await t.call("chat.read", { botId: "B1", follow: 77, peek: true });
    await t.call("chat.read", { botId: "B1" });
    // Two list pushes after the change: a chat push for it would have come by the second.
    const rounds = async (id: string) => {
      t.say("B1", id, "nobody follows the chat");
      for (const working of [true, false]) {
        const before = t.frames.filter((frame) => frame.part === "list").length;
        t.daemon.bots_ = [fakeBot("B1", "alpha", { working }), t.daemon.bots_[1]!];
        t.daemon.changed(["B1"]);
        await until(() => t.frames.filter((frame) => frame.part === "list").length > before, { what: "list push" });
      }
    };
    await rounds("c");
    expect(t.frames.filter((frame) => frame.part === "chat")).toEqual([]);
    await t.followChat();
    t.follows.stop("chat");
    // Calls are taken in order: once this is answered, the computer has heard the `unfollow`.
    await t.call("host.info", {});
    await rounds("d");
    expect(t.frames.filter((frame) => frame.part === "chat")).toEqual([]);
  });

  it("pushes what changed while a followed read was still out", async () => {
    const t = await setup();
    const slow = gate();
    let out = false;
    // The first read answers with the list as it was when it was asked.
    t.daemon.bots = async () => {
      const asked = t.daemon.bots_;
      if (!out) { out = true; await slow.wait; }
      return asked;
    };
    const reading = t.followList();
    await until(() => out, { what: "being read" });
    t.daemon.bots_ = [fakeBot("B1", "renamed"), t.daemon.bots_[1]!];
    t.daemon.changed(["B1"]);
    slow.open();
    expect((await reading).list.bots[0]!.name).toBe("alpha");
    await until(() => t.pushes.some((item) => item.kind === "changed"), { what: "the change" });
  });

  it("asks for a full read when a push is missing or does not fit, and gives up after two in a row", async () => {
    const t = await setup();
    const { f } = await t.followChat();
    expect(t.follows.take({ part: "chat", f, n: 2, head: {}, lines: [] })).toMatchObject({ kind: "resync" });
    const second = await t.followChat();
    expect(t.follows.take({ part: "chat", f: second.f, n: 1, head: {}, lines: [[5, 1]] })).toMatchObject({ kind: "resync" });
    expect(t.follows.next("chat")).toBeUndefined();
    expect(t.follows.next("list")).toBeDefined();
  });
});

describe("remote v1 push feed", () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  function feed(over: { waiting?: () => boolean; device?: () => string | null; fits?: boolean } = {}) {
    const sent: HostMessage[] = [];
    let text = "one";
    let reads = 0;
    const gateway = { call: async () => { reads++; return { ok: true as const, result: { botId: "B1", lines: [{ id: "a", text }] } }; } };
    const made = new PushFeed(gateway, {
      device: over.device ?? (() => "d1"),
      send: (_peer, message) => { sent.push(message); return over.fits !== false || "resync" in message; },
      waiting: over.waiting ?? (() => false),
    }, FAST);
    closers.push(() => made.stop());
    return { made, sent, reads: () => reads, set: (next: string) => { text = next; } };
  }
  const held = [{ id: "a", text: "one" }];
  /** A following of the chat B1 as read `held`, with news of it that came while it was being read. */
  const overtaken = (made: PushFeed, peer = "p", f = 1) => {
    const since = made.seen();
    made.dirty(["B1"]);
    made.adopt(peer, "chat", f, { botId: "B1" }, { botId: "B1", lines: held }, since);
  };

  it("looks again once a read is followed: a change between the read and its answer is not lost", async () => {
    const t = feed();
    t.set("two");
    overtaken(t.made);
    await until(() => t.sent.length === 1, { what: "sent" });
    expect(t.sent[0]).toMatchObject({ n: 1, lines: [{ text: "two" }] });
  });

  it("takes the read's answer as the following's first: nothing is computed again without news of that part", async () => {
    vi.useFakeTimers();
    try {
      const t = feed();
      t.made.dirty(["B1"]);
      const since = t.made.seen();
      // News of another bot concerns a list, not this chat.
      t.made.dirty(["B2"]);
      t.made.adopt("p", "chat", 1, { botId: "B1" }, { botId: "B1", lines: held }, since);
      t.made.adopt("q", "list", 1, {}, { bots: [], waiting: [] }, t.made.seen());
      t.set("two");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(t.reads()).toBe(0);
      // News that did overtake a read: of this chat, or of anything.
      const before = t.made.seen();
      t.made.dirty(null);
      t.made.adopt("r", "chat", 1, { botId: "B1" }, { botId: "B1", lines: held }, before);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(t.sent.filter((message) => (message as { part: string }).part === "chat").length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a following asked for after a read that is answered late, and says its state again", async () => {
    const t = feed();
    const since = t.made.seen();
    t.made.follow("p", { t: "follow", part: "chat", f: 2, botId: "B1", lines: [] });
    await until(() => t.sent.length === 1, { what: "the following's first" });
    // The read of another chat, asked before that follow, is answered now.
    t.made.adopt("p", "chat", 1, { botId: "B2" }, { botId: "B2", lines: held }, since);
    await until(() => t.sent.length === 2, { what: "said again" });
    expect(t.sent[1]).toMatchObject({ f: 2, n: 2, head: { botId: "B1" } });
  });

  it("drops on the page a push for an earlier following", () => {
    const follows = new Follows(() => ({ push: true, session: 1, tell: () => undefined }) as unknown as HostConnection);
    follows.follow("chat", "B1", 60, { lines: [] });
    follows.follow("chat", "B2", 60, { lines: [] });
    expect(follows.take({ part: "chat", f: 1, n: 1, head: {}, lines: [] })).toBeNull();
    expect(follows.take({ part: "chat", f: 2, n: 1, head: {}, lines: [] })).toMatchObject({ kind: "changed", botId: "B2" });
  });

  it("asks for what differs when a push came before its read was adopted", () => {
    const told: object[] = [];
    const follows = new Follows(() => ({ push: true, session: 1, tell: (m: object) => told.push(m) }) as never);
    const f = follows.next("list")!;
    expect(follows.take({ part: "list", f, n: 1, head: {}, bots: [], waiting: [] })).toBeNull();
    follows.adopt("list", f, "", undefined, { bots: [{ h: "a" }], waiting: [] });
    expect(told).toEqual([{ t: "follow", part: "list", f: f + 1, bots: ["a"], waiting: [] }]);
  });

  it("keeps the page's newer following when an older read is answered", () => {
    const follows = new Follows(() => ({ push: true, session: 1, tell: () => undefined }) as unknown as HostConnection);
    const f = follows.next("chat")!;
    follows.follow("chat", "B2", 60, { lines: [] });
    follows.adopt("chat", f, "B1", 60, { lines: [] });
    expect(follows.chat()).toBe("B2");
  });

  it("reads nothing while frames still wait for the device, then sends what is newest", async () => {
    let stuck = true, asked = 0;
    const t = feed({ waiting: () => { asked++; return stuck; } });
    overtaken(t.made);
    t.set("two");
    t.set("three");
    await until(() => asked > 2, { what: "held back, more than once" });
    expect(t.reads()).toBe(0);
    stuck = false;
    await until(() => t.sent.length === 1, { what: "sent" });
    expect(t.sent[0]).toMatchObject({ n: 1, lines: [{ text: "three", h: contentHash({ id: "a", text: "three" }) }] });
    expect(t.reads()).toBe(1);
  });

  it("sends nothing when the device is gone by the time the read is done", async () => {
    let calls = 0;
    const t = feed({ device: () => (++calls === 1 ? "d1" : null) });
    t.set("two");
    overtaken(t.made);
    await until(() => calls >= 2, { what: "checked again" });
    await settle();
    expect(t.sent).toEqual([]);
  });

  it("sends nothing for a following dropped or replaced while it was being read", async () => {
    const sent: HostMessage[] = [];
    const slow = gate();
    let reads = 0;
    const made = new PushFeed({ call: async () => { reads++; await slow.wait; return { ok: true as const, result: { botId: "B1", lines: [{ id: "a", text: "two" }] } }; } },
      { device: () => "d1", send: (_peer, message) => { sent.push(message); return true; }, waiting: () => false }, FAST);
    closers.push(() => made.stop());
    overtaken(made);
    await until(() => reads === 1, { what: "being read" });
    made.unfollow("p", "chat");
    slow.open();
    await settle();
    expect(sent).toEqual([]);
  });

  it("says to read again when a push is too large to send, and forgets a dropped connection", async () => {
    const t = feed({ fits: false });
    t.set("two");
    overtaken(t.made);
    await until(() => t.sent.length === 2, { what: "push then resync" });
    expect(t.sent[1]).toEqual({ t: "push", part: "chat", f: 1, resync: true });
    overtaken(t.made, "q");
    t.made.drop("q");
    t.made.dirty(null);
    overtaken(t.made, "r", 2);
    await until(() => t.sent.length === 4, { what: "r only" });
    expect(t.reads()).toBe(2);
  });
});
