// Remote v1: the host agent runs from the repo's build while botlingd runs from the installed app, so the two can be
// different builds. On 2026-12-16 an installed botlingd wrote `bot.updated` entries with fields the agent's build had
// removed (`workflow`, `graphicModeBlocked: "planning"`); the agent's strict entry check refused the whole batch, ended
// the session, reconnected from the same cursor and got the same batch again, once a second, so every bot list read
// failed ("botlingd is not connected" / "the session ended").
// Checked here on a fake botlingd over the DaemonLink's own dial: a batch whose only problem is a contract event body
// this build does not know is taken (acked, no bye, no second hello) and the bot list still reads; a batch with a bad
// protocol entry (a command outcome, which the link does read) or a broken envelope still ends the session. Each guard
// of the tolerant check (cover, stream, logId, a body repeating its kind, an extra envelope field) is tried on a batch
// that also carries an unknown body field, so the strict check alone refuses it and only that guard keeps it out; and
// the same tolerated batch twice writes its log line once.
import { afterEach, describe, expect, it } from "vitest";
import { MemoryFeStorage, type Dial, type SocketHandlers } from "../../src/fe-link";
import { decodeWireFrame, GENESIS_HASH } from "../../src/protocol";
import { DaemonLink } from "../../src/remote/daemon-port";
import { until } from "../helpers";

const SERVER = "srv1";
const SRV = `srv:${SERVER}`;
const LOG = "logAAAAAAAA";
const SNAP_HASH = "a".repeat(64);
const hashOf = (n: number) => n.toString(16).padStart(64, "0");

type Frame = Record<string, unknown> & { t: string };

/** A contract event body this build knows (turn.finished), plus whatever `extra` adds. */
function finished(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { botId: "b1", turnId: "t1", messageId: "m1", status: "done", text: "hi", ...extra };
}

/** Entries 2…, after a snap at seq 1, of `kind` and `body` each. */
function batch(entries: Array<{ kind: string; body: Record<string, unknown> }>, seqShift = 0): Frame {
  return {
    t: "batch", stream: SRV, logId: LOG, from: 2, to: 1 + entries.length, prevHash: SNAP_HASH, more: false,
    entries: entries.map((entry, index) => ({
      stream: SRV, logId: LOG, seq: 2 + index + (index === entries.length - 1 ? seqShift : 0), hlc: { ms: 1, c: index }, kind: entry.kind, body: entry.body, hash: hashOf(index + 1),
    })),
  };
}

/** A fake botlingd for one DaemonLink: welcome, a snap then `afterSnap` on the srv stream, `res` to reads. */
function fakeServer(afterSnap: Frame | Frame[], answer: Record<string, unknown> = { bots: [] }) {
  const sent: Frame[] = [];
  let hellos = 0;
  let current: SocketHandlers | null = null;
  const deliver = (handlers: SocketHandlers, frame: Frame) => queueMicrotask(() => { if (current === handlers) handlers.frame(JSON.stringify(frame)); });
  const dial: Dial = (handlers) => {
    current = handlers;
    queueMicrotask(() => handlers.open());
    return {
      send(text: string) {
        const frame = JSON.parse(text) as Frame;
        sent.push(frame);
        if (frame.t === "hello") {
          hellos += 1;
          deliver(handlers, { t: "welcome", serverId: SERVER, protocol: { min: 1, max: 1 }, minFeVersion: "3.0.0", rosterDigest: null, servers: [{ id: SERVER, name: "Mac", state: "live", since: 1 }], next: {}, views: {} });
        } else if (frame.t === "sub" && frame.stream === SRV) {
          deliver(handlers, { t: "snap", stream: SRV, logId: LOG, seq: 1, hash: SNAP_HASH, view: {} });
          for (const frame of Array.isArray(afterSnap) ? afterSnap : [afterSnap]) deliver(handlers, frame);
        } else if (frame.t === "req") {
          deliver(handlers, { t: "res", req: frame.req, ok: true, result: answer });
        }
      },
      close() { if (current === handlers) { current = null; queueMicrotask(() => handlers.close("closed by the front end")); } },
    };
  };
  return { dial, sent, hellos: () => hellos };
}

let link: DaemonLink | null = null;
afterEach(async () => { await link?.close(); link = null; });

async function open(afterSnap: Frame | Frame[], log?: (text: string) => void) {
  const server = fakeServer(afterSnap);
  link = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: server.dial, token: () => undefined, ...(log ? { log } : {}) });
  link.start();
  return server;
}

describe("remote daemon link and a botlingd of another build", () => {
  it("reads the Idle group with the pins and colours, and says none for an app without it", async () => {
    for (const settings of [{ pinnedBots: ["A"], idleBots: ["B"], botColors: {}, other: 1 }, { pinnedBots: ["A"] }] as const) {
      link = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: fakeServer([], settings).dial, token: () => undefined });
      link.start();
      await until(() => link!.state() === "live", { what: "the link live" });
      await expect(link.look()).resolves.toStrictEqual({ pinned: ["A"], colors: {}, ..."idleBots" in settings ? { idle: ["B"] } : {} });
      await link.close();
      link = null;
    }
  });

  it("takes a batch whose contract event body this build does not know, and the bot list still reads", async () => {
    const skewed = batch([
      { kind: "turn.finished", body: finished({ workflow: { review: { state: "planning" } } }) },
      { kind: "turn.finished", body: finished() },
    ]);
    // The skew itself: this build's strict check refuses the frame.
    expect(decodeWireFrame(JSON.stringify(skewed), "server", { local: true }).ok).toBe(false);
    const server = await open(skewed);
    await until(() => server.sent.some((frame) => frame.t === "ack" && frame.stream === SRV && (frame.cursor as { seq: number }).seq === 3), { what: "the batch acked" });
    expect(server.sent.some((frame) => frame.t === "bye")).toBe(false);
    expect(server.hellos()).toBe(1);
    expect(link!.state()).toBe("live");
    await expect(link!.bots()).resolves.toEqual([]);
    expect(server.hellos()).toBe(1);
  });

  it("still ends the session on a bad protocol entry (a command outcome the link reads)", async () => {
    const server = await open(batch([{ kind: "cmd.applied", body: { slot: { origin: "x" }, extra: 1 } }]));
    await until(() => server.sent.find((frame) => frame.t === "bye"), { what: "a bye" });
    expect(server.sent.some((frame) => frame.t === "ack" && frame.stream === SRV && (frame.cursor as { seq: number }).seq >= 2)).toBe(false);
  });

  it("still ends the session on a broken envelope, even when a body is also unknown", async () => {
    const server = await open(batch([
      { kind: "turn.finished", body: finished({ workflow: 1 }) },
      { kind: "turn.finished", body: finished() },
    ], 5));
    await until(() => server.sent.find((frame) => frame.t === "bye"), { what: "a bye" });
    expect(server.sent.some((frame) => frame.t === "ack" && frame.stream === SRV && (frame.cursor as { seq: number }).seq >= 2)).toBe(false);
  });

  it("still ends the session on an entry of a kind no build knows", async () => {
    const server = await open(batch([{ kind: "no.such.kind", body: {} }]));
    await until(() => server.sent.find((frame) => frame.t === "bye"), { what: "a bye" });
  });

  /** Two contract entries, the first with a field this build does not know, then `patch` breaks one guard of the tolerant check. */
  function skewed(patch: (frame: Frame & { entries: Array<Record<string, unknown>> }) => void): Frame {
    const frame = batch([
      { kind: "turn.finished", body: finished({ workflow: 1 }) },
      { kind: "turn.finished", body: finished() },
    ]) as Frame & { entries: Array<Record<string, unknown>> };
    patch(frame);
    return frame;
  }

  async function endsTheSession(frame: Frame): Promise<void> {
    expect(decodeWireFrame(JSON.stringify(frame), "server", { local: true }).ok).toBe(false);
    const server = await open(frame);
    await until(() => server.sent.find((sent) => sent.t === "bye"), { what: "a bye" });
    expect(server.sent.some((sent) => sent.t === "ack" && sent.stream === SRV && (sent.cursor as { seq: number }).seq >= 2)).toBe(false);
  }

  it("still ends the session when the entries do not cover from…to (each seq in order)", async () => {
    await endsTheSession(skewed((frame) => { frame.to = 2; }));
  });

  it("still ends the session on an entry of another stream", async () => {
    await endsTheSession(skewed((frame) => { frame.entries[1].stream = "bot:b1"; }));
  });

  it("still ends the session on an entry of another logId", async () => {
    await endsTheSession(skewed((frame) => { frame.entries[1].logId = "logBBBBBBBB"; }));
  });

  it("still ends the session on a contract body that repeats its kind", async () => {
    await endsTheSession(skewed((frame) => { frame.entries[1].body = { type: "turn.finished", ...finished() }; }));
  });

  it("still ends the session on a batch envelope field this build does not know", async () => {
    await endsTheSession(skewed((frame) => { frame.extra = 1; }));
  });

  it("still ends the session on an entry envelope field this build does not know", async () => {
    await endsTheSession(skewed((frame) => { frame.entries[1].extra = 1; }));
  });

  it("logs a tolerated batch once when botlingd sends it again", async () => {
    const lines: string[] = [];
    const twice = batch([{ kind: "turn.finished", body: finished({ noteOnceProbe: true }) }]);
    // A known batch after the two copies: once it is acked, both copies have been read.
    const after: Frame = {
      t: "batch", stream: SRV, logId: LOG, from: 3, to: 3, prevHash: hashOf(1), more: false,
      entries: [{ stream: SRV, logId: LOG, seq: 3, hlc: { ms: 2, c: 0 }, kind: "turn.finished", body: finished(), hash: hashOf(9) }],
    };
    const server = await open([twice, twice, after], (text) => lines.push(text));
    await until(() => server.sent.some((frame) => frame.t === "ack" && frame.stream === SRV && (frame.cursor as { seq: number }).seq === 3), { what: "the batch after the copies acked" });
    expect(server.sent.some((frame) => frame.t === "bye")).toBe(false);
    expect(lines.filter((line) => line.includes("took a batch") && line.includes("noteOnceProbe"))).toHaveLength(1);
  });
});
