// Remote v1's personal relay over real loopback WebSockets (relay/src, docs/remote-v1.md): the removed relay's wire kept
// (a3b968bbb^:relay/test/relay.test.ts), plus: a room opens only when listed, a revoked token stays out after the host
// reconnects, large frames within the limit pass and larger ones close, and the page is served with its CSP.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig, type RelayConfig } from "../../../relay/src/config";
import { roomOf } from "../../../relay/src/relay";
import { startRelay, type RelayServer } from "../../../relay/src/server";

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

  it("starts closed: loopback, no rooms; flags are checked", () => {
    const config = loadConfig([], {});
    expect(config.host).toBe("127.0.0.1");
    expect(config.rooms).toEqual([]);
    expect(() => loadConfig(["--rooms", "short"], {})).toThrow(/room id/);
    expect(loadConfig(["--port", "0", "--rooms", roomOf(randomBytes(32).toString("base64url"))], {}).rooms).toHaveLength(1);
  });
});
