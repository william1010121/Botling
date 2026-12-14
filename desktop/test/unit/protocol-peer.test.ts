// The peer link of design P (docs/remote-server-ssh.md "Protocol additions"): a peer session (the primary on a satellite)
// may send only hello / ping / bye / req and sub / unsub / ack on its own `peer:` stream, and is sent only welcome / batch /
// reset / res / res.part / ping / bye; it gets no shell.*, admin or content.find/open/file, and no `localOnly` row even
// over the local socket. Its `req` carries only `peer`-scope commands; no other session sends one or names a `peer:` stream.
import { describe, expect, it } from "vitest";
import {
  Command, CommandTypeEnum, PEER_COMMAND_BYTES, PEER_COMMAND_TYPES, PEER_READ_MAX_BYTES, PEER_STATUS_MAX, PeerApproveResult, PeerCapabilities,
  PeerReadResult, PeerStartResult, PeerStatusResult, PeerWelcome,
} from "../../src/contract";
import {
  COMMAND_SCOPES, FRAME_LIMIT, MESSAGES, ROLE_TABLE, ResAssembler, StreamId, decodeFrame, encodeFrame, encodeResFrames, isPeerStream, peerRefusal,
  peerStreamId, roleRefusal, type Message, type MessageOf, type Sender, type SessionKind,
} from "../../src/protocol";
import { COMMAND_ROUTES } from "../../src/server/intents";

const primary = "mac-primary-1";
const own = peerStreamId(primary);
const other = peerStreamId("another-mac");
const bot = "6A0B0000-0000-4000-8000-000000000002";
const botStream = `bot:${bot}`;
const epoch = "0123456789abcdef0123456789abcdef";
const logA = "logAAAAAAAAA";
const key = "ab".repeat(32);
const token = "t".repeat(32);
/** The satellite's session with the primary: over the forwarded local socket, but a peer. */
const peerLocal: SessionKind = { local: true, peer: { primary } };
const peerRemote: SessionKind = { local: false, peer: { primary } };
const windowLocal: SessionKind = { local: true };
const json = (value: unknown) => JSON.stringify(value);

const start = {
  type: "peer.worker.start", key, folder: "api", engine: "claude", model: "claude-opus-5-5", effort: "high", bypassPermissions: false, name: "Fix the build",
  instructions: "Run the tests and fix what fails.", botId: "bot-1", bot: "Botling", task: "task-1", run: 1,
} as const;
const peerCommands: Record<string, Record<string, unknown>> = {
  "peer.worker.start": start,
  "peer.worker.send": { type: "peer.worker.send", key: "cd".repeat(32), worker: "w-1", run: 2, message: "Also update the docs." },
  "peer.worker.cancel": { type: "peer.worker.cancel", key },
  "peer.worker.status": { type: "peer.worker.status", keys: [key] },
  "peer.worker.approve": { type: "peer.worker.approve", key, approval: "worker:task-1:1:toolu_01", decision: "deny", reason: "not now" },
  "peer.content.read": { type: "peer.content.read", folder: "api", path: "src/main.ts", offset: 0, length: 4_096 },
};
const capabilities = { engines: [{ engine: "claude", found: true, signedIn: true }, { engine: "codex", found: true, signedIn: false }], contentRead: true, workerStart: 1, approvals: true };
const folders = [{ id: "api", label: "api", path: "/home/me/src/api" }, { id: "web-2", label: "web_2", path: "/home/me/src/web" }];
const peerWelcome = { bundle: `4.1.0+${"c".repeat(64)}`, folders, capabilities };
const peerHello = { t: "hello", deviceId: primary, feVersion: "4.1.0", protocol: 1, originEpoch: epoch, cursors: { [own]: { logId: logA, seq: 3 } }, outbox: [], want: [own], token, as: "peer" };
const welcome = { t: "welcome", serverId: "linux-box", protocol: { min: 1, max: 1 }, minFeVersion: "4.1.0", rosterDigest: null, servers: [], next: {}, views: {} };
const req = (cmd: Record<string, unknown>, id = "r1") => ({ t: "req", req: id, cmd });
const cmdBody = (cmd: Record<string, unknown>, target = botStream) => ({ slot: { origin: "desktop", originEpoch: epoch, target, n: 1 }, floor: 1, inc: logA, cmd });
const chatSend = { type: "chat.send", botId: bot, text: "x" };

function decoded(frame: unknown, sender: Sender, session: SessionKind) {
  return decodeFrame(json(frame), sender, session);
}
function refusedFor(frame: unknown, sender: Sender, session: SessionKind) {
  const result = decoded(frame, sender, session);
  if (result.ok) throw new Error(`accepted: ${json(frame).slice(0, 200)}`);
  return result;
}
function accepted(frame: unknown, sender: Sender, session: SessionKind): Message {
  const result = decoded(frame, sender, session);
  if (!result.ok) throw new Error(result.detail);
  const encoded = encodeFrame(result.message, sender, session);
  if (!encoded.ok) throw new Error(encoded.detail);
  return result.message;
}

describe("peer role table", () => {
  it("lets exactly the listed messages travel on a peer link, each way", () => {
    const fromPrimary = Object.keys(ROLE_TABLE).filter((type) => roleRefusal(type, "fe", peerLocal) === null).sort();
    expect(fromPrimary).toEqual(["ack", "bye", "hello", "ping", "req", "sub", "unsub"]);
    const fromSatellite = Object.keys(ROLE_TABLE).filter((type) => roleRefusal(type, "server", peerLocal) === null).sort();
    expect(fromSatellite).toEqual(["batch", "bye", "ping", "res", "res.part", "reset", "welcome"]);
  });

  it("has no row that is both peer and localOnly", () => {
    for (const [type, row] of Object.entries(ROLE_TABLE)) expect(row.peer && row.localOnly === true, type).toBe(false);
  });

  it.each([peerLocal, peerRemote])("refuses every non-peer row, localOnly ones included, on a peer session (%#)", (session) => {
    for (const type of Object.keys(ROLE_TABLE)) {
      if (ROLE_TABLE[type]!.peer) continue;
      for (const sender of ["fe", "server"] as const) expect(roleRefusal(type, sender, session), `${type} from ${sender}`).not.toBeNull();
    }
  });

  it("ends a peer session that sends cmd, cancel, admin, history, live.resync or content.find/open, or is sent snap, shell.* or content.file", () => {
    const content = `sha256:${"ab".repeat(32)}`;
    const frames: [unknown, Sender][] = [
      [{ t: "cmd", ...cmdBody(chatSend, own) }, "fe"],
      [{ t: "cancel", slot: cmdBody(chatSend, own).slot }, "fe"],
      [{ t: "admin", req: "a1", op: { op: "plugins.list" } }, "fe"],
      [{ t: "history", req: "h1", stream: own, before: "m1" }, "fe"],
      [{ t: "live.resync", stream: own }, "fe"],
      [{ t: "content.find", req: "c0", botId: bot, line: "m2", url: "file:///x" }, "fe"],
      [{ t: "content.open", req: "c1", owner: "s", id: content, variant: "original", entry: { stream: botStream, seq: 1 } }, "fe"],
      [{ t: "content.file", req: "c1", id: content, path: "/x", type: "text/plain", pin: "copy", sig: { size: 1, mtimeNs: "1", ino: "1" } }, "server"],
      [{ t: "snap", stream: own, logId: logA, seq: 1, hash: "a".repeat(64), view: {} }, "server"],
      [{ t: "shell.screenshot", req: "s1" }, "server"],
      [{ t: "shell.open", req: "s6", sealed: "c2VhbGVk" }, "server"],
    ];
    for (const [frame, sender] of frames) {
      const refusal = refusedFor(frame, sender, peerLocal);
      expect(refusal.reason, json(frame)).toBe("role");
      expect(refusal.bye).toMatchObject({ t: "bye", reason: "role" });
      expect(encodeFrame(frame as Message, sender, peerLocal).ok, json(frame)).toBe(false);
    }
  });
});

describe("peer stream", () => {
  it("is a stream id the pattern accepts, and only under the peer prefix", () => {
    expect(StreamId.safeParse(own).success).toBe(true);
    expect(isPeerStream(own)).toBe(true);
    expect(isPeerStream(botStream)).toBe(false);
    expect(StreamId.safeParse("peers:x").success).toBe(false);
  });

  it("lets a peer session sub, ack and unsub only its own stream", () => {
    for (const frame of [{ t: "sub", stream: own, cursor: null }, { t: "ack", stream: own, cursor: { logId: logA, seq: 4 } }, { t: "unsub", stream: own }]) {
      accepted(frame, "fe", peerLocal);
      for (const stream of [other, botStream, `srv:${primary}`]) expect(refusedFor({ ...frame, stream }, "fe", peerLocal).reason, stream).toBe("role");
    }
  });

  it("sends a peer session entries of its own stream only", () => {
    const reset = { t: "reset", stream: own, logId: logA, retired: [{ logId: "logBBBBBBBBB", keptSeq: 2 }], reason: "rewind" };
    accepted(reset, "server", peerLocal);
    expect(refusedFor({ ...reset, stream: other }, "server", peerLocal).reason).toBe("role");
    expect(refusedFor({ ...reset, stream: botStream }, "server", peerLocal).reason).toBe("role");
  });

  it("keeps peer streams off every other session", () => {
    expect(refusedFor({ t: "sub", stream: own, cursor: null }, "fe", windowLocal).reason).toBe("role");
    expect(refusedFor({ t: "ack", stream: own, cursor: { logId: logA, seq: 1 } }, "fe", { local: false }).reason).toBe("role");
    expect(refusedFor({ t: "cmd", ...cmdBody(chatSend, own) }, "fe", windowLocal).reason).toBe("role");
    expect(refusedFor({ ...welcome, next: { [own]: 1 } }, "server", windowLocal).reason).toBe("role");
    accepted({ t: "sub", stream: botStream, cursor: null }, "fe", windowLocal);
  });
});

describe("peer hello and welcome", () => {
  it("accepts a peer hello that names only its own stream and sends no commands", () => {
    const message = accepted(peerHello, "fe", windowLocal) as MessageOf<"hello">;
    expect(message.as).toBe("peer");
    accepted(peerHello, "fe", peerLocal);
  });

  it("refuses a peer hello that wants another stream, carries cursors of one, or has an outbox", () => {
    for (const frame of [
      { ...peerHello, want: [own, other] },
      { ...peerHello, want: [botStream] },
      { ...peerHello, cursors: { [botStream]: { logId: logA, seq: 1 } } },
      { ...peerHello, outbox: [cmdBody(chatSend)] },
    ]) expect(refusedFor(frame, "fe", windowLocal).reason, json(frame).slice(0, 120)).toBe("malformed");
  });

  it("refuses a peer stream or a peer command in a window hello", () => {
    const { as: _as, ...windowHello } = peerHello;
    expect(refusedFor({ ...windowHello, deviceId: "desktop" }, "fe", windowLocal).reason).toBe("malformed");
    expect(refusedFor({ ...windowHello, want: [botStream], cursors: { [own]: { logId: logA, seq: 1 } } }, "fe", windowLocal).reason).toBe("malformed");
    expect(refusedFor({ ...windowHello, want: [botStream], cursors: {}, outbox: [cmdBody(peerCommands["peer.worker.cancel"]!)] }, "fe", windowLocal).reason).toBe("role");
    // A window command queued for a peer stream (the codec's peerRefusal skips a hello's own fields; the schema refuses it).
    expect(refusedFor({ ...windowHello, want: [botStream], cursors: {}, outbox: [cmdBody(chatSend, own)] }, "fe", windowLocal).reason).toBe("malformed");
    accepted({ ...windowHello, want: [botStream], cursors: {}, outbox: [cmdBody(chatSend)] }, "fe", windowLocal);
  });

  it("on a peer link says hello only as that peer", () => {
    const { as: _as, ...plain } = peerHello;
    expect(refusedFor({ ...plain, want: [], cursors: {} }, "fe", peerLocal).reason).toBe("role");
    expect(refusedFor({ ...peerHello, deviceId: "another-mac", want: [other], cursors: {} }, "fe", peerLocal).reason).toBe("role");
  });

  it("welcomes a peer with welcome.peer and nobody else", () => {
    const message = accepted({ ...welcome, peer: peerWelcome }, "server", peerLocal) as MessageOf<"welcome">;
    expect(message.peer?.folders.map((folder) => folder.id)).toEqual(["api", "web-2"]);
    expect(refusedFor(welcome, "server", peerLocal).reason).toBe("role");
    expect(refusedFor({ ...welcome, peer: peerWelcome }, "server", windowLocal).reason).toBe("role");
    accepted(welcome, "server", windowLocal);
  });

  it("checks the bundle, folders and capabilities", () => {
    expect(PeerWelcome.safeParse(peerWelcome).success).toBe(true);
    const bad = [
      { ...peerWelcome, bundle: "4.1.0" },
      { ...peerWelcome, bundle: `4.1.0+${"C".repeat(64)}` },
      { ...peerWelcome, folders: [folders[0], folders[0]] },
      { ...peerWelcome, folders: [{ ...folders[0], id: ".." }] },
      { ...peerWelcome, folders: [{ ...folders[0], label: "my api" }] },
      { ...peerWelcome, folders: [{ ...folders[0], path: "src/api" }] },
      { ...peerWelcome, folders: [{ ...folders[0], path: "/a\u0000b" }] },
      { ...peerWelcome, capabilities: { ...capabilities, engines: [capabilities.engines[0], capabilities.engines[0]] } },
      { ...peerWelcome, capabilities: { ...capabilities, engines: [{ engine: "gpt", found: true, signedIn: true }] } },
      { bundle: peerWelcome.bundle, capabilities },
    ];
    for (const value of bad) expect(PeerWelcome.safeParse(value).success, json(value).slice(0, 160)).toBe(false);
    expect(PeerCapabilities.safeParse(capabilities).success).toBe(true);
  });
});

describe("peer commands", () => {
  it("are contract commands of scope peer with route peer, exactly the doc's list", () => {
    expect([...PEER_COMMAND_TYPES].sort()).toEqual(Object.keys(peerCommands).sort());
    const byScope = Object.entries(COMMAND_SCOPES).filter(([, scope]) => scope === "peer").map(([type]) => type).sort();
    expect(byScope).toEqual(Object.keys(peerCommands).sort());
    for (const type of byScope) expect(COMMAND_ROUTES[type as keyof typeof COMMAND_ROUTES]).toEqual({ kind: "peer" });
    for (const cmd of Object.values(peerCommands)) expect(Command.safeParse(cmd).success, String(cmd.type)).toBe(true);
    expect(Command.safeParse({ type: "content.read", folder: "api", path: "a", offset: 0, length: 1 }).success).toBe(false);
    expect(Command.safeParse({ type: "peer.worker.ack", worker: "w-1", run: 1, seq: 1 }).success).toBe(false);
  });

  it("accepts each only from a peer session (CS-12)", () => {
    for (const cmd of Object.values(peerCommands)) {
      accepted(req(cmd), "fe", peerLocal);
      accepted(req(cmd), "fe", peerRemote);
      expect(refusedFor(req(cmd), "fe", windowLocal).reason, String(cmd.type)).toBe("role");
      expect(refusedFor(req(cmd), "fe", { local: false }).reason, String(cmd.type)).toBe("role");
      expect(refusedFor({ t: "cmd", ...cmdBody(cmd) }, "fe", windowLocal).reason, String(cmd.type)).toBe("role");
    }
  });

  it("refuses every other command asked on a peer link (CS-12)", () => {
    for (const cmd of [{ type: "routines.list", botId: bot }, chatSend, { type: "settings.get" }, { type: "plugins.list" }]) {
      expect(refusedFor(req(cmd), "fe", peerLocal).reason, cmd.type).toBe("role");
      accepted(req(cmd), "fe", windowLocal);
    }
  });

  it("is never grantable to a plugin", () => {
    for (const type of PEER_COMMAND_TYPES) expect(CommandTypeEnum.safeParse(type).success, type).toBe(false);
    const grant = { type: "plugin.grant", plugin: "botling.note", codeHash: "sha256:abc", tier: "request", reads: [], requests: ["chat.send"] };
    expect(Command.safeParse(grant).success).toBe(true);
    for (const type of PEER_COMMAND_TYPES) expect(Command.safeParse({ ...grant, requests: ["chat.send", type] }).success, type).toBe(false);
  });

  it("reads prototype names as unknown commands (CS-01)", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(refusedFor(req({ type: name }), "fe", peerLocal).reason).toBe("malformed");
      expect(Object.hasOwn(COMMAND_SCOPES, name)).toBe(false);
    }
  });

  it("checks the bodies", () => {
    const status = peerCommands["peer.worker.status"]!;
    const approve = peerCommands["peer.worker.approve"]!;
    const bad: Record<string, unknown>[] = [
      { ...start, key: "AB".repeat(32) },
      { ...start, key: "ab".repeat(31) },
      { ...start, folder: "." },
      { ...start, folder: ".." },
      { ...start, folder: "a/b" },
      { ...start, folder: "x".repeat(65) },
      { ...start, engine: "gpt" },
      { ...start, effort: "huge" },
      { ...start, bypassPermissions: undefined },
      { ...start, bypassPermissions: "yes" },
      { ...start, bot: "two\nlines" },
      { ...start, bot: "bell\u0007" },
      { ...start, name: "line\u2028sep" },
      { ...start, task: "task 1" },
      { ...start, run: 0 },
      { ...start, instructions: "" },
      { ...start, extra: true },
      { ...peerCommands["peer.worker.send"], key: undefined },
      { ...peerCommands["peer.worker.send"], worker: "w 1" },
      { type: "peer.worker.cancel", key, worker: "w-1" },
      { type: "peer.worker.cancel", worker: "w-1", run: 1 },
      { ...status, workers: ["w-1"] },
      { type: "peer.worker.status", keys: [] },
      { type: "peer.worker.status", keys: Array.from({ length: PEER_STATUS_MAX + 1 }, () => key) },
      { ...approve, decision: "always" },
      { ...approve, approval: "a b" },
      { ...approve, reason: "x".repeat(2_001) },
    ];
    for (const cmd of bad) expect(Command.safeParse(cmd).success, json(cmd).slice(0, 120)).toBe(false);
    expect(Command.safeParse({ type: "peer.worker.status", keys: Array.from({ length: PEER_STATUS_MAX }, () => key) }).success).toBe(true);
    const { model: _model, effort: _effort, ...minimal } = start;
    expect(Command.safeParse(minimal).success).toBe(true);
    expect(Command.safeParse({ ...start, bypassPermissions: true }).success).toBe(true);
  });

  it("reads content only by a relative path inside the folder, at most 256 KiB at a time", () => {
    const read = peerCommands["peer.content.read"]!;
    for (const path of ["../etc/passwd", "/etc/passwd", "a/../../b", "a//b", "./a", "a/.", "a/", "a\u0000b", "é".repeat(2_049)]) {
      expect(Command.safeParse({ ...read, path }).success, path.slice(0, 40)).toBe(false);
    }
    for (const path of ["a", "src/main.ts", ".env", "a..b/c", "é".repeat(2_048)]) expect(Command.safeParse({ ...read, path }).success, path.slice(0, 40)).toBe(true);
    expect(Command.safeParse({ ...read, length: PEER_READ_MAX_BYTES }).success).toBe(true);
    expect(Command.safeParse({ ...read, length: PEER_READ_MAX_BYTES + 1 }).success).toBe(false);
    expect(Command.safeParse({ ...read, length: 0 }).success).toBe(false);
    expect(Command.safeParse({ ...read, offset: -1 }).success).toBe(false);
  });

  it("fits the largest legal start and send into one frame, and refuses one byte more (CS-10)", () => {
    expect(PEER_COMMAND_BYTES + 4 * 1024).toBeLessThanOrEqual(FRAME_LIMIT);
    const longReq = "r".repeat(64);
    const bytes = (value: unknown) => new TextEncoder().encode(json(value)).length;
    for (const [base, field] of [[start, "instructions"], [peerCommands["peer.worker.send"]!, "message"]] as const) {
      for (const unit of ["\u0001", "語", "\n"]) {
        // Fill with the most-expanding unit, then pad with ASCII to exactly the cap.
        const empty = bytes({ ...base, [field]: "" });
        const unitBytes = bytes(unit) - 2;
        const count = Math.floor((PEER_COMMAND_BYTES - empty) / unitBytes);
        const text = unit.repeat(count) + "a".repeat(PEER_COMMAND_BYTES - empty - count * unitBytes);
        const cmd = { ...base, [field]: text };
        expect(bytes(cmd)).toBe(PEER_COMMAND_BYTES);
        expect(accepted(req(cmd, longReq), "fe", peerLocal)).toEqual(req(cmd, longReq));
        const over = { ...base, [field]: `${text}a` };
        expect(Command.safeParse(over).success).toBe(false);
        expect(encodeFrame(req(over, longReq) as Message, "fe", peerLocal)).toMatchObject({ ok: false, reason: "malformed" });
      }
    }
  });
});

describe("peer answers", () => {
  it("splits the base64 answer of the largest peer.content.read into res.parts and joins it back (CS-10)", () => {
    const bytes = new Uint8Array(PEER_READ_MAX_BYTES);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 131 + 7) & 0xff;
    const result = { data: Buffer.from(bytes).toString("base64"), size: 10 * PEER_READ_MAX_BYTES };
    expect(PeerReadResult.safeParse(result).success).toBe(true);
    const res: MessageOf<"res"> = { t: "res", req: "r".repeat(64), ok: true, result };
    const frames = encodeResFrames(res, "server", peerLocal);
    if (!frames.ok) throw new Error(frames.detail);
    expect(frames.texts.length).toBeGreaterThan(1);
    const assembler = new ResAssembler();
    let joined: MessageOf<"res"> | null = null;
    for (const text of frames.texts) {
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(FRAME_LIMIT);
      const part = decodeFrame(text, "server", peerLocal);
      if (!part.ok) throw new Error(part.detail);
      expect(part.message.t).toBe("res.part");
      const pushed = assembler.push(part.message as MessageOf<"res.part">, peerLocal);
      if (!pushed.ok) throw new Error(pushed.detail);
      joined = pushed.message ?? joined;
    }
    if (!joined || !joined.ok) throw new Error("no joined answer");
    const parsed = PeerReadResult.parse(joined.result);
    expect(Buffer.from(parsed.data, "base64").equals(Buffer.from(bytes))).toBe(true);
  });

  it("refuses a peer.content.read answer over 256 KiB or not base64", () => {
    expect(PeerReadResult.safeParse({ data: Buffer.alloc(PEER_READ_MAX_BYTES + 1).toString("base64"), size: 1 }).success).toBe(false);
    expect(PeerReadResult.safeParse({ data: Buffer.alloc(PEER_READ_MAX_BYTES + 2).toString("base64"), size: 1 }).success).toBe(false);
    expect(PeerReadResult.safeParse({ data: "abc", size: 1 }).success).toBe(false);
    expect(PeerReadResult.safeParse({ data: "ab$=", size: 1 }).success).toBe(false);
    expect(PeerReadResult.safeParse({ data: "", size: 0 }).success).toBe(true);
  });

  it("checks the worker answers", () => {
    expect(PeerStartResult.safeParse({ worker: "w-1", created: false }).success).toBe(true);
    expect(PeerStartResult.safeParse({ worker: "w-1" }).success).toBe(false);
    expect(PeerApproveResult.safeParse({ state: "unknown" }).success).toBe(true);
    const items = [
      { key, state: "unknown" },
      { key, worker: "w-1", run: 1, state: "running" },
      { key, worker: "w-2", run: 2, state: "ended", outcome: "done" },
      { key, worker: "w-3", run: 1, state: "interrupted" },
    ];
    expect(PeerStatusResult.safeParse({ items }).success).toBe(true);
    for (const item of [{ state: "unknown" }, { key, worker: "w-2", run: 2, state: "ended" }, { key, state: "running", run: 1 }, { key, worker: "w-1", run: 1, state: "paused" }]) {
      expect(PeerStatusResult.safeParse({ items: [item] }).success, json(item)).toBe(false);
    }
  });
});

describe("peerRefusal", () => {
  it("is part of every decode and encode, so a role check alone does not let a peer message through", () => {
    const sub = { t: "sub", stream: other, cursor: null } as Message;
    expect(roleRefusal("sub", "fe", peerLocal)).toBeNull();
    expect(peerRefusal(sub, peerLocal)).not.toBeNull();
    expect(encodeFrame(sub, "fe", peerLocal)).toMatchObject({ ok: false, reason: "role" });
    expect(Object.keys(MESSAGES)).not.toContain("peer");
  });
});
