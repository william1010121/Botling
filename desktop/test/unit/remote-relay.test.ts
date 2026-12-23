// Remote v1's personal relay over real loopback WebSockets (relay/src, docs/remote-v1.md): the removed relay's wire kept
// (a3b968bbb^:relay/test/relay.test.ts), plus: a room opens only when listed, a revoked token stays out after the host
// reconnects, large frames within the limit pass and larger ones close, and the page is served with its CSP. Boundaries
// of the relay's own WebSocket server and wire: a token works only in its own room; hello first, one join; a half-open
// connection (it never answers pings) is dropped and its room freed; a client that does not read is dropped
// (backpressure); limits are per client behind a listed proxy and the forwarded header is ignored from anyone else;
// "host offline" costs no failed-join credit; binary frames close with 1003.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { request } from "node:http";
import type { Socket as TcpSocket } from "node:net";
import { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig, type RelayConfig } from "../../../relay/src/config";
import { roomOf } from "../../../relay/src/relay";
import { clientAddress, startRelay, type RelayServer } from "../../../relay/src/server";
import { acceptWebSocket } from "../../../relay/src/ws-server";
import { until } from "../helpers";
import { get as httpGet, type IncomingHttpHeaders } from "node:http";
import { gunzipSync } from "node:zlib";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

interface Client { ws: WebSocket; next(): Promise<Record<string, unknown>>; closed: Promise<{ code: number; reason: string }>; send(msg: unknown): void }

function connect(port: number): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<(m: Record<string, unknown>) => void> = [];
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(msg); else queue.push(msg);
    });
    const closed = new Promise<{ code: number; reason: string }>((done) => ws.addEventListener("close", (event) => done({ code: event.code, reason: event.reason })));
    ws.addEventListener("open", () => resolve({
      ws, closed, send: (msg) => ws.send(JSON.stringify(msg)),
      next: () => queue.length ? Promise.resolve(queue.shift()!) : new Promise((done) => waiters.push(done)),
    }));
    ws.addEventListener("error", () => reject(new Error("websocket error")));
  });
}

const servers: RelayServer[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.close(); });

async function relayWith(keys: string[], over: Partial<RelayConfig> = {}): Promise<RelayServer> {
  const server = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: keys.map(roomOf), ...over });
  servers.push(server);
  return server;
}

async function desk(port: number, key: string) {
  const client = await connect(port);
  client.send({ t: "desk", v: 1, key });
  const ready = await client.next();
  expect(ready).toEqual({ t: "ready", room: roomOf(key) });
  return { ...client, room: ready.room as string };
}

/** A WebSocket upgrade by hand (so the test sets the headers): the status, and the socket on a 101. */
function upgrade(port: number, headers: Record<string, string> = {}): Promise<{ status: number; socket: TcpSocket | null }> {
  return new Promise((resolve, reject) => {
    const req = request({ port, host: "127.0.0.1", path: "/ws", headers: {
      Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64"), ...headers,
    } });
    req.on("upgrade", (_res, socket) => resolve({ status: 101, socket: socket as TcpSocket }));
    req.on("response", (res) => { res.resume(); resolve({ status: res.statusCode ?? 0, socket: null }); });
    req.on("error", reject);
    req.end();
  });
}

/** A masked client frame (as a browser sends it). */
function clientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const body = Buffer.from(payload.map((byte, i) => byte ^ mask[i & 3]!));
  const head = payload.length < 126 ? Buffer.from([0x80 | opcode, 0x80 | payload.length]) : Buffer.from([0x80 | opcode, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([head, mask, body]);
}

/** Bytes a raw socket received (to find the relay's frames in). */
function collect(socket: TcpSocket): { bytes: () => Buffer; closed: Promise<void> } {
  let got = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => { got = Buffer.concat([got, chunk]); });
  const closed = new Promise<void>((done) => socket.on("close", () => done()));
  return { bytes: () => got, closed };
}

describe("remote v1 relay", () => {
  it("forwards d strings between a listed host and a device with an allowed token, and revokes at once", async () => {
    const key = randomBytes(32).toString("base64url");
    const relay = await relayWith([key]);
    const host = await desk(relay.port, key);
    const token = randomBytes(32).toString("base64url");
    host.send({ t: "allow", tokens: [{ h: sha(token) }] });
    const phone = await connect(relay.port);
    phone.send({ t: "join", v: 1, room: host.room, token });
    const joined = await phone.next();
    expect(joined.t).toBe("joined");
    expect(await host.next()).toEqual({ t: "open", peer: joined.peer, h: sha(token) });
    phone.send({ t: "d", d: "{\"t\":\"call\"}" });
    expect(await host.next()).toEqual({ t: "from", peer: joined.peer, d: "{\"t\":\"call\"}" });
    host.send({ t: "to", peer: joined.peer, d: "answer" });
    expect(await phone.next()).toEqual({ t: "d", d: "answer" });
    // Taken off the allow list: the open connection ends now.
    host.send({ t: "allow", tokens: [] });
    expect((await phone.closed).code).toBe(4403);
    expect(await host.next()).toEqual({ t: "close", peer: joined.peer });
  });

  it("refuses a room that is not listed", async () => {
    const listed = randomBytes(32).toString("base64url");
    const relay = await relayWith([listed]);
    const stranger = await connect(relay.port);
    stranger.send({ t: "desk", v: 1, key: randomBytes(32).toString("base64url") });
    expect(await stranger.next()).toEqual({ t: "error", code: "room_not_listed" });
    expect((await stranger.closed).code).toBe(4403);
    expect(relay.relay.stats().rooms).toBe(0);
  });

  it("keeps a revoked token out after the host reconnects (allow lists live only with the host connection)", async () => {
    const key = randomBytes(32).toString("base64url");
    const relay = await relayWith([key]);
    const token = randomBytes(32).toString("base64url");
    const first = await desk(relay.port, key);
    first.send({ t: "allow", tokens: [{ h: sha(token) }] });
    const phone = await connect(relay.port);
    phone.send({ t: "join", v: 1, room: first.room, token });
    expect((await phone.next()).t).toBe("joined");
    // The host reconnects (a second copy takes the room): the old room's devices are closed, and the new connection
    // starts with an empty allow list until it sends its own, which no longer has the revoked token.
    const second = await desk(relay.port, key);
    expect((await first.closed).code).toBe(4401);
    expect((await phone.closed).code).toBe(4404);
    second.send({ t: "allow", tokens: [] });
    const again = await connect(relay.port);
    again.send({ t: "join", v: 1, room: second.room, token });
    expect(await again.next()).toEqual({ t: "error", code: "denied" });
    expect((await again.closed).code).toBe(4403);
  });

  it("says the host is offline, never denied, until the host's first allow list (a page deletes on denied)", async () => {
    const key = randomBytes(32).toString("base64url");
    const relay = await relayWith([key], { failedJoinsPerMinute: 1 });
    const token = randomBytes(32).toString("base64url");
    const join = async (room: string) => {
      const phone = await connect(relay.port);
      phone.send({ t: "join", v: 1, room, token });
      return (await phone.next()) as { t: string; code?: string };
    };
    // A relay just redeployed, or a host just reconnected: the room is there, the list is not (and no join is charged).
    for (const round of [1, 2]) {
      const host = await desk(relay.port, key);
      for (let i = 0; i < 2; i++) expect(await join(host.room), `${round}`).toEqual({ t: "error", code: "desk_offline" });
      host.send({ t: "allow", tokens: [{ h: sha(token) }] });
      host.send({ t: "ping" });
      expect(await host.next()).toEqual({ t: "pong" });
      expect((await join(host.room)).t).toBe("joined");
    }
  });

  it("passes a frame near the size limit and closes one over it", async () => {
    const key = randomBytes(32).toString("base64url");
    const relay = await relayWith([key], { maxFrameBytes: 256 * 1024 });
    const host = await desk(relay.port, key);
    const token = randomBytes(32).toString("base64url");
    host.send({ t: "allow", tokens: [{ h: sha(token) }] });
    const phone = await connect(relay.port);
    phone.send({ t: "join", v: 1, room: host.room, token });
    const joined = await phone.next();
    await host.next();
    const big = "語".repeat(80_000); // 240 000 bytes of UTF-8: under the limit with the envelope
    host.send({ t: "to", peer: joined.peer, d: big });
    expect(((await phone.next()).d as string).length).toBe(big.length);
    host.send({ t: "to", peer: joined.peer, d: "x".repeat(300 * 1024) });
    expect((await host.closed).code).toBe(1009);
  });

  it("serves only the page's files, with a strict CSP; /healthz answers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-page-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>Botling</title>");
    writeFileSync(join(dir, "secret.txt"), "no");
    const relay = await relayWith([], { staticDir: dir });
    const base = `http://127.0.0.1:${relay.port}`;
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect((await fetch(`${base}/secret.txt`)).status).toBe(404);
    expect((await fetch(`${base}/../secret.txt`)).status).toBe(404);
    expect((await fetch(`${base}/index.html`, { method: "POST" })).status).toBe(405);
    expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ ok: true });
  });

  it("serves the chart frame under its own sandboxed policy, framed only by the page; the page may frame only its own origin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-page-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>Botling</title>");
    writeFileSync(join(dir, "card.html"), "<!doctype html><title>card</title>");
    const relay = await relayWith([], { staticDir: dir });
    const base = `http://127.0.0.1:${relay.port}`;
    const page = await fetch(`${base}/`);
    const pagePolicy = page.headers.get("content-security-policy")!;
    expect(pagePolicy).toContain("frame-src 'self'");
    expect(pagePolicy).toContain("frame-ancestors 'none'");
    expect(pagePolicy).not.toContain("unsafe-inline");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    const card = await fetch(`${base}/card.html`);
    expect(card.status).toBe(200);
    expect(await card.text()).toBe("<!doctype html><title>card</title>");
    const policy = card.headers.get("content-security-policy")!.split(";").map((part) => part.trim());
    // An opaque origin wherever it is opened (no storage of the page's origin, no device token), nothing fetched.
    expect(policy).toContain("sandbox allow-scripts");
    expect(policy.join(";")).not.toContain("allow-same-origin");
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'self'");
    expect(policy.filter((part) => /^(connect|frame|child|worker)-src/.test(part))).toEqual([]);
    expect(card.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });

  it("lets the page files be kept but asked about: 304 when unchanged, gzip when taken, the policy on both; sw.js served", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-page-"));
    writeFileSync(join(dir, "app.js"), "const words = 1;\n".repeat(200));
    writeFileSync(join(dir, "sw.js"), "// worker");
    writeFileSync(join(dir, "card.html"), "<!doctype html><title>card</title>");
    const relay = await relayWith([], { staticDir: dir });
    const get = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      httpGet({ host: "127.0.0.1", port: relay.port, path, headers }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (part: Buffer) => parts.push(part));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts) }));
      }).on("error", reject);
    });
    const plain = await get("/app.js");
    expect(plain.headers["cache-control"]).toBe("no-cache");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    const zipped = await get("/app.js", { "accept-encoding": "gzip, br" });
    expect(zipped.headers["content-encoding"]).toBe("gzip");
    expect(zipped.body.length).toBeLessThan(plain.body.length / 5);
    expect(gunzipSync(zipped.body).equals(plain.body)).toBe(true);
    expect((await get("/app.js", { "accept-encoding": "gzip;q=0" })).headers["content-encoding"]).toBeUndefined();
    const again = await get("/app.js", { "if-none-match": plain.headers.etag!, "accept-encoding": "gzip" });
    expect([again.status, again.body.length]).toEqual([304, 0]);
    const card = await get("/card.html");
    const kept = await get("/card.html", { "if-none-match": card.headers.etag! });
    expect(kept.status).toBe(304);
    expect(kept.headers["content-security-policy"]).toContain("sandbox allow-scripts");
    writeFileSync(join(dir, "app.js"), "const words = 2;\n");
    const changed = await get("/app.js", { "if-none-match": plain.headers.etag! });
    expect([changed.status, changed.body.toString()]).toEqual([200, "const words = 2;\n"]);
    expect((await get("/sw.js")).headers["content-type"]).toContain("text/javascript");
    expect((await get("/healthz")).headers["cache-control"]).toBe("no-store");
  });

  it("serves the PDF preview's character maps and fonts by name, and nothing else in or above those folders", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-page-"));
    for (const folder of ["cmaps", "standard_fonts"]) mkdirSync(join(dir, folder));
    for (const name of ["cmaps/UniCNS-UCS2-H.bcmap", "standard_fonts/FoxitSerif.pfb", "cmaps/LICENSE", "secret.bcmap"]) writeFileSync(join(dir, name), name);
    const relay = await relayWith([], { staticDir: dir });
    // Sent as written: `fetch` would fold `..` away before the relay saw it.
    const status = (path: string) => new Promise<number>((resolve, reject) => {
      httpGet({ host: "127.0.0.1", port: relay.port, path }, (res) => { res.resume(); resolve(res.statusCode!); }).on("error", reject);
    });
    expect(await status("/cmaps/UniCNS-UCS2-H.bcmap")).toBe(200);
    expect(await status("/standard_fonts/FoxitSerif.pfb")).toBe(200);
    for (const path of ["/cmaps/LICENSE", "/secret.bcmap", "/cmaps/../secret.bcmap", "/cmaps/%2e%2e/secret.bcmap"]) expect(await status(path), path).toBe(404);
  });

  it("starts closed: loopback, no rooms; flags are checked", () => {
    const config = loadConfig([], {});
    expect(config.host).toBe("127.0.0.1");
    expect(config.rooms).toEqual([]);
    expect(() => loadConfig(["--rooms", "short"], {})).toThrow(/room id/);
    expect(loadConfig(["--port", "0", "--rooms", roomOf(randomBytes(32).toString("base64url"))], {}).rooms).toHaveLength(1);
    expect(config.trustedProxies).toEqual([]);
    // Proxies are literal addresses: "1" (the old on/off switch), names and ranges are refused, not read as "trust all".
    for (const bad of ["1", "true", "proxy.local", "10.0.0.0/8"]) expect(() => loadConfig(["--trust-proxy", bad], {}), bad).toThrow(/IP addresses/);
    expect(loadConfig([], { RELAY_TRUST_PROXY: "127.0.0.1, ::1" }).trustedProxies).toEqual(["127.0.0.1", "::1"]);
    // A connection is pinged (and has time to answer) before it can count as silent.
    expect(loadConfig(["--ping-seconds", "10", "--idle-seconds", "20"], {})).toMatchObject({ pingSeconds: 10, idleTimeoutSeconds: 20 });
    expect(() => loadConfig(["--ping-seconds", "30", "--idle-seconds", "40"], {})).toThrow(/twice/);
    expect(() => loadConfig(["--ping-seconds", "30", "--idle-seconds", "30"], {})).toThrow(/twice/);
  });
});

describe("remote v1 relay boundaries", () => {
  it("lets a token into its own room only", async () => {
    const keyA = randomBytes(32).toString("base64url");
    const keyB = randomBytes(32).toString("base64url");
    const relay = await relayWith([keyA, keyB]);
    const hostA = await desk(relay.port, keyA);
    const hostB = await desk(relay.port, keyB);
    const tokenA = randomBytes(32).toString("base64url");
    hostA.send({ t: "allow", tokens: [{ h: sha(tokenA) }] });
    hostB.send({ t: "allow", tokens: [{ h: sha(randomBytes(32).toString("base64url")) }] });
    const phone = await connect(relay.port);
    phone.send({ t: "join", v: 1, room: hostB.room, token: tokenA });
    expect(await phone.next()).toEqual({ t: "error", code: "denied" });
    expect((await phone.closed).code).toBe(4403);
    const right = await connect(relay.port);
    right.send({ t: "join", v: 1, room: hostA.room, token: tokenA });
    expect((await right.next()).t).toBe("joined");
  });

  it("wants the hello first and one join; frames to a device that left come back as close", async () => {
    const key = randomBytes(32).toString("base64url");
    const relay = await relayWith([key]);
    const host = await desk(relay.port, key);
    const token = randomBytes(32).toString("base64url");
    host.send({ t: "allow", tokens: [{ h: sha(token) }] });
    const early = await connect(relay.port);
    early.send({ t: "d", d: "before join" });
    expect((await early.closed).code).toBe(4400);
    const phone = await connect(relay.port);
    phone.send({ t: "join", v: 1, room: host.room, token });
    const joined = await phone.next();
    await host.next();
    phone.send({ t: "join", v: 1, room: host.room, token });
    expect((await phone.closed).code).toBe(4400);
    expect(await host.next()).toEqual({ t: "close", peer: joined.peer });
    // A late or repeated answer for that device: the host is told it is gone, nothing reaches anyone else.
    host.send({ t: "to", peer: joined.peer, d: "late" });
    host.send({ t: "to", peer: joined.peer, d: "late" });
    expect(await host.next()).toEqual({ t: "close", peer: joined.peer });
    expect(await host.next()).toEqual({ t: "close", peer: joined.peer });
    // A second hello on the host connection is not a message it knows.
    host.send({ t: "desk", v: 1, key });
    expect((await host.closed).code).toBe(4400);
  });

  it("drops a half-open connection (no answer to pings) and frees its room", async () => {
    const key = randomBytes(32).toString("base64url");
    const relay = await relayWith([key], { pingSeconds: 0.1, idleTimeoutSeconds: 0.5 });
    const { socket } = await upgrade(relay.port);
    // A host that says its hello and then goes silent (a NAT that dropped it, a sleeping laptop): it reads, never answers.
    const raw = collect(socket!);
    socket!.write(clientFrame(0x1, Buffer.from(JSON.stringify({ t: "desk", v: 1, key }))));
    await until(() => relay.relay.stats().rooms === 1, { timeout: 3_000, what: "room open" });
    await raw.closed;
    expect(raw.bytes().includes(Buffer.from([0x89, 0x00]))).toBe(true); // it was pinged
    expect(relay.relay.stats()).toEqual({ connections: 0, rooms: 0, peers: 0 });
    // A live one that answers pings (a WebSocket client does on its own) stays.
    const live = await desk(relay.port, key);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(relay.relay.stats().rooms).toBe(1);
    live.send({ t: "ping" });
    expect(await live.next()).toEqual({ t: "pong" });
  });

  it("closes a binary frame with 1003", async () => {
    const relay = await relayWith([]);
    const { socket } = await upgrade(relay.port);
    const raw = collect(socket!);
    socket!.write(clientFrame(0x2, Buffer.from([1, 2, 3])));
    await raw.closed;
    const bytes = raw.bytes();
    expect(bytes[0]).toBe(0x88);
    expect(bytes.readUInt16BE(2)).toBe(1003);
  });

  it("drops a connection that does not read once too much waits for it (backpressure)", () => {
    // The socket's other end never reads: no write ever completes, everything written stays in its buffer.
    const socket = new Duplex({ read() {}, write() {} });
    let closed = 0;
    let conn!: { send(text: string): void };
    const accepted = acceptWebSocket({ headers: { upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64") } },
      socket, Buffer.alloc(0), { maxMessage: 1 << 20, pingMs: 60_000, idleMs: 120_000, maxBuffered: 64 * 1024 },
      (c) => { conn = c; return { message: () => undefined, closed: () => { closed++; } }; });
    expect(accepted).toBe(true);
    conn.send("x".repeat(40 * 1024));
    expect([closed, socket.destroyed]).toEqual([0, false]);
    conn.send("x".repeat(40 * 1024));
    expect([closed, socket.destroyed]).toEqual([1, true]);
    conn.send("more");
    expect(closed).toBe(1);
  });

  it("counts limits per client behind a listed proxy, and reads the forwarded header from nobody else", async () => {
    const listed = await relayWith([], { connectsPerMinute: 2, trustedProxies: ["127.0.0.1"] });
    const via = (ip: string) => upgrade(listed.port, { "X-Forwarded-For": ip });
    expect((await via("203.0.113.1")).status).toBe(101);
    expect((await via("203.0.113.1")).status).toBe(101);
    expect((await via("203.0.113.1")).status).toBe(429);
    // Another client behind the same proxy is not held back by the first.
    expect((await via("203.0.113.2")).status).toBe(101);
    // A client that writes its own header in front: the proxy's appended entry (the right-most) counts.
    expect((await via("198.51.100.9, 203.0.113.1")).status).toBe(429);
    const plain = await relayWith([], { connectsPerMinute: 2 });
    const spoof = (ip: string) => upgrade(plain.port, { "X-Forwarded-For": ip });
    expect((await spoof("203.0.113.1")).status).toBe(101);
    expect((await spoof("203.0.113.2")).status).toBe(101);
    expect((await spoof("203.0.113.3")).status).toBe(429); // all three are 127.0.0.1 to it
    const req = (remote: string, xff?: string) => ({ headers: xff === undefined ? {} : { "x-forwarded-for": xff }, socket: { remoteAddress: remote } }) as never;
    expect(clientAddress(req("::ffff:10.0.0.5", "203.0.113.7"), ["10.0.0.5"])).toBe("203.0.113.7");
    expect(clientAddress(req("10.0.0.5", "203.0.113.7, 10.0.0.4, 10.0.0.5"), ["10.0.0.4", "10.0.0.5"])).toBe("203.0.113.7");
    expect(clientAddress(req("10.0.0.6", "203.0.113.7"), ["10.0.0.5"])).toBe("10.0.0.6");
    expect(clientAddress(req("10.0.0.5"), ["10.0.0.5"])).toBe("10.0.0.5");
  });

  it("does not spend failed-join credit on a host that is offline", async () => {
    const key = randomBytes(32).toString("base64url");
    const relay = await relayWith([key], { failedJoinsPerMinute: 2 });
    for (let i = 0; i < 4; i++) {
      const phone = await connect(relay.port);
      phone.send({ t: "join", v: 1, room: roomOf(key), token: randomBytes(32).toString("base64url") });
      expect(await phone.next()).toEqual({ t: "error", code: "desk_offline" });
      expect((await phone.closed).code).toBe(4404);
    }
    const host = await desk(relay.port, key);
    host.send({ t: "allow", tokens: [] });
    for (const expected of [4403, 4403, 4429]) {
      const phone = await connect(relay.port);
      phone.send({ t: "join", v: 1, room: host.room, token: randomBytes(32).toString("base64url") });
      expect((await phone.closed).code).toBe(expected);
    }
  });
});
