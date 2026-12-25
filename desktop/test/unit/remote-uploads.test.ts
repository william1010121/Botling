// Pictures from the phone page on the host (docs/remote-v1.md): upload.begin / upload.chunk resume where the host is, over
// an agent restart, and reach only their own device; the whole is checked before it is kept; quotas refuse; scope and
// revocation are checked at every piece and at the send; a botlingd without uploads gets none, and an outbox never
// repeats one to it.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { actionPrint } from "../../src/remote/action";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { DaemonLink } from "../../src/remote/daemon-port";
import { RemoteGateway, type DaemonPort } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { Uploads, WAITING_BYTES_PER_DEVICE } from "../../src/remote/uploads";
import { MAX_CHUNK_BYTES, MAX_D_BYTES, MAX_UPLOAD_BYTES } from "../../src/remote/wire";
import { FeLink, MemoryFeStorage, type FeLinkEvent } from "../../src/fe-link";
import { until } from "../helpers";
import { FakeDaemon, fakeBot } from "../remote-fakes";
import { BOT, FakeClock, FakeServer, flush, react } from "./fe-link-harness";

const roots: string[] = [];
const links: FeLink[] = [];
afterEach(async () => {
  for (const link of links.splice(0)) await link.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "remote-up-")); roots.push(dir); return dir; };

const jpeg = (size: number) => { const bytes = Buffer.alloc(size, 7); bytes.set([0xff, 0xd8, 0xff, 0xe0]); return bytes; };
const about = (bytes: Buffer, botId = "B1") => ({ botId, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), mime: "image/jpeg" as const });
const piece = (bytes: Buffer, from: number, to: number) => bytes.subarray(from, to).toString("base64");
const ID = "upload-id-0001";

describe("uploads on the host", () => {
  const make = (over: Partial<{ free: number; serverData: string; stateDir: string; now: () => number }> = {}) => {
    const serverData = over.serverData ?? temp(), stateDir = over.stateDir ?? temp();
    return { serverData, stateDir, uploads: new Uploads({ serverData, stateDir, freeBytes: () => over.free ?? 10 ** 12, ...(over.now ? { now: over.now } : {}) }) };
  };

  it("goes on from what is here, over a restart, and keeps the whole only when it matches", () => {
    const first = make();
    const bytes = jpeg(5000);
    expect(first.uploads.begin("d1", ID, about(bytes))).toEqual({ ok: true, result: { received: 0, done: false } });
    expect(first.uploads.chunk("d1", ID, 0, piece(bytes, 0, 2000))).toEqual({ ok: true, result: { received: 2000, done: false } });
    // The same piece again, and one past the end of what is here: nothing changes.
    expect(first.uploads.chunk("d1", ID, 0, piece(bytes, 0, 2000))).toEqual({ ok: true, result: { received: 2000, done: false } });
    expect(first.uploads.chunk("d1", ID, 4000, piece(bytes, 4000, 5000))).toEqual({ ok: true, result: { received: 2000, done: false } });
    expect(first.uploads.file("d1", "B1", ID)).toBeNull();

    const second = make({ serverData: first.serverData, stateDir: first.stateDir }).uploads;
    expect(second.begin("d1", ID, about(bytes))).toEqual({ ok: true, result: { received: 2000, done: false } });
    // An overlapping piece is trimmed to what is new.
    expect(second.chunk("d1", ID, 1000, piece(bytes, 1000, 5000))).toEqual({ ok: true, result: { received: 5000, done: true } });
    const file = second.file("d1", "B1", ID)!;
    expect(file).toMatch(/^[A-Za-z0-9_-]{64}$/);
    const path = join(first.serverData, "remote-uploads", file);
    expect(readFileSync(path)).toEqual(bytes);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(second.begin("d1", ID, about(bytes))).toEqual({ ok: true, result: { received: 5000, done: true } });
    // Another device, or another bot, gets nothing of it.
    expect(second.file("d2", "B1", ID)).toBeNull();
    expect(second.file("d1", "B2", ID)).toBeNull();
    expect(second.chunk("d2", ID, 0, piece(bytes, 0, 10))).toMatchObject({ ok: false, error: { code: "upload_missing" } });
  });

  it("drops what does not match what was said", () => {
    const { uploads, serverData } = make();
    const bytes = jpeg(100);
    uploads.begin("d1", ID, { ...about(bytes), sha256: "0".repeat(64) });
    expect(uploads.chunk("d1", ID, 0, piece(bytes, 0, 100))).toMatchObject({ ok: false, error: { code: "bad_request" } });
    const text = Buffer.from("#!/bin/sh\n");
    uploads.begin("d1", "upload-id-0002", about(text));
    expect(uploads.chunk("d1", "upload-id-0002", 0, piece(text, 0, text.length))).toMatchObject({ ok: false, error: { code: "bad_request" } });
    uploads.begin("d1", "upload-id-0003", about(bytes));
    expect(uploads.chunk("d1", "upload-id-0003", 0, Buffer.alloc(101).toString("base64"))).toMatchObject({ ok: false, error: { code: "bad_request" } });
    for (const id of [ID, "upload-id-0002", "upload-id-0003"]) expect(uploads.file("d1", "B1", id)).toBeNull();
    expect(existsSync(join(serverData, "remote-uploads"))).toBe(true);
  });

  it("writes through no symlink planted where a part goes", () => {
    const { uploads, serverData } = make();
    const bytes = jpeg(100);
    uploads.begin("d1", ID, about(bytes));
    const outside = join(temp(), "outside");
    writeFileSync(outside, "");
    const folder = join(serverData, "remote-uploads");
    uploads.chunk("d1", ID, 0, piece(bytes, 0, 10));
    const [part] = readdirSync(folder);
    rmSync(join(folder, part!));
    symlinkSync(outside, join(folder, part!));
    expect(() => uploads.chunk("d1", ID, 0, piece(bytes, 0, 100))).toThrow();
    expect(readFileSync(outside, "utf8")).toBe("");
  });

  it("forgets after a day what nothing touched, part and record", () => {
    let now = Date.now();
    const { uploads, serverData, stateDir } = make({ now: () => now });
    const bytes = jpeg(100);
    uploads.begin("d1", ID, about(bytes));
    uploads.chunk("d1", ID, 0, piece(bytes, 0, 10));
    now += 25 * 60 * 60_000;
    uploads.begin("d1", "upload-id-0002", about(bytes));
    expect(readdirSync(join(serverData, "remote-uploads"))).toEqual([]);
    expect(readdirSync(join(stateDir, "uploads"))).toHaveLength(1);
    expect(uploads.botOf("d1", ID)).toBeNull();
  });

  it("limits what one device has waiting, and takes nothing on a nearly full disk", () => {
    const { uploads } = make();
    const big = { botId: "B1", size: MAX_UPLOAD_BYTES, sha256: "a".repeat(64), mime: "image/jpeg" as const };
    for (let i = 0; i < WAITING_BYTES_PER_DEVICE / MAX_UPLOAD_BYTES; i++) expect(uploads.begin("d1", `upload-big-${i}`, big).ok).toBe(true);
    expect(uploads.begin("d1", "upload-big-more", big)).toMatchObject({ ok: false, error: { code: "quota" } });
    expect(uploads.begin("d2", "upload-big-more", big).ok).toBe(true);
    // Sent ones no longer count.
    uploads.sent("d1", ["upload-big-0"]);
    expect(uploads.begin("d1", "upload-big-more", big).ok).toBe(true);
    expect(make({ free: 1000 }).uploads.begin("d1", ID, big)).toMatchObject({ ok: false, error: { code: "quota" } });
  });
});

function gatewayWith(scope: DeviceScope = { bots: "*", project: null }) {
  const dir = temp(), serverData = temp();
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta", { folder: "/other/beta" })];
  const takes: { now: boolean | null } = { now: true };
  (daemon as DaemonPort).uploads = () => takes.now;
  const journal = new Journal(dir);
  const uploads = new Uploads({ serverData, stateDir: dir, freeBytes: () => 10 ** 12 });
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal, daemon, uploads });
  const call = (op: string, args: Record<string, unknown>) => gateway.call(device.id, op, args);
  return { dir, serverData, devices, device, daemon, journal, gateway, takes, call };
}

async function put(t: ReturnType<typeof gatewayWith>, bytes: Buffer, id = ID, botId = "B1") {
  expect(await t.call("upload.begin", { uploadId: id, ...about(bytes, botId) })).toMatchObject({ ok: true });
  for (let at = 0; at < bytes.length; at += MAX_CHUNK_BYTES) {
    expect(await t.call("upload.chunk", { uploadId: id, offset: at, data: piece(bytes, at, at + MAX_CHUNK_BYTES) })).toMatchObject({ ok: true });
  }
}

describe("uploads through the gateway", () => {
  it("sends a picture-only message once under its key, its hash in the action print", async () => {
    const t = gatewayWith();
    const bytes = jpeg(MAX_CHUNK_BYTES + 500);
    expect(JSON.stringify({ uploadId: ID, offset: 0, data: piece(bytes, 0, MAX_CHUNK_BYTES) }).length).toBeLessThan(MAX_D_BYTES);
    await put(t, bytes);
    const send = { botId: "B1", text: "", key: "picture-key-01", uploads: [{ uploadId: ID, name: "photo.jpg" }] };
    expect(await t.call("chat.send", send)).toMatchObject({ ok: true, result: { state: "done" } });
    expect(await t.call("chat.send", send)).toMatchObject({ ok: true, result: { state: "done" } });
    expect(t.daemon.actions).toHaveLength(1);
    const [ref] = (t.daemon.actions[0]!.args as { uploads: Array<{ uploadId: string; name: string }> }).uploads;
    expect(ref!.name).toBe("photo.jpg");
    expect(readFileSync(join(t.serverData, "remote-uploads", ref!.uploadId))).toEqual(bytes);
    const base = { op: "chat.send" as const, botId: "B1", text: "" };
    expect(actionPrint({ ...base, uploads: [ref!] })).not.toBe(actionPrint({ ...base, uploads: [{ ...ref!, uploadId: "x".repeat(64) }] }));
    // Empty text without pictures is still refused.
    expect(await t.call("chat.send", { botId: "B1", text: "", key: "empty-key-001" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
  });

  it("does not keep a missing picture as the key's outcome", async () => {
    const t = gatewayWith();
    const send = { botId: "B1", text: "look", key: "missing-key-01", uploads: [{ uploadId: ID, name: "photo.jpg" }] };
    expect(await t.call("chat.send", send)).toMatchObject({ ok: false, error: { code: "upload_missing" } });
    expect(t.daemon.actions).toEqual([]);
    await put(t, jpeg(100));
    expect(await t.call("chat.send", send)).toMatchObject({ ok: true, result: { state: "done" } });
    expect(t.daemon.actions).toHaveLength(1);
  });

  it("checks scope and revocation at begin, at every piece and at the send", async () => {
    const scoped = gatewayWith({ bots: ["B1"], project: null });
    const bytes = jpeg(100);
    expect(await scoped.call("upload.begin", { uploadId: ID, ...about(bytes, "B2") })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await scoped.call("upload.begin", { uploadId: ID, ...about(bytes) })).toMatchObject({ ok: true });
    new DeviceStore(scoped.dir).revoke(scoped.device.id);
    expect(await scoped.call("upload.chunk", { uploadId: ID, offset: 0, data: piece(bytes, 0, 100) })).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(await scoped.call("chat.send", { botId: "B1", text: "", key: "revoked-key-01", uploads: [{ uploadId: ID, name: "a.jpg" }] })).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(scoped.daemon.actions).toEqual([]);
  });

  it("takes no piece from a device revoked while the bot list was being read", async () => {
    const t = gatewayWith();
    t.daemon.bots = async () => { new DeviceStore(t.dir).revoke(t.device.id); return t.daemon.bots_; };
    expect(await t.call("upload.begin", { uploadId: ID, ...about(jpeg(100)) })).toMatchObject({ ok: false, error: { code: "revoked" } });
  });

  it("takes no piece for a bot the device's scope lost while the bot list was being read, or since", async () => {
    const narrow = (t: ReturnType<typeof gatewayWith>) => {
      const narrowed = { ...t.devices.current(t.device.id)!, bots: ["B2"] };
      t.devices.current = () => narrowed;
    };
    const during = gatewayWith();
    during.daemon.bots = async () => { narrow(during); return during.daemon.bots_; };
    expect(await during.call("upload.begin", { uploadId: ID, ...about(jpeg(100)) })).toMatchObject({ ok: false, error: { code: "not_found" } });
    // A piece soon after begin goes by the bot list just read: the scope still counts.
    const since = gatewayWith();
    const bytes = jpeg(100);
    expect(await since.call("upload.begin", { uploadId: ID, ...about(bytes) })).toMatchObject({ ok: true });
    narrow(since);
    expect(await since.call("upload.chunk", { uploadId: ID, offset: 0, data: piece(bytes, 0, 100) })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("says features 3 only while botlingd takes pictures, and sends none to one that does not", async () => {
    const t = gatewayWith();
    t.takes.now = null;
    expect(t.gateway.features()).toBe(2);
    t.takes.now = true;
    expect(t.gateway.features()).toBe(3);
    await put(t, jpeg(100));
    // Not attached for a moment: what it last said holds.
    t.takes.now = null;
    expect(t.gateway.features()).toBe(3);
    // An older botlingd after all.
    t.takes.now = false;
    expect(t.gateway.features()).toBe(2);
    expect(await t.call("upload.begin", { uploadId: ID, ...about(jpeg(100)) })).toMatchObject({ ok: false, error: { code: "uploads_unsupported" } });
    expect(await t.call("chat.send", { botId: "B1", text: "x", key: "old-key-0001", uploads: [{ uploadId: ID, name: "a.jpg" }] })).toMatchObject({ ok: false, error: { code: "uploads_unsupported" } });
    expect(t.daemon.actions).toEqual([]);
  });
});

describe("an older botlingd (welcome without uploads)", () => {
  it("has a command it cannot take set aside, never sent, and the next one still goes", async () => {
    const server = new FakeServer();
    const events: FeLinkEvent[] = [];
    let epoch = 0;
    const link = await FeLink.open({
      storage: new MemoryFeStorage(), dial: server.dial, deviceId: "desktop", feVersion: "3.0.0", clock: new FakeClock(),
      newEpoch: () => (++epoch).toString(16).padStart(32, "0"),
      unsendable: (cmd, views) => cmd.type === "chat.react" && cmd.messageId === "m1" && views.uploads !== 1 ? "too old" : null,
    });
    links.push(link);
    link.on((event) => events.push(event));
    link.subscribe(BOT);
    link.start();
    await link.submit(BOT, react("m1"));
    await link.submit(BOT, react("m2"));
    await flush(60);
    expect(server.copies.map((body) => (body.cmd as { messageId?: string }).messageId)).toEqual(["m2"]);
    expect(link.views).toEqual({});
  });
});

describe("the agent's link and a botlingd without uploads", () => {
  const send = { op: "chat.send" as const, botId: "b1", text: "look", uploads: [{ uploadId: "upload-0001", name: "a.jpg" }] };
  const daemons: DaemonLink[] = [];
  afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.close(); });

  async function openDaemon(server: FakeServer) {
    const daemon = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: server.dial, token: () => undefined });
    daemons.push(daemon);
    daemon.start();
    await until(() => daemon.state() === "live", { what: "attached" });
    return daemon;
  }

  it("refuses pictures at once, and nothing is sent", async () => {
    const server = new FakeServer();
    const daemon = await openDaemon(server);
    expect(daemon.uploads()).toBe(false);
    expect(await daemon.act(send, () => undefined)).toMatchObject({ state: "failed", error: { code: "uploads_unsupported" } });
    expect(server.copies).toEqual([]);
  });

  it("does not send a waiting command again to an older botlingd that took its place", async () => {
    const server = new FakeServer();
    server.views = { uploads: 1 };
    server.dropReplies = 1;
    const daemon = await openDaemon(server);
    const outcome = daemon.act(send, () => undefined);
    await until(() => server.copies.length === 1, { what: "the first copy" });
    server.views = {};
    server.kill();
    expect(await outcome).toMatchObject({ state: "failed", error: { code: "uploads_unsupported" } });
    expect(server.copies).toHaveLength(1);
  }, 30_000);
});
