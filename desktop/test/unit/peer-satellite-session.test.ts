// R06 (design P, docs/remote-server-ssh.md "Satellite mode and the `peer` role"): satellite mode, `peer.token` and peer
// sessions, tested through the hello entry of the real socket session (CS-12) with a real `Satellite` on a temp data
// folder (real `satellite.json`, real `peer.token`, written by `setUpSatellite`).
//
// - a satellite admits `hello { as: "peer" }` only with `peer.token`, never `botlingd.token`, and only from the primary
//   its satellite.json names; a peer hello with an outbox or another stream is refused;
// - an open peer session is narrow: no `cmd`, `admin`, `history`, `content.find`, non-`peer` `req` or other stream;
//   its `peer` requests reach the dispatcher, which checks primary and token again on every request (CS-02);
// - a primary refuses every peer hello and every `peer` command; a satellite takes no window and no `cmd`.
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { ContractError, PEER_FOLDERS_BYTES, type Command, type PeerWelcome } from "../../src/contract";
import { decodeFrame, FRAME_LIMIT, FrameSplitter, packFrame, peerStreamId, type Message, type MessageOf, type SessionKind } from "../../src/protocol";
import { Botlingd } from "../../src/server/botlingd";
import { PeerDispatcher, peerCleanLine, type PeerHandlerTable } from "../../src/server/peer/dispatch";
import { peerTokenPath, readPeerToken, readSatelliteConfig, readSetupInput, satelliteConfigPath, SatelliteConfig, SatelliteConfigError, setUpSatellite } from "../../src/server/peer/config";
import { admitHello, Satellite, satelliteCoreOptions } from "../../src/server/peer/satellite";
import { Session, type SessionHost } from "../../src/server/session/session";
import { botlingdEnv, testRoot } from "../botlingd-harness";
import { desktop } from "../helpers";
import { foreign } from "../helpers/typed-fakes";
import { whenEmitted } from "../helpers/wait-d";

const LOCAL_TOKEN = "l".repeat(64);
const EPOCH = "0123456789abcdef0123456789abcdef";
const PRIMARY = "srv-11111111-2222-3333-4444-555555555555";
const OTHER_PRIMARY = "srv-99999999-2222-3333-4444-555555555555";
const BUNDLE = `4.0.0+${"a".repeat(64)}`;
const KEY = "b".repeat(64);
const LOCAL: SessionKind = { local: true };
const PEER: SessionKind = { local: false, peer: { primary: PRIMARY } };

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "peer-r06-"));
  temps.push(dir);
  return dir;
}

interface Folders { dataDir: string; outDir: string; work: string }

/** A satellite's data folder after one setup run for `primary`, and a bundle folder with its `version`. */
function setUp(primary = PRIMARY, version: string | null = BUNDLE): Folders {
  const dataDir = tempDir();
  const outDir = tempDir();
  // R08: an allowed folder may not lie inside the data folder, so the work folder is a folder of its own.
  const work = realpathSync(tempDir());
  setUpSatellite(dataDir, { version: 1, primary, folders: [{ id: "work", label: "work", path: work }] });
  if (version !== null) writeFileSync(join(outDir, "version"), `${version}\n`);
  return { dataDir, outDir, work };
}

class FakeSocket extends EventEmitter {
  destroyed = false;
  writableLength = 0;
  readonly writes: Uint8Array[] = [];
  write(bytes: Uint8Array): boolean { this.writes.push(bytes); this.emit("progress"); return true; }
  end(): void { /* the session closes itself */ }
  destroy(): void { this.destroyed = true; }
  /** The frames the session wrote, decoded as a front end of a session of `kind` reads them (the codec's own check). */
  frames(kind: SessionKind): Message[] {
    const splitter = new FrameSplitter();
    const out: Message[] = [];
    for (const chunk of this.writes) {
      const split = splitter.push(chunk);
      if (!split.ok) throw new Error(split.detail);
      for (const frame of split.frames) {
        const decoded = decodeFrame(frame, "server", kind);
        if (!decoded.ok) throw new Error(decoded.detail);
        out.push(decoded.message);
      }
    }
    return out;
  }
  until(ready: () => boolean, what: string): Promise<void> { return whenEmitted(this, "progress", ready, { what }); }
  /** Feeds a frame as sent, unchecked: the session's own decode is what is tested. */
  feed(message: object): void { this.emit("data", Buffer.from(packFrame(JSON.stringify(message)))); }
}

interface Seen { received: string[]; handled: Array<{ type: string; primary: string }> }

function open(satellite: Satellite | null, hello: object): { socket: FakeSocket; session: Session; seen: Seen } {
  const seen: Seen = { received: [], handled: [] };
  const socket = new FakeSocket();
  const host = foreign<SessionHost>({
    serverId: "satellite-1", serverName: "Linux box", startedAt: 0, minFeVersion: "3.0.0", token: () => LOCAL_TOKEN,
    hub: { attach: () => ({ close() {}, sub: async () => ({ ok: false, reason: "unknown stream" }), ack() {}, history: () => null }), reader: () => null },
    live: { subscribe: () => ({ close() {}, resync() {} }) },
    runtime: {
      receive: async (body: { cmd: { type: string } }) => { seen.received.push(body.cmd.type); socket.emit("progress"); return { status: "held" }; },
      legacy: { receive: async (body: { cmd: { type: string } }) => { seen.received.push(body.cmd.type); socket.emit("progress"); return { status: "held" }; } },
    },
    engine: { run: async (cmd: { type: string }) => { seen.received.push(cmd.type); socket.emit("progress"); return null; } },
    content: { handle: async () => { seen.received.push("content"); return { t: "content.found", req: "r1", ref: null }; } },
    admin: { handle: async () => { seen.received.push("admin"); return null; } },
    shell: { attach() {}, detach() {}, answer() {} },
    // A local origin has slots to continue; a peer session must not be given them (its welcome names no other stream).
    nextFor: () => ({ "bot:b1": 2 }), ensureBotStream: async () => false, log: () => undefined,
    // R15: a primary's satellite list; a peer session's welcome must not carry it (this server only).
    satelliteServers: () => [{ id: "s00000000000000a1", name: "other", state: "live", since: 1 }],
    satellite,
  });
  const session = new Session(socket as never, host, { helloTimeoutMs: 60_000, pingAfterMs: 60_000, deadAfterMs: 120_000 });
  socket.feed(hello);
  return { socket, session, seen };
}

const peerToken = (dataDir: string) => readFileSync(peerTokenPath(dataDir), "utf8").trim();
const peerHello = (token: string | undefined, extra: object = {}) => ({
  t: "hello", deviceId: PRIMARY, feVersion: "4.0.0", protocol: 1, originEpoch: EPOCH, cursors: {}, outbox: [],
  want: [peerStreamId(PRIMARY)], ...(token === undefined ? {} : { token }), as: "peer", ...extra,
});
const localHello = (deviceId: string, token: string) => ({ t: "hello", deviceId, feVersion: "4.0.0", protocol: 1, originEpoch: EPOCH, cursors: {}, outbox: [], want: [], token });
const slot = (origin: string) => ({ origin, originEpoch: EPOCH, target: "bot:b1", n: 1 });
const cmdBody = (origin: string) => ({ slot: slot(origin), floor: 1, inc: "inc-0000001", cmd: { type: "chat.send", botId: "b1", text: "hi" } });
const statusReq = (req = "r1") => ({ t: "req", req, cmd: { type: "peer.worker.status", keys: [KEY] } });

const byeOf = (socket: FakeSocket, kind: SessionKind) => socket.frames(kind).find((frame) => frame.t === "bye") as MessageOf<"bye"> | undefined;
const welcomeOf = (socket: FakeSocket, kind: SessionKind) => socket.frames(kind).find((frame) => frame.t === "welcome") as MessageOf<"welcome"> | undefined;
const resOf = (socket: FakeSocket, req: string) => socket.frames(PEER).find((frame) => frame.t === "res" && frame.req === req) as MessageOf<"res"> | undefined;
async function byeSent(socket: FakeSocket, kind: SessionKind, what: string): Promise<MessageOf<"bye">> {
  await socket.until(() => socket.frames(kind).some((frame) => frame.t === "bye"), what);
  return byeOf(socket, kind)!;
}

/** A status handler that records each call; answers every key `unknown`. */
function statusHandler(seen: Array<{ type: string; primary: string }>): PeerHandlerTable {
  return {
    "peer.worker.status": () => async (cmd, context) => {
      seen.push({ type: cmd.type, primary: context.primary });
      return { items: cmd.keys.map((key) => ({ key, state: "unknown" as const })) };
    },
  };
}

function satelliteOf(folders: Folders, handlers?: PeerHandlerTable): Satellite {
  return new Satellite({ dataDir: folders.dataDir, outDir: folders.outDir, log: () => undefined, ...(handlers ? { handlers } : {}) });
}

describe("R06: a satellite admits only its primary's peer hello with peer.token (CS-12, through the hello entry)", () => {
  it("a valid peer hello opens a peer session welcomed with welcome.peer (bundle, folders, what has a handler)", async () => {
    const folders = setUp();
    const { socket, session } = open(satelliteOf(folders), peerHello(peerToken(folders.dataDir)));
    await socket.until(() => welcomeOf(socket, PEER) !== undefined, "the peer welcome");
    const welcome = welcomeOf(socket, PEER)!;
    expect(welcome.peer).toEqual({
      bundle: BUNDLE,
      folders: [{ id: "work", label: "work", path: folders.work }],
      capabilities: { engines: [], contentRead: true, workerStart: 1, approvals: false },
    } satisfies PeerWelcome);
    expect(welcome.next).toEqual({});
    expect(welcome.servers.map((server) => server.id)).toEqual(["satellite-1"]);
    expect(byeOf(socket, PEER)).toBeUndefined();
    expect(session.isOpen).toBe(true);
    session.close();
  });

  it("the welcome declares content reads and approvals only when their handlers are in the table", async () => {
    const folders = setUp();
    const handlers: PeerHandlerTable = {
      "peer.content.read": () => async () => ({ data: "", size: 0 }),
      "peer.worker.approve": () => async () => ({ state: "unknown" as const }),
    };
    const { socket, session } = open(satelliteOf(folders, handlers), peerHello(peerToken(folders.dataDir)));
    await socket.until(() => welcomeOf(socket, PEER) !== undefined, "the peer welcome");
    expect(welcomeOf(socket, PEER)!.peer!.capabilities).toMatchObject({ contentRead: true, approvals: true });
    session.close();
  });

  const refusals: Array<{ name: string; hello: (folders: Folders) => object; reason: MessageOf<"bye">["reason"] }> = [
    { name: "no token", hello: () => peerHello(undefined), reason: "token" },
    { name: "a wrong token", hello: () => peerHello("c".repeat(64)), reason: "token" },
    { name: "botlingd.token with as:peer", hello: () => peerHello(LOCAL_TOKEN), reason: "token" },
    { name: "peer.token without as:peer", hello: (folders) => localHello("botlingd-cli", peerToken(folders.dataDir)), reason: "token" },
    { name: "peer.token from another primary's deviceId", hello: (folders) => peerHello(peerToken(folders.dataDir), { deviceId: OTHER_PRIMARY, want: [peerStreamId(OTHER_PRIMARY)] }), reason: "role" },
    { name: "a non-empty outbox", hello: (folders) => peerHello(peerToken(folders.dataDir), { outbox: [cmdBody(PRIMARY)] }), reason: "malformed" },
    { name: "another stream in want", hello: (folders) => peerHello(peerToken(folders.dataDir), { want: [peerStreamId(PRIMARY), "bot:b1"] }), reason: "malformed" },
    { name: "another stream in cursors", hello: (folders) => peerHello(peerToken(folders.dataDir), { cursors: { "bot:b1": { logId: "logAAAAAAAAA", seq: 3 } } }), reason: "malformed" },
  ];
  for (const { name, hello, reason } of refusals) {
    it(`refuses ${name} with bye{${reason}} and no welcome`, async () => {
      const folders = setUp();
      const { socket, session, seen } = open(satelliteOf(folders, statusHandler([])), hello(folders));
      const bye = await byeSent(socket, LOCAL, `bye for ${name}`);
      expect(bye.reason).toBe(reason);
      // F2 (R01 review): nothing of the hello (its want, cursors or outbox) is served before it is admitted.
      expect(socket.frames(LOCAL).map((frame) => frame.t)).toEqual(["bye"]);
      expect(session.isOpen).toBe(false);
      expect(seen.received).toEqual([]);
      session.close();
    });
  }

  it("refuses a peer.token another user could read (not 0600)", async () => {
    const folders = setUp();
    chmodSync(peerTokenPath(folders.dataDir), 0o644);
    const { socket } = open(satelliteOf(folders), peerHello(readFileSync(peerTokenPath(folders.dataDir), "utf8").trim()));
    expect((await byeSent(socket, LOCAL, "bye for a 0644 token")).reason).toBe("token");
  });

  it("refuses a peer hello once satellite.json is gone (read again at each hello)", async () => {
    const folders = setUp();
    const token = peerToken(folders.dataDir);
    rmSync(satelliteConfigPath(folders.dataDir));
    const { socket } = open(satelliteOf(folders), peerHello(token));
    expect((await byeSent(socket, LOCAL, "bye without satellite.json")).reason).toBe("role");
  });

  it("refuses a peer hello when the bundle has no version to declare", async () => {
    const folders = setUp(PRIMARY, null);
    const { socket } = open(satelliteOf(folders), peerHello(peerToken(folders.dataDir)));
    expect((await byeSent(socket, LOCAL, "bye without a bundle version")).reason).toBe("role");
  });

  it("an old peer.token stops opening links after setup runs again", async () => {
    const folders = setUp();
    const old = peerToken(folders.dataDir);
    setUpSatellite(folders.dataDir, JSON.parse(readFileSync(satelliteConfigPath(folders.dataDir), "utf8")));
    expect(peerToken(folders.dataDir)).not.toBe(old);
    const { socket } = open(satelliteOf(folders), peerHello(old));
    expect((await byeSent(socket, LOCAL, "bye for the old token")).reason).toBe("token");
  });

  it("a satellite has no window: the desktop window's hello is refused even with botlingd.token", async () => {
    const folders = setUp();
    const { socket } = open(satelliteOf(folders), localHello("desktop", LOCAL_TOKEN));
    expect((await byeSent(socket, LOCAL, "bye for the window")).reason).toBe("role");
  });

  it("a satellite takes the local CLI (botlingd.token) but no cmd from it: no bot, chat or satellite is changed", async () => {
    const folders = setUp();
    const { socket, session, seen } = open(satelliteOf(folders), localHello("botlingd-cli", LOCAL_TOKEN));
    await socket.until(() => welcomeOf(socket, LOCAL) !== undefined, "the local welcome");
    expect(welcomeOf(socket, LOCAL)!.peer).toBeUndefined();
    socket.feed({ t: "cmd", ...cmdBody("botlingd-cli") });
    expect((await byeSent(socket, LOCAL, "bye for a cmd on a satellite")).reason).toBe("role");
    expect(seen.received).toEqual([]);
    session.close();
  });
});

describe("R06: an open peer session is narrow", () => {
  async function openPeer(handlers?: PeerHandlerTable) {
    const folders = setUp();
    const opened = open(satelliteOf(folders, handlers), peerHello(peerToken(folders.dataDir)));
    await opened.socket.until(() => welcomeOf(opened.socket, PEER) !== undefined, "the peer welcome");
    return { ...opened, folders };
  }

  const narrow: Array<{ name: string; frame: object }> = [
    { name: "cmd", frame: { t: "cmd", ...cmdBody(PRIMARY) } },
    { name: "admin", frame: { t: "admin", req: "r1", op: { op: "plugins.list" } } },
    { name: "content.find", frame: { t: "content.find", req: "r1", botId: "b1", line: "l1", url: "file:///etc/passwd" } },
    { name: "history", frame: { t: "history", req: "r1", stream: peerStreamId(PRIMARY), before: "x1" } },
    { name: "a non-peer req", frame: { t: "req", req: "r1", cmd: { type: "chat.read", botId: "b1" } } },
    { name: "a satellites.list req", frame: { t: "req", req: "r1", cmd: { type: "satellites.list" } } },
    { name: "a sub to another stream", frame: { t: "sub", stream: "bot:b1", cursor: null } },
    { name: "a sub to another primary's peer stream", frame: { t: "sub", stream: peerStreamId(OTHER_PRIMARY), cursor: null } },
  ];
  for (const { name, frame } of narrow) {
    it(`refuses ${name} with bye{role}, nothing served`, async () => {
      const { socket, session, seen } = await openPeer();
      socket.feed(frame);
      expect((await byeSent(socket, PEER, `bye for ${name}`)).reason).toBe("role");
      expect(seen.received).toEqual([]);
      session.close();
    });
  }

  it("a peer command reaches the dispatcher; one without a handler is refused as not offered", async () => {
    const { socket, session, seen } = await openPeer();
    socket.feed(statusReq());
    await socket.until(() => resOf(socket, "r1") !== undefined, "the res");
    expect(resOf(socket, "r1")).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(seen.received).toEqual([]);
    session.close();
  });

  it("a peer command with a handler is answered, with the session's primary as context", async () => {
    const handled: Array<{ type: string; primary: string }> = [];
    const { socket, session } = await openPeer(statusHandler(handled));
    socket.feed(statusReq());
    await socket.until(() => resOf(socket, "r1") !== undefined, "the res");
    expect(resOf(socket, "r1")).toEqual({ t: "res", req: "r1", ok: true, result: { items: [{ key: KEY, state: "unknown" }] } });
    expect(handled).toEqual([{ type: "peer.worker.status", primary: PRIMARY }]);
    session.close();
  });

  it("after setup runs again (a new peer.token), the open link's requests are refused (CS-02: checked at each request)", async () => {
    const handled: Array<{ type: string; primary: string }> = [];
    const { socket, session, folders } = await openPeer(statusHandler(handled));
    setUpSatellite(folders.dataDir, JSON.parse(readFileSync(satelliteConfigPath(folders.dataDir), "utf8")));
    socket.feed(statusReq());
    await socket.until(() => resOf(socket, "r1") !== undefined, "the res");
    expect(resOf(socket, "r1")).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(handled).toEqual([]);
    session.close();
  });

  it("after setup for another primary, the open link's requests are refused", async () => {
    const handled: Array<{ type: string; primary: string }> = [];
    const { socket, session, folders } = await openPeer(statusHandler(handled));
    const token = peerToken(folders.dataDir);
    setUpSatellite(folders.dataDir, { version: 1, primary: OTHER_PRIMARY, folders: [] });
    // Same token as before, so only the primary check can refuse it.
    writeFileSync(peerTokenPath(folders.dataDir), token, { mode: 0o600 });
    socket.feed(statusReq());
    await socket.until(() => resOf(socket, "r1") !== undefined, "the res");
    expect(resOf(socket, "r1")).toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringContaining("another primary") } });
    expect(handled).toEqual([]);
    session.close();
  });

  it("with satellite.json gone, the open link's requests are refused", async () => {
    const handled: Array<{ type: string; primary: string }> = [];
    const { socket, session, folders } = await openPeer(statusHandler(handled));
    rmSync(satelliteConfigPath(folders.dataDir));
    socket.feed(statusReq());
    await socket.until(() => resOf(socket, "r1") !== undefined, "the res");
    expect(resOf(socket, "r1")).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(handled).toEqual([]);
    session.close();
  });
});

describe("R06: a primary refuses peers, and peer commands go nowhere else", () => {
  for (const [name, token] of [["peer-looking token", "c".repeat(64)], ["the local token", LOCAL_TOKEN]] as const) {
    it(`a primary refuses hello{as:"peer"} with ${name}`, async () => {
      const { socket, seen } = open(null, peerHello(token));
      expect((await byeSent(socket, LOCAL, "bye on a primary")).reason).toBe("role");
      expect(welcomeOf(socket, LOCAL)).toBeUndefined();
      expect(seen.received).toEqual([]);
    });
  }

  it("a peer command over a botlingd.token session is refused (bye{role}), on a satellite and on a primary", async () => {
    for (const satellite of [satelliteOf(setUp(), statusHandler([])), null]) {
      const { socket, session } = open(satellite, localHello("botlingd-cli", LOCAL_TOKEN));
      await socket.until(() => welcomeOf(socket, LOCAL) !== undefined, "the local welcome");
      socket.feed(statusReq());
      expect((await byeSent(socket, LOCAL, "bye for a peer req")).reason).toBe("role");
      session.close();
    }
  });

  it("F5: a peer command as a cmd is refused by its route, never handed to legacy.receive (past the codec)", async () => {
    const { socket, session, seen } = open(null, localHello("desktop", LOCAL_TOKEN));
    await socket.until(() => welcomeOf(socket, LOCAL) !== undefined, "the local welcome");
    const inner = foreign<{ commands: { cmd(body: object): Promise<void> } }>(session);
    await inner.commands.cmd({ slot: slot("desktop"), floor: 1, inc: "inc-0000001", cmd: { type: "peer.worker.status", keys: [KEY] } });
    expect((await byeSent(socket, LOCAL, "bye for a peer cmd")).reason).toBe("role");
    expect(seen.received).toEqual([]);
    session.close();
  });

  it("past the codec too: a local session's peer req is answered forbidden and never reaches a handler", async () => {
    const handled: Array<{ type: string; primary: string }> = [];
    const { socket, session } = open(satelliteOf(setUp(), statusHandler(handled)), localHello("botlingd-cli", LOCAL_TOKEN));
    await socket.until(() => welcomeOf(socket, LOCAL) !== undefined, "the local welcome");
    const inner = foreign<{ onMessage(message: object): void; commands: { peerReq(req: string, cmd: object): Promise<void> } }>(session);
    // As if the frame codec had let it through: the session's own req check refuses it.
    inner.onMessage(statusReq("r1"));
    // And below that, the peer request path itself refuses a session that is not a peer session.
    await inner.commands.peerReq("r2", statusReq("r2").cmd);
    await socket.until(() => socket.frames(LOCAL).filter((frame) => frame.t === "res").length === 2, "both answers");
    const answers = socket.frames(LOCAL).filter((frame) => frame.t === "res") as Array<MessageOf<"res">>;
    expect(answers.map((res) => [res.req, res.ok, res.ok ? null : res.error.code])).toEqual([["r1", false, "forbidden"], ["r2", false, "forbidden"]]);
    expect(handled).toEqual([]);
    session.close();
  });
});

describe("R06: the dispatcher", () => {
  const grant = (primary = PRIMARY, current = true) => ({ primary, tokenCurrent: () => current });
  const host = (primary: string | null = PRIMARY, logs: string[] = []) => ({
    dataDir: "/nowhere",
    config: () => (primary === null ? null : { version: 1 as const, primary, folders: [] }),
    log: (line: string) => { logs.push(line); },
  });
  const status: Command = { type: "peer.worker.status", keys: [KEY] };

  it("refuses a non-peer command even when asked directly", async () => {
    const dispatcher = new PeerDispatcher(host(), statusHandler([]));
    expect(await dispatcher.dispatch({ type: "chat.read", botId: "b1" } as never, grant())).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });

  it("refuses when the grant's token is no longer current, or the primary differs, or there is no configuration", async () => {
    const handled: Array<{ type: string; primary: string }> = [];
    const table = statusHandler(handled);
    expect(await new PeerDispatcher(host(), table).dispatch(status, grant(PRIMARY, false))).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await new PeerDispatcher(host(), table).dispatch(status, grant(OTHER_PRIMARY))).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await new PeerDispatcher(host(null), table).dispatch(status, grant())).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(handled).toEqual([]);
  });

  it("an answer outside the command's result schema is not sent", async () => {
    const dispatcher = new PeerDispatcher(host(), { "peer.worker.status": () => async () => ({ items: [{ key: "nope", state: "running" }] }) });
    expect(await dispatcher.dispatch(status, grant())).toMatchObject({ ok: false, error: { code: "internal" } });
  });

  it("F4: an approval's reason reaches its handler as one clean line (control characters escaped, capped)", async () => {
    const reasons: string[] = [];
    const dispatcher = new PeerDispatcher(host(), {
      "peer.worker.approve": () => async (cmd) => { reasons.push(cmd.reason ?? "(none)"); return { state: "applied" as const }; },
    });
    const approve = (reason?: string): Command => ({ type: "peer.worker.approve", key: KEY, approval: "a1", decision: "deny", ...(reason === undefined ? {} : { reason }) });
    expect(await dispatcher.dispatch(approve("no\n\u001b[31mred\u2028x\u0000"), grant())).toEqual({ ok: true, result: { state: "applied" } });
    await dispatcher.dispatch(approve("\n".repeat(2_000)), grant());
    await dispatcher.dispatch(approve(), grant());
    expect(reasons[0]).toBe("no\\u000a\\u001b[31mred\\u2028x\\u0000");
    expect(reasons[1]).toHaveLength(2_000);
    expect(reasons[1]!.endsWith("…")).toBe(true);
    expect(reasons[2]).toBe("(none)");
    expect(peerCleanLine("plain text")).toBe("plain text");
  });

  it("a handler's own error text stays in the log, as one clean line; a ContractError keeps its code", async () => {
    const logs: string[] = [];
    const failing = new PeerDispatcher(host(PRIMARY, logs), { "peer.worker.status": () => async () => { throw new Error("secret-ish detail /home/u/.ssh\nforged line"); } });
    const answer = await failing.dispatch(status, grant());
    expect(answer).toMatchObject({ ok: false, error: { code: "internal" } });
    expect(JSON.stringify(answer)).not.toContain(".ssh");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(".ssh\\u000aforged line");
    const refusing = new PeerDispatcher(host(), { "peer.worker.status": () => async () => { throw new ContractError("conflict", "busy"); } });
    expect(await refusing.dispatch(status, grant())).toEqual({ ok: false, error: { code: "conflict", message: "busy" } });
  });
});

describe("R06: satellite.json and peer.token on disk", () => {
  it("each setup run writes satellite.json and a new 0600 peer.token, and returns no token", () => {
    const dataDir = tempDir();
    const config = { version: 1, primary: PRIMARY, folders: [] };
    const written = setUpSatellite(dataDir, config);
    expect(JSON.stringify(written)).not.toContain(peerToken(dataDir));
    const first = peerToken(dataDir);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(peerTokenPath(dataDir)).mode & 0o777).toBe(0o600);
    expect(statSync(satelliteConfigPath(dataDir)).mode & 0o777).toBe(0o600);
    setUpSatellite(dataDir, config);
    expect(peerToken(dataDir)).not.toBe(first);
    expect(readSatelliteConfig(dataDir)).toEqual(config);
  });

  it("an invalid configuration is refused before anything is written", () => {
    const dataDir = tempDir();
    expect(() => setUpSatellite(dataDir, { version: 1, primary: "bad primary id!", folders: [] })).toThrow(SatelliteConfigError);
    expect(readPeerToken(dataDir)).toBeNull();
    expect(readSatelliteConfig(dataDir)).toBeNull();
  });

  it("peer.token is refused as a symlink, a FIFO (without blocking), a folder, or not the minted form", () => {
    const dataDir = tempDir();
    const file = peerTokenPath(dataDir);
    const real = join(dataDir, "elsewhere");
    writeFileSync(real, "d".repeat(64), { mode: 0o600 });
    symlinkSync(real, file);
    expect(readPeerToken(dataDir)).toBeNull();
    rmSync(file);
    expect(spawnSync("mkfifo", [file]).status).toBe(0);
    expect(readPeerToken(dataDir)).toBeNull();
    rmSync(file);
    mkdirSync(file);
    expect(readPeerToken(dataDir)).toBeNull();
    rmSync(file, { recursive: true });
    writeFileSync(file, "not a token", { mode: 0o600 });
    expect(readPeerToken(dataDir)).toBeNull();
    writeFileSync(file, `${"e".repeat(64)}\n`, { mode: 0o600 });
    expect(readPeerToken(dataDir)).toBe("e".repeat(64));
  });

  it("satellite.json: missing is a primary; broken, a symlink or a FIFO throws (no fallback to a primary)", () => {
    const dataDir = tempDir();
    expect(readSatelliteConfig(dataDir)).toBeNull();
    const file = satelliteConfigPath(dataDir);
    writeFileSync(file, "{", { mode: 0o600 });
    expect(() => readSatelliteConfig(dataDir)).toThrow(SatelliteConfigError);
    writeFileSync(file, JSON.stringify({ version: 1, primary: PRIMARY, folders: [], extra: true }), { mode: 0o600 });
    expect(() => readSatelliteConfig(dataDir)).toThrow(SatelliteConfigError);
    rmSync(file);
    const real = join(dataDir, "real.json");
    writeFileSync(real, JSON.stringify({ version: 1, primary: PRIMARY, folders: [] }));
    symlinkSync(real, file);
    expect(() => readSatelliteConfig(dataDir)).toThrow(SatelliteConfigError);
    rmSync(file);
    expect(spawnSync("mkfifo", [file]).status).toBe(0);
    expect(() => readSatelliteConfig(dataDir)).toThrow(SatelliteConfigError);
    rmSync(file);
    mkdirSync(file);
    expect(() => readSatelliteConfig(dataDir)).toThrow(SatelliteConfigError);
  });

  it("satellite mode turns off the routine clock and quiet-run reminders; a primary keeps them", () => {
    expect(satelliteCoreOptions(true)).toEqual({ routineTickMs: 0, watchMs: 0 });
    expect(satelliteCoreOptions(false)).toEqual({});
  });

  it("botlingd does not start on a broken satellite.json (it never runs as a primary instead)", async () => {
    const dataDir = tempDir();
    writeFileSync(satelliteConfigPath(dataDir), "{ broken", { mode: 0o600 });
    const lines: string[] = [];
    await expect(Botlingd.start({ env: { BOTLING_SERVER_DATA_DIR: dataDir }, outDir: tempDir(), log: (line) => { lines.push(line); }, memory: false, compaction: false }))
      .rejects.toBeInstanceOf(SatelliteConfigError);
    expect(lines.some((line) => line.startsWith("started:"))).toBe(false);
  });
});

describe("R06: the hello check itself", () => {
  it("botlingd.token never opens a peer link, even if peer.token held the same value", () => {
    const config = { version: 1 as const, primary: PRIMARY, folders: [] };
    const gate = { config: () => config, peerToken: () => LOCAL_TOKEN, welcome: () => ({ bundle: BUNDLE, folders: [], capabilities: { engines: [], contentRead: false, workerStart: 1, approvals: false } }) };
    const hello = foreign<MessageOf<"hello">>(peerHello(LOCAL_TOKEN));
    expect(admitHello(hello, LOCAL_TOKEN, gate)).toMatchObject({ ok: false, refusal: { reason: "token" } });
    expect(admitHello(hello, "f".repeat(64), gate)).toMatchObject({ ok: true, kind: PEER });
  });
});

/** Says `hello` on the socket at `path` and returns the first frame botlingd answers, decoded as a session of `kind` reads it. */
function firstAnswer(path: string, hello: object, kind: SessionKind): Promise<Message> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const splitter = new FrameSplitter();
    socket.once("error", reject);
    socket.once("connect", () => socket.write(packFrame(JSON.stringify(hello))));
    socket.on("data", (chunk: Buffer) => {
      const split = splitter.push(chunk);
      if (!split.ok) { reject(new Error(split.detail)); return; }
      const frame = split.frames[0];
      if (frame === undefined) return;
      socket.destroy();
      const decoded = decodeFrame(frame, "server", kind);
      if (decoded.ok) resolve(decoded.message); else reject(new Error(decoded.detail));
    });
  });
}

describe("R06: botlingd started in satellite mode (in process, real socket)", () => {
  const roots: string[] = [];
  const daemons: Botlingd[] = [];
  afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** The built out/ (each entry linked) plus the installer's `version` file, as a satellite's install has it. */
  function bundleDir(root: string): string {
    const outDir = join(root, "out");
    mkdirSync(outDir);
    for (const name of readdirSync(join(desktop, "out"))) symlinkSync(join(desktop, "out", name), join(outDir, name));
    writeFileSync(join(outDir, "version"), `${BUNDLE}\n`);
    return outDir;
  }

  async function startDaemon(satellite: boolean): Promise<{ daemon: Botlingd; dataDir: string }> {
    const root = testRoot("satellite-r06");
    roots.push(root);
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (satellite) setUpSatellite(dataDir, { version: 1, primary: PRIMARY, folders: [] });
    const daemon = await Botlingd.start({ env: botlingdEnv(dataDir), outDir: bundleDir(root), log: () => undefined, lockWaitMs: 0, memory: false, compaction: false });
    daemons.push(daemon);
    return { daemon, dataDir };
  }
  const clocks = (daemon: Botlingd) => foreign<{ coreWatch: { routineClock: unknown; watchClock: unknown } }>(daemon.core).coreWatch;

  it("admits its primary's peer hello with welcome.peer, refuses the window, and runs no routine or watch clock", async () => {
    const { daemon, dataDir } = await startDaemon(true);
    expect(clocks(daemon).routineClock).toBeNull();
    expect(clocks(daemon).watchClock).toBeNull();
    const welcome = await firstAnswer(daemon.paths.socket, peerHello(peerToken(dataDir)), PEER);
    expect(welcome).toMatchObject({ t: "welcome", peer: { bundle: BUNDLE, folders: [] } });
    // R10 review: botlingd attaches the satellite's workers once server.db is open, so the welcome declares Claude.
    expect((welcome as { peer: { capabilities: { engines: Array<{ engine: string }> } } }).peer.capabilities.engines.map((row) => row.engine)).toEqual(["claude"]);
    const window = await firstAnswer(daemon.paths.socket, localHello("desktop", daemon.token), LOCAL);
    expect(window).toMatchObject({ t: "bye", reason: "role" });
  });

  it("a primary keeps its clocks and refuses the same peer hello", async () => {
    const { daemon } = await startDaemon(false);
    expect(clocks(daemon).routineClock).not.toBeNull();
    expect(clocks(daemon).watchClock).not.toBeNull();
    const answer = await firstAnswer(daemon.paths.socket, peerHello("c".repeat(64)), LOCAL);
    expect(answer).toMatchObject({ t: "bye", reason: "role" });
  });
});

describe("R06 review: no chaining, the largest welcome, setup's stdin", () => {
  it("a local session on a satellite is refused satellites.list (a read served as a req); on a primary it reaches the engine", async () => {
    for (const satellite of [satelliteOf(setUp()), null]) {
      const { socket, session, seen } = open(satellite, localHello("botlingd-cli", LOCAL_TOKEN));
      await socket.until(() => welcomeOf(socket, LOCAL) !== undefined, "the local welcome");
      socket.feed({ t: "req", req: "r1", cmd: { type: "satellites.list" } });
      await socket.until(() => socket.frames(LOCAL).some((frame) => frame.t === "res"), "the res");
      const res = socket.frames(LOCAL).find((frame) => frame.t === "res") as MessageOf<"res">;
      if (satellite) {
        expect(res).toMatchObject({ ok: false, error: { code: "forbidden" } });
        expect(seen.received).toEqual([]);
      } else {
        expect(res).toMatchObject({ ok: true });
        expect(seen.received).toEqual(["satellites.list"]);
      }
      session.close();
    }
  });

  /** 64 folders whose JSON is exactly `bytes` long, paths padded with control characters (six JSON bytes each). */
  function foldersOf(dataDir: string, bytes: number): Array<{ id: string; label: string; path: string }> {
    const folders = Array.from({ length: 64 }, (_, index) => ({ id: `f${index}`, label: `l${index}`, path: `${dataDir}/` }));
    const size = () => Buffer.byteLength(JSON.stringify(folders));
    const room = bytes - size();
    const escaped = Math.floor(room / 6);
    folders.forEach((folder, index) => {
      folder.path += "\u0001".repeat(Math.floor(escaped / 64) + (index < escaped % 64 ? 1 : 0));
    });
    folders[0]!.path += "a".repeat(room % 6);
    expect(size()).toBe(bytes);
    return folders;
  }

  it("CS-10: the largest folder list satellite.json takes is welcomed in one frame; one byte more is refused by setup", async () => {
    const folders = setUp();
    const largest = foldersOf(folders.dataDir, PEER_FOLDERS_BYTES);
    // R08: setup checks each folder on this machine (an existing real path outside the data folder), which these padded
    // paths are not; setUp() made peer.token with a real folder, and the largest list is written as satellite.json
    // directly (the file a setup would write, read by the satellite at start).
    writeFileSync(satelliteConfigPath(folders.dataDir), `${JSON.stringify({ version: 1, primary: PRIMARY, folders: largest }, null, 2)}\n`);
    const { socket, session } = open(satelliteOf(folders), peerHello(peerToken(folders.dataDir)));
    await socket.until(() => welcomeOf(socket, PEER) !== undefined, "the largest peer welcome");
    expect(welcomeOf(socket, PEER)!.peer!.folders).toEqual(largest);
    const welcomeBytes = Buffer.byteLength(JSON.stringify(welcomeOf(socket, PEER)));
    expect(welcomeBytes).toBeGreaterThan(PEER_FOLDERS_BYTES);
    expect(welcomeBytes).toBeLessThanOrEqual(FRAME_LIMIT);
    session.close();

    const before = readFileSync(satelliteConfigPath(folders.dataDir), "utf8");
    const tokenBefore = peerToken(folders.dataDir);
    expect(() => setUpSatellite(folders.dataDir, { version: 1, primary: PRIMARY, folders: foldersOf(folders.dataDir, PEER_FOLDERS_BYTES + 1) }))
      .toThrow(SatelliteConfigError);
    expect(readFileSync(satelliteConfigPath(folders.dataDir), "utf8")).toBe(before);
    expect(peerToken(folders.dataDir)).toBe(tokenBefore);
    // A satellite.json written past setup with a list over the cap is broken, not half-read (no welcome could carry it).
    writeFileSync(satelliteConfigPath(folders.dataDir), JSON.stringify({ version: 1, primary: PRIMARY, folders: foldersOf(folders.dataDir, PEER_FOLDERS_BYTES + 1) }));
    expect(() => readSatelliteConfig(folders.dataDir)).toThrow(SatelliteConfigError);

    // R17: each folder's `root` stays in satellite.json and is not sent, so the cap counts the list without it.
    const rooted = (list: typeof largest) => list.map((folder, index) => ({ ...folder, root: { dev: "1", ino: String(index + 1) } }));
    expect(SatelliteConfig.safeParse({ version: 1, primary: PRIMARY, folders: rooted(largest) }).success).toBe(true);
    expect(SatelliteConfig.safeParse({ version: 1, primary: PRIMARY, folders: rooted(foldersOf(folders.dataDir, PEER_FOLDERS_BYTES + 1)) }).success).toBe(false);
  });

  async function* chunks(parts: Array<Uint8Array | string>, pulled: { n: number }) {
    for (const part of parts) { pulled.n += 1; yield part; }
  }

  it("setup's stdin: JSON split across chunks (inside a UTF-8 character) is read whole", async () => {
    const text = Buffer.from(JSON.stringify({ version: 1, primary: PRIMARY, folders: [{ id: "w", label: "w", path: "/home/ü" }] }));
    const cut = text.indexOf(Buffer.from("ü")) + 1;
    expect(await readSetupInput(chunks([text.subarray(0, cut), text.subarray(cut)], { n: 0 })))
      .toEqual({ version: 1, primary: PRIMARY, folders: [{ id: "w", label: "w", path: "/home/ü" }] });
  });

  it("setup's stdin: over the cap stops reading and refuses; not JSON refuses without echoing it", async () => {
    const pulled = { n: 0 };
    await expect(readSetupInput(chunks(["{", "x".repeat(10), "y".repeat(10), "z"], pulled), 16)).rejects.toThrow(SatelliteConfigError);
    expect(pulled.n).toBe(3);
    expect(await readSetupInput(chunks(["{}"], { n: 0 }), 2)).toEqual({});
    const secret = "not-json-secret-text";
    const refused = await readSetupInput(chunks([secret], { n: 0 })).catch((error: Error) => error);
    expect(refused).toBeInstanceOf(SatelliteConfigError);
    expect((refused as Error).message).not.toContain(secret);
  });
});
