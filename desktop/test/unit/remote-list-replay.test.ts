// Measurement only (bench/phone-list/README.md), skipped unless LIST_BENCH=1: one minute of the traffic measured on a
// real host, played through the gateway and the daemon link against a counting botlingd. It names nothing newer than
// those two, so it runs unchanged on the commit before for the "before" figures. Prints counts and bytes only.
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryFeStorage, type Dial, type SocketHandlers } from "../../src/fe-link";
import { DaemonLink } from "../../src/remote/daemon-port";
import { DeviceStore, sha256hex } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { until } from "../helpers";
import { fakeBot, line } from "../remote-fakes";

const hashOf = (n: number) => n.toString(16).padStart(64, "0");
const key = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 16);

describe.skipIf(process.env.LIST_BENCH !== "1")("phone list replay", () => {
  it("counts what one minute asks of botlingd", async () => {
    // About 1 MB of list (73 bots, 24 workers each) and 1.2 MB of chat, as measured.
    const rows = Array.from({ length: 24 }, (_, i) => ({ id: `toolu_${i}_abcdefghijklmnopqrstuv`, title: "Look into one thing", status: i ? "completed" : "running", startedAt: 1, endedAt: 2, prompt: "brief ".repeat(33), group: "one job" }));
    const bots = Array.from({ length: 73 }, (_, n) => fakeBot(`B${n}`, `project-${n}`, { subagentRows: rows as never }));
    let lines = Array.from({ length: 200 }, (_, i) => line(`m${i}`, "word ".repeat(1200)));
    const reads = new Map<string, { n: number; bytes: number }>();
    const seqs = new Map<string, number>();
    let current: SocketHandlers | null = null;
    const deliver = (handlers: SocketHandlers, frame: Record<string, unknown>) => queueMicrotask(() => { if (current === handlers) handlers.frame(JSON.stringify(frame)); });
    const answer = (cmd: { type: string; have?: string[] }): unknown => {
      if (cmd.type === "chat.snapshot") return { bots };
      if (cmd.type === "waiting.list") return { items: [], doing: {} };
      if (cmd.type === "settings.get") return { pinnedBots: [], botColors: {} };
      if (cmd.type !== "chat.open") return {};
      const chat = { botId: "B0", messages: lines, running: null, live: [] };
      if (!cmd.have) return chat;
      const held = new Set(cmd.have), lineKeys = lines.map(key);
      return { ...chat, lineKeys, messages: lines.filter((_, i) => !held.has(lineKeys[i]!)) };
    };
    const dial: Dial = (handlers) => {
      current = handlers;
      queueMicrotask(() => handlers.open());
      return {
        send(text: string) {
          const frame = JSON.parse(text) as { t: string; stream?: string; req?: string; cmd?: { type: string; have?: string[] } };
          if (frame.t === "hello") {
            deliver(handlers, { t: "welcome", serverId: "srv1", protocol: { min: 1, max: 1 }, minFeVersion: "3.0.0", rosterDigest: null,
              servers: [{ id: "srv1", name: "Mac", state: "live", since: 1 }], next: {}, views: { botsOnly: 1, heldLines: 1 } });
          } else if (frame.t === "sub") {
            seqs.set(frame.stream!, seqs.get(frame.stream!) ?? 1);
            deliver(handlers, { t: "snap", stream: frame.stream, logId: "logAAAAAAAA", seq: seqs.get(frame.stream!), hash: hashOf(seqs.get(frame.stream!)!), view: {} });
          } else if (frame.t === "req") {
            const result = answer(frame.cmd!);
            const seen = reads.get(frame.cmd!.type) ?? { n: 0, bytes: 0 };
            reads.set(frame.cmd!.type, { n: seen.n + 1, bytes: seen.bytes + Buffer.byteLength(JSON.stringify(result)) });
            const res = { t: "res", req: frame.req, ok: true, result };
            const whole = JSON.stringify(res), part = 32 * 1024;
            if (whole.length <= part) deliver(handlers, res);
            else for (let i = 0, n = Math.ceil(whole.length / part); i < n; i++) deliver(handlers, { t: "res.part", req: frame.req, i, n, text: whole.slice(i * part, (i + 1) * part) });
          }
        },
        close() { current = null; queueMicrotask(() => handlers.close("closed")); },
      };
    };
    const push = (stream: string, kind: string, body: Record<string, unknown>) => {
      const before = seqs.get(stream) ?? 1, seq = before + 1;
      seqs.set(stream, seq);
      if (current) deliver(current, { t: "batch", stream, logId: "logAAAAAAAA", from: seq, to: seq, prevHash: hashOf(before), more: false,
        entries: [{ stream, logId: "logAAAAAAAA", seq, hlc: { ms: seq, c: 0 }, kind, body, hash: hashOf(seq) }] });
    };

    const dir = mkdtempSync(join(tmpdir(), "remote-replay-"));
    const devices = new DeviceStore(dir);
    const ids = [0, 1].map((i) => {
      const offer = devices.createOffer({ bots: "*", project: null });
      return devices.completePairing(sha256hex(offer.secret), `phone-${i}`, `tok-${i}-${"x".repeat(38)}`)!.id;
    });
    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial, token: () => "t".repeat(43) });
    const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon: port });
    const notices: Array<string[] | null> = [];
    port.onChange((changed, liveOnly) => { if (!liveOnly) notices.push(changed); });
    port.start();
    await until(() => port.state() === "live", { what: "live" });
    await gateway.call(ids[0]!, "bots.list", {});
    await gateway.call(ids[0]!, "chat.read", { botId: "B0" });
    await new Promise((resolve) => setTimeout(resolve, 700));
    reads.clear();
    notices.length = 0;

    // One minute, compressed. 40 running-text frames (each asks who may see the bot, per device), 18 bot changes (their
    // notices handled as host-link and the page do), 5 list reads and 2 sync reads of the open chat.
    for (let step = 0; step < 60; step++) {
      if (step % 3 === 0 || step % 3 === 1) for (const device of ids) await gateway.sees(device, "B0");
      if (step % 10 < 3) {
        const at = notices.length;
        const bot = bots[step % 9 === 0 ? 0 : (step % 70) + 1]!;
        push("srv:srv1", "bot.updated", { bot: { ...bot, unread: step } });
        await until(() => notices.length > at, { what: "a notice" });
        for (const changed of notices.slice(at)) {
          for (const device of ids) {
            const seen = changed === null ? true : await gateway.sees(device, changed[0]!);
            if (!seen) continue;
            // The open chat is read when it is named, or when no bot is.
            if (device === ids[0] && (changed === null || changed.includes("B0"))) await gateway.call(device, "chat.read", { botId: "B0" });
          }
        }
      }
      if (step % 12 === 0) await gateway.call(ids[0]!, "bots.list", {});
      if (step % 30 === 29) {
        lines = [...lines.slice(1), line(`n${step}`, "a new line")];
        push("bot:B0", "message.added", { botId: "B0" });
        await new Promise((resolve) => setTimeout(resolve, 700));
        await gateway.call(ids[0]!, "chat.read", { botId: "B0" });
      }
    }
    console.log("BENCH replay per minute", JSON.stringify(Object.fromEntries(reads)));
    await port.close();
    expect(reads.size).toBeGreaterThan(0);
  }, 120_000);
});
