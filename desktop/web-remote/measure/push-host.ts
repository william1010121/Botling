// The computer side for push.mjs: a real botlingd (fake engine, temp data folder) seeded to the shape of a busy one (80
// bots, 80 lines a chat with tool steps, up to 30 workers a bot), the real host agent and the real relay. It records when
// the agent asks botlingd, when its gateway and relay work and when frames leave and reach the agent. Fixture data only.
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { Relay } from "../../../relay/src/relay";
import { startRelay } from "../../../relay/src/server";
import { FeLink, MemoryFeStorage, type Dial } from "../../src/fe-link";
import { unixDial } from "../../src/fe-link/unix-dial";
import { DaemonLink } from "../../src/remote/daemon-port";
import { DeviceStore, encodePairLink, initHost, roomOfKey, sha256hex } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink } from "../../src/remote/host-link";
import { Journal } from "../../src/remote/journal";
import { DbBotStores } from "../../src/server/botstore";
import { openServerStore } from "../../src/server/store";
import { BotlingdProcess, mainBotOf, ScriptClient, testRoot } from "../../test/botlingd-harness";

export interface Span { kind: "botlingd" | "agent" | "relay"; name: string; from: number; to: number; bytes?: number }
export interface Frame { dir: "up" | "down"; at: number; bytes: number }

const now = () => performance.timeOrigin + performance.now();
const words = (seed: number, count: number) => Array.from({ length: count }, (_, i) => ["the", "build", "passed", "on", "host", "with", "`code`", "and", "**bold**", "note"][(seed + i * 7) % 10]).join(" ");

async function seed(dataDir: string): Promise<string[]> {
  const daemon = new BotlingdProcess(dataDir);
  await daemon.ready();
  const main = mainBotOf(dataDir);
  const originEpoch = "0123456789abcdef0123456789abcdef";
  const client = new ScriptClient("seed", originEpoch);
  await client.connect(daemon.socket, daemon.token);
  await client.sub(client.srv);
  const srv = await client.wait((m): m is never => m.t === "snap" && (m as { stream: string }).stream === client.srv, "srv snap") as { logId: string };
  const ids = [main];
  for (let n = 1; n <= 79; n++) {
    client.cmd({ origin: "seed", originEpoch, target: client.srv, n } as never, { type: "bots.create", name: `project-${n}`, job: "fixture" }, srv.logId);
    const done = await client.wait((m): m is never => m.t === "cmd.result" && (m as unknown as { slot: { n: number } }).slot.n === n, "bots.create") as unknown as { outcome: { result: { botId: string } } };
    ids.push(done.outcome.result.botId);
  }
  client.close();
  await daemon.stop();
  const server = await openServerStore(dataDir);
  const stores = new DbBotStores(server);
  const swift = Date.now() / 1000 - 978_307_200;
  for (const [n, botId] of ids.entries()) {
    const store = stores.open(botId, join(dataDir, n === 0 ? "main" : join("projects", botId)));
    store.saveMessages(Array.from({ length: 80 }, (_, i) => ({
      id: randomUUID().toUpperCase(), role: i % 2 ? "bot" as const : "user" as const, date: swift - 40_000 + i * 60 - n,
      text: i % 2 ? `Reply ${i} of bot ${n}. ${words(n + i, 120)}\n\n${words(i, 60)}.` : `Question ${i} for bot ${n}: ${words(n + i, 30)}`,
      ...(i % 2 ? { steps: Array.from({ length: 24 }, (_, s) => ({ id: `s${n}-${i}-${s}`, kind: "tool" as const, tool: "Bash", title: `Run ${words(s, 8)}`, detail: words(s + i, 30), output: words(s + n, 30), failed: false, done: true })) } : {}),
    })));
    const workers = n % 4 === 0 ? 30 : 4;
    store.commitSubagents(Array.from({ length: workers }, (_, i) => ({
      id: `toolu_${n}_${i}_abcdefghijklmnopqrstuv`, description: `Look into one thing number ${i}`, prompt: words(i, 700), result: words(i + 1, 1200),
      status: "completed", background: true, startedAt: swift - 5_000 + i, endedAt: swift - 4_000 + i, type: "general-purpose",
      runtime: { engine: "codex" }, model: "some-model-name", group: "one job", stepCount: 30, toolCount: 20,
    })));
  }
  await stores.durable();
  await stores.close();
  await server.close();
  return ids;
}

export async function startHost(pageDir: string, agentRelayPort: (relayPort: number) => Promise<number>) {
  const root = testRoot("phone-push");
  const dataDir = join(root, "data");
  const ids = await seed(dataDir);
  const daemon = new BotlingdProcess(dataDir);
  await daemon.ready();
  const spans: Span[] = [];
  const frames: Frame[] = [];
  /** When botlingd's frames that name `marker` first reached the agent. */
  const seen = new Map<string, number>();
  const markers: string[] = [];

  const request = FeLink.prototype.request;
  FeLink.prototype.request = async function (this: FeLink, ...args: Parameters<typeof request>) {
    const from = now();
    let bytes = 0;
    try { const answer = await request.apply(this, args); bytes = Buffer.byteLength(JSON.stringify(answer) ?? ""); return answer; }
    finally { spans.push({ kind: "botlingd", name: String((args[0] as { type?: string }).type), from, to: now(), bytes }); }
  } as typeof request;
  const call = RemoteGateway.prototype.call;
  RemoteGateway.prototype.call = async function (this: RemoteGateway, device: string, op: string, args: unknown) {
    const from = now();
    try { return await call.call(this, device, op, args); } finally { spans.push({ kind: "agent", name: op, from, to: now() }); }
  };
  const attach = Relay.prototype.attach;
  Relay.prototype.attach = function (this: Relay, socket, ip) {
    const handlers = attach.call(this, socket, ip);
    return { closed: handlers.closed, message: (text: string) => { const from = now(); handlers.message(text); spans.push({ kind: "relay", name: "frame", from, to: now() }); } };
  };

  const stateDir = join(root, "remote");
  const made = initHost(stateDir, { hostName: "fixture-mac", relay: "ws://127.0.0.1:1/ws" });
  const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.roomKey)], staticDir: pageDir });
  const config = { ...made, relay: `ws://127.0.0.1:${await agentRelayPort(relay.port)}/ws` };
  const dial: Dial = (handlers) => unixDial({ path: daemon.socket })({
    ...handlers,
    frame: (frame) => {
      if (markers.length) {
        const text = typeof frame === "string" ? frame : new TextDecoder().decode(frame);
        for (const marker of markers) if (!seen.has(marker) && text.includes(marker)) seen.set(marker, now());
      }
      handlers.frame(frame);
    },
  });
  const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial, token: () => daemon.token });
  const devices = new DeviceStore(stateDir);
  const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(stateDir), daemon: port, serverData: dataDir });
  port.start();
  for (let i = 0; i < 600 && port.state() !== "live"; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  // Only the agent's socket is in this process (the phone is the browser).
  const Real = globalThis.WebSocket;
  globalThis.WebSocket = class extends Real {
    constructor(url: string | URL) {
      super(url);
      this.addEventListener("message", (event) => { const text = String((event as MessageEvent).data); if (text.startsWith('{"t":"from"') && !text.includes('\\"t\\":\\"ack\\"')) frames.push({ dir: "up", at: now(), bytes: text.length }); });
    }
    send(data: string): void { if (data.startsWith('{"t":"to"')) frames.push({ dir: "down", at: now(), bytes: data.length }); super.send(data); }
  } as typeof WebSocket;
  const link = new HostLink({ config, devices, gateway });
  link.start();
  await link.whenReady();
  const offer = devices.createOffer({ bots: "*", project: null });
  const own = devices.completePairing(sha256hex(offer.secret), "harness", "harness-token")!;
  let keys = 0;
  return {
    ids, spans, frames, seen, mark: (marker: string) => { markers.push(marker); },
    send: (botId: string, text: string) => call.call(gateway, own.id, "chat.send", { botId, text, key: `harness-key-${++keys}` }),
    pairFragment(): string {
      const { secret } = devices.createOffer({ bots: "*", project: null });
      link.syncAllow();
      return `#pair=${encodePairLink({ v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret })}`;
    },
    relayPort: relay.port,
    async close() { link.stop(); await port.close(); await relay.close(); await daemon.stop("SIGKILL"); rmSync(root, { recursive: true, force: true }); },
  };
}
