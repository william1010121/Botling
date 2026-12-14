// Card R18 (design P, "Byte path"): the primary's relay of a window's preview reads to a satellite
// (src/server/satellites/content-relay.ts), the `satellites.content.*` commands on botlingd's registry, and the local
// window boundary (session `LOCAL_REQS`, codec `peerRefusal`). The satellite's link is a fake here (its real socket
// side is in satellite-link.test.ts "R18"); waits are on events, never fixed delays (CS-08).
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import { ContractError, PEER_READ_MAX_BYTES, type Command } from "../../src/contract";
import { decodeFrame, FrameSplitter, packFrame, type Message, type SessionKind } from "../../src/protocol";
import { peerRefusal } from "../../src/protocol/roles";
import { commandScope } from "../../src/protocol/scopes";
import { satelliteCommands, SatelliteContentRelay, type ContentReadCommand, type ReadLink } from "../../src/server/satellites";
import { PeerLinkError, type PeerOffers } from "../../src/server/satellites/link";
import { Session, type SessionHost } from "../../src/server/session/session";
import { openServerStore, type ServerStore } from "../../src/server/store";
import { foreign } from "../helpers/typed-fakes";
import { whenEmitted } from "../helpers/wait-d";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanups.splice(0).reverse()) await step(); });

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "r18-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const OFFERS: PeerOffers = { folders: [{ id: "work", label: "work", path: "/home/u/work" }], engines: [], contentRead: true, approvals: false };

interface Asked { cmd: Command; signal?: AbortSignal; answer(value: unknown): void; fail(error: Error): void }

/** A satellite's link that holds every request until the test answers it. */
class FakeLink extends EventEmitter implements ReadLink {
  state: { kind: string } = { kind: "live" };
  offersNow: PeerOffers = OFFERS;
  readonly asked: Asked[] = [];
  offers(): PeerOffers { return this.offersNow; }
  request<T>(cmd: Command, result: z.ZodType<T>, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      opts.signal?.addEventListener("abort", () => reject(new PeerLinkError("cancelled", "cancelled")), { once: true });
      this.asked.push({
        cmd, signal: opts.signal,
        answer: (value) => { const parsed = result.safeParse(value); if (parsed.success) resolve(parsed.data as T); else reject(new PeerLinkError("invalid", "invalid")); },
        fail: reject,
      });
      this.emit("progress");
    });
  }
  until(ready: () => boolean, what: string): Promise<void> { return whenEmitted(this, "progress", ready, { what }); }
}

const readCmd = (over: Partial<ContentReadCommand> = {}): ContentReadCommand =>
  ({ type: "satellites.content.read", satelliteId: "sat1", folder: "work", path: "docs/a.pdf", offset: 0, length: 1024, read: "pv1", ...over });
const page = (bytes: Buffer, size: number) => ({ data: bytes.toString("base64"), size });

function relayOf(link: FakeLink | undefined = new FakeLink(), ready = () => true, over: { queueMax?: number } = {}) {
  const relay = new SatelliteContentRelay({ link: () => link, ready, ...over });
  return { relay, link: link! };
}

describe("R18: the relay checks every part of a content id and the satellite's offer (CS-12, fail closed)", () => {
  const cases: Array<[string, Partial<ContentReadCommand>, string]> = [
    ["a satellite id with a dot", { satelliteId: "../x" }, "bad_request"],
    ["a satellite id over 64", { satelliteId: "s".repeat(65) }, "bad_request"],
    ["a folder id ..", { folder: ".." }, "bad_request"],
    ["a path with ..", { path: "docs/../../etc/passwd" }, "bad_request"],
    ["an absolute path", { path: "/etc/passwd" }, "bad_request"],
    ["an empty part", { path: "docs//a.pdf" }, "bad_request"],
    ["a NUL", { path: "a\u0000b" }, "bad_request"],
    ["a read id with a slash", { read: "a/b" }, "bad_request"],
    ["a negative offset", { offset: -1 }, "bad_request"],
    ["a zero length", { length: 0 }, "bad_request"],
    ["a length over 256 KiB", { length: PEER_READ_MAX_BYTES + 1 }, "bad_request"],
    ["a folder the satellite does not offer", { folder: "home" }, "not_found"],
    // R18 review: R17's protected names are refused here too, before the satellite is asked.
    ["a protected name (.env)", { path: "app/.env" }, "forbidden"],
    ["a protected folder on the way (.ssh)", { path: ".ssh/id_ed25519" }, "forbidden"],
  ];
  for (const [name, over, code] of cases) {
    it(`refuses ${name} before asking the satellite`, async () => {
      const { relay, link } = relayOf();
      await expect(relay.read(readCmd(over))).rejects.toMatchObject({ code });
      expect(link.asked).toEqual([]);
    });
  }

  it("refuses a satellite that is not set up, not linked, or does not offer reads; asks nothing", async () => {
    await expect(relayOf(new FakeLink(), () => false).relay.read(readCmd())).rejects.toMatchObject({ code: "not_found" });
    const unlinked = new SatelliteContentRelay({ link: () => undefined, ready: () => true });
    await expect(unlinked.read(readCmd())).rejects.toMatchObject({ code: "conflict", message: /not linked/ });
    const waiting = new FakeLink();
    waiting.state = { kind: "waiting" };
    await expect(relayOf(waiting).relay.read(readCmd())).rejects.toMatchObject({ code: "conflict", message: /not linked/ });
    expect(waiting.asked).toEqual([]);
    const { relay, link } = relayOf();
    link.offersNow = { ...OFFERS, contentRead: false };
    await expect(relay.read(readCmd())).rejects.toMatchObject({ code: "forbidden" });
    expect(link.asked).toEqual([]);
  });

  it("relays a legal read as peer.content.read with only folder, path, offset and length", async () => {
    const { relay, link } = relayOf();
    const answer = relay.read(readCmd({ offset: 10, length: 4 }));
    expect(link.asked.map((a) => a.cmd)).toEqual([{ type: "peer.content.read", folder: "work", path: "docs/a.pdf", offset: 10, length: 4 }]);
    link.asked[0]!.answer(page(Buffer.from("abcd"), 14));
    await expect(answer).resolves.toEqual(page(Buffer.from("abcd"), 14));
  });

  it("refuses an answer with more bytes than asked or bytes past the reported size", async () => {
    const { relay, link } = relayOf();
    const more = relay.read(readCmd({ length: 2 }));
    link.asked[0]!.answer(page(Buffer.from("abc"), 10));
    await expect(more).rejects.toMatchObject({ code: "conflict", message: /does not fit/ });
    const past = relay.read(readCmd({ offset: 8, length: 4 }));
    link.asked[1]!.answer(page(Buffer.from("abcd"), 10));
    await expect(past).rejects.toMatchObject({ code: "conflict", message: /does not fit/ });
    const end = relay.read(readCmd({ offset: 10, length: 4 }));
    link.asked[2]!.answer(page(Buffer.alloc(0), 10));
    await expect(end).resolves.toEqual({ data: "", size: 10 });
  });

  it("keeps the satellite's refusal code (not_found, forbidden) and turns link failures into conflict", async () => {
    const { relay, link } = relayOf();
    const missing = relay.read(readCmd());
    link.asked[0]!.fail(new PeerLinkError("answer", "The satellite refused: peer.content.read refused: no such file", "not_found"));
    await expect(missing).rejects.toMatchObject({ code: "not_found" });
    const odd = relay.read(readCmd());
    link.asked[1]!.fail(new PeerLinkError("answer", "x", "internal"));
    await expect(odd).rejects.toMatchObject({ code: "conflict" });
    const lost = relay.read(readCmd());
    link.asked[2]!.fail(new PeerLinkError("timeout", "The satellite did not answer in time"));
    await expect(lost).rejects.toMatchObject({ code: "conflict" });
    expect(relay.inFlight("sat1")).toBe(0);
  });
});

describe("R18: at most 4 reads in flight per satellite; cancel frees the slots", () => {
  it("a fifth read waits; others' satellites are not held; an answer lets the next one go", async () => {
    const other = new FakeLink();
    const link = new FakeLink();
    const relay = new SatelliteContentRelay({ link: (id) => (id === "sat2" ? other : link), ready: () => true });
    const reads = Array.from({ length: 6 }, (_, i) => relay.read(readCmd({ offset: i })));
    expect(link.asked.length).toBe(4);
    expect(relay.inFlight("sat1")).toBe(4);
    expect(relay.waiting("sat1")).toBe(2);
    // Another satellite's reads have their own slots.
    const elsewhere = relay.read(readCmd({ satelliteId: "sat2" }));
    expect(other.asked.length).toBe(1);
    other.asked[0]!.answer(page(Buffer.from("z"), 1));
    await expect(elsewhere).resolves.toMatchObject({ size: 1 });
    link.asked[0]!.answer(page(Buffer.from("a"), 100));
    await reads[0];
    await link.until(() => link.asked.length === 5, "the fifth read asked");
    expect(relay.inFlight("sat1")).toBe(4);
    for (const asked of link.asked.slice(1)) asked.answer(page(Buffer.from("a"), 100));
    await link.until(() => link.asked.length === 6, "the sixth read asked");
    link.asked[5]!.answer(page(Buffer.from("a"), 100));
    await Promise.all(reads);
    expect(relay.inFlight("sat1")).toBe(0);
    expect(relay.waiting("sat1")).toBe(0);
  });

  it("cancel ends the preview's in-flight and waiting reads at once (10 rounds); another preview's reads go out", async () => {
    const { relay, link } = relayOf();
    for (let round = 0; round < 10; round += 1) {
      const before = link.asked.length;
      const preview = `pv${round}`;
      const reads = Array.from({ length: 6 }, (_, i) => relay.read(readCmd({ read: preview, offset: i })).catch((error: ContractError) => error));
      expect(relay.inFlight("sat1")).toBe(4);
      expect(link.asked.length - before).toBe(4);
      expect(relay.cancel(preview)).toBe(6);
      expect(relay.inFlight("sat1")).toBe(0);
      expect(relay.waiting("sat1")).toBe(0);
      for (const error of await Promise.all(reads)) expect(error).toMatchObject({ code: "cancelled" });
      // The link was told to forget each in-flight one; the two waiting ones were never asked.
      expect(link.asked.slice(before).every((asked) => asked.signal?.aborted === true)).toBe(true);
      // The slots are free now: another preview's read goes out at once; a late answer of a cancelled one changes nothing.
      const next = relay.read(readCmd({ read: `next${round}` }));
      expect(link.asked.length - before).toBe(5);
      link.asked[before]!.answer(page(Buffer.from("late"), 4));
      link.asked[before + 4]!.answer(page(Buffer.from("ok"), 2));
      await expect(next).resolves.toEqual(page(Buffer.from("ok"), 2));
      expect(relay.inFlight("sat1")).toBe(0);
    }
  });

  it("cancel of one preview leaves another preview's reads alone", async () => {
    const { relay, link } = relayOf();
    const keep = relay.read(readCmd({ read: "keep" }));
    const drop = relay.read(readCmd({ read: "drop" })).catch((error: ContractError) => error);
    expect(relay.cancel("drop")).toBe(1);
    await expect(drop).resolves.toMatchObject({ code: "cancelled" });
    expect(link.asked[0]!.signal?.aborted).toBe(false);
    link.asked[0]!.answer(page(Buffer.from("k"), 1));
    await expect(keep).resolves.toMatchObject({ size: 1 });
  });

  it("a waiting read is checked again when it leaves the queue: a folder withdrawn meanwhile is refused unasked (CS-02)", async () => {
    const { relay, link } = relayOf();
    const first = Array.from({ length: 4 }, () => relay.read(readCmd()));
    const queued = relay.read(readCmd({ offset: 99 }));
    link.offersNow = { ...OFFERS, folders: [] };
    link.asked[0]!.answer(page(Buffer.from("a"), 1));
    await expect(queued).rejects.toMatchObject({ code: "not_found" });
    expect(link.asked.map((asked) => (asked.cmd as { offset: number }).offset)).not.toContain(99);
    // The link drops while a read waits: refused unasked when it leaves the queue.
    link.offersNow = OFFERS;
    const filler = relay.read(readCmd()); // the 4th slot again
    expect(relay.inFlight("sat1")).toBe(4);
    const queuedAgain = relay.read(readCmd({ offset: 98 }));
    expect(relay.waiting("sat1")).toBe(1);
    link.state = { kind: "waiting" };
    link.asked[1]!.answer(page(Buffer.from("a"), 1));
    await expect(queuedAgain).rejects.toMatchObject({ code: "conflict", message: /not linked/ });
    expect(link.asked.map((asked) => (asked.cmd as { offset: number }).offset)).not.toContain(98);
    for (const asked of link.asked.slice(2)) asked.answer(page(Buffer.from("a"), 1));
    await Promise.all([...first, filler]);
  });

  it("the waiting queue is bounded: beyond it a read is refused, never kept", async () => {
    const { relay, link } = relayOf(new FakeLink(), () => true, { queueMax: 2 });
    const held = Array.from({ length: 6 }, () => relay.read(readCmd()).catch(() => undefined));
    await expect(relay.read(readCmd())).rejects.toMatchObject({ code: "conflict", message: /too many/ });
    expect(relay.waiting("sat1")).toBe(2);
    relay.cancel("pv1");
    await Promise.all(held);
    expect(link.asked.length).toBe(4);
  });
});

describe("R18: satellites.content.* on botlingd's registry", () => {
  async function commands(links: (id: string) => ReadLink | undefined) {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ experimentalSatellites: true }));
    const store: ServerStore = await openServerStore(tempDir(), { compaction: false });
    cleanups.push(() => store.close());
    const reader = store.openReader();
    cleanups.push(() => reader.close());
    const own = satelliteCommands({
      dataDir, store, reader: () => reader, links,
      realFolder: async (_alias, path) => path, protectedFolders: async () => ["/home/u/.botling", "/home/u/.ssh"],
    });
    return { own, dataDir };
  }

  it("reads only from a set-up satellite with the switch on; cancel answers how many it ended", async () => {
    const link = new FakeLink();
    const { own, dataDir } = await commands(() => link);
    const added = await own.registry.add({ alias: "box", name: "box" });
    const cmd = readCmd({ satelliteId: added.id }) as Command;
    await expect(own.run(cmd)).rejects.toMatchObject({ code: "not_found" }); // added, not set up
    await own.registry.recordSetup(added.id, `4.0.0+${"a".repeat(64)}`);
    const answer = own.run(cmd);
    await link.until(() => link.asked.length === 1, "the read asked");
    link.asked[0]!.answer(page(Buffer.from("pdf"), 3));
    await expect(answer).resolves.toEqual(page(Buffer.from("pdf"), 3));
    const pending = own.run(cmd).catch((error: ContractError) => error);
    await link.until(() => link.asked.length === 2, "the second read asked");
    await expect(own.run({ type: "satellites.content.cancel", read: "pv1" } as Command)).resolves.toEqual({ cancelled: 1 });
    await expect(pending).resolves.toMatchObject({ code: "cancelled" });
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ experimentalSatellites: false }));
    await expect(own.run(cmd)).rejects.toMatchObject({ code: "not_found" });
    expect(link.asked.length).toBe(2);
  });

  it("with no links wired every read is refused", async () => {
    const { own } = await commands(() => undefined);
    const added = await own.registry.add({ alias: "box", name: "box" });
    await own.registry.recordSetup(added.id, `4.0.0+${"a".repeat(64)}`);
    await expect(own.run(readCmd({ satelliteId: added.id }) as Command)).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("R18: only this machine's window may ask (local socket)", () => {
  const LOCAL_TOKEN = "l".repeat(64);
  const EPOCH = "0123456789abcdef0123456789abcdef";
  const LOCAL: SessionKind = { local: true };

  class FakeSocket extends EventEmitter {
    destroyed = false;
    writableLength = 0;
    readonly writes: Uint8Array[] = [];
    write(bytes: Uint8Array): boolean { this.writes.push(bytes); this.emit("progress"); return true; }
    end(): void { /* the session closes itself */ }
    destroy(): void { this.destroyed = true; }
    frames(): Message[] {
      const splitter = new FrameSplitter();
      const out: Message[] = [];
      for (const chunk of this.writes) {
        const split = splitter.push(chunk);
        if (!split.ok) throw new Error(split.detail);
        for (const frame of split.frames) {
          const decoded = decodeFrame(frame, "server", LOCAL);
          if (!decoded.ok) throw new Error(decoded.detail);
          out.push(decoded.message);
        }
      }
      return out;
    }
    feed(message: object): void { this.emit("data", Buffer.from(packFrame(JSON.stringify(message)))); }
  }

  /** The real session, with a way to see it as another kind (a remote front end) after its hello. */
  class WindowSession extends Session {
    seenAs(kind: SessionKind): void { this.kind = kind; }
  }

  function open() {
    const ran: string[] = [];
    const socket = new FakeSocket();
    const host = foreign<SessionHost>({
      serverId: "primary-1", serverName: "Mac", startedAt: 0, minFeVersion: "3.0.0", token: () => LOCAL_TOKEN,
      hub: { attach: () => ({ close() {}, sub: async () => ({ ok: false, reason: "unknown stream" }), ack() {}, history: () => null }), reader: () => null },
      live: { subscribe: () => ({ close() {}, resync() {} }) },
      runtime: { receive: async () => ({ status: "held" }), legacy: { receive: async () => ({ status: "held" }) } },
      engine: { run: async (cmd: { type: string }) => { ran.push(cmd.type); return { data: "", size: 0 }; } },
      content: { handle: async () => ({ t: "content.found", req: "r1", ref: null }) },
      admin: { handle: async () => null },
      shell: { attach() {}, detach() {}, answer() {} },
      nextFor: () => ({}), ensureBotStream: async () => false, log: () => undefined,
      satellite: null,
    });
    const session = new WindowSession(socket as never, host, { helloTimeoutMs: 60_000, pingAfterMs: 60_000, deadAfterMs: 120_000 });
    cleanups.push(() => session.close());
    socket.feed({ t: "hello", deviceId: "desktop", feVersion: "4.0.0", protocol: 1, originEpoch: EPOCH, cursors: {}, outbox: [], want: [], token: LOCAL_TOKEN });
    return { socket, session, ran };
  }
  const resOf = (socket: FakeSocket, req: string) => socket.frames().find((m) => m.t === "res" && m.req === req) as Extract<Message, { t: "res" }> | undefined;
  const until = (socket: FakeSocket, ready: () => boolean, what: string) => whenEmitted(socket, "progress", ready, { what });

  it("the local window's req reaches the server; the same req from a non-local session is refused unrun", async () => {
    const { socket, session, ran } = open();
    await until(socket, () => socket.frames().some((m) => m.t === "welcome"), "welcome");
    socket.feed({ t: "req", req: "r1", cmd: readCmd() });
    await until(socket, () => resOf(socket, "r1") !== undefined, "the local answer");
    expect(resOf(socket, "r1")).toMatchObject({ ok: true });
    expect(ran).toEqual(["satellites.content.read"]);
    // The same session seen as not local (a remote front end): refused before anything runs.
    session.seenAs({ local: false });
    socket.feed({ t: "req", req: "r2", cmd: readCmd() });
    socket.feed({ t: "req", req: "r3", cmd: { type: "satellites.content.cancel", read: "pv1" } });
    await until(socket, () => resOf(socket, "r3") !== undefined, "the refusals");
    expect(resOf(socket, "r2")).toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringMatching(/own window/) } });
    expect(resOf(socket, "r3")).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(ran).toEqual(["satellites.content.read"]);
  });

  it("scope admin; a peer link may not ask it (codec)", () => {
    expect(commandScope(readCmd() as Command)).toBe("admin");
    expect(commandScope({ type: "satellites.content.cancel", read: "pv1" } as Command)).toBe("admin");
    const peer: SessionKind = { local: false, peer: { primary: "srv-11111111-2222-3333-4444-555555555555" } };
    expect(peerRefusal({ t: "req", req: "r1", cmd: readCmd() } as never, peer)).toMatch(/may not ask/);
  });
});
