// The host side for measure.mjs: a real botlingd (out/server/main.cjs, fake engine, a temp data folder), the host
// agent's daemon link, gateway and relay link, and the relay serving the freshly built page. Fixture data only.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay } from "../../../relay/src/server";
import { MemoryFeStorage, type Dial } from "../../src/fe-link";
import { unixDial } from "../../src/fe-link/unix-dial";
import { DaemonLink } from "../../src/remote/daemon-port";
import { DeviceStore, encodePairLink, initHost, roomOfKey, sha256hex } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink } from "../../src/remote/host-link";
import { Uploads } from "../../src/remote/uploads";
import { Journal } from "../../src/remote/journal";
import { BotlingdProcess, mainBotOf, ScriptClient, testRoot } from "../../test/botlingd-harness";

/** `engine`: settings of the fake engine (FAKE_CLAUDE_*). */
export async function startHost(pageDir: string, engine: Record<string, string> = {}) {
  const root = testRoot("phone-measure");
  const daemon = new BotlingdProcess(join(root, "data"), engine);
  await daemon.ready();
  const botId = mainBotOf(join(root, "data"));
  const stateDir = join(root, "remote");
  const made = initHost(stateDir, { hostName: "fixture-mac", relay: "ws://127.0.0.1:1/ws" });
  const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.roomKey)], staticDir: pageDir });
  const config = { ...made, relay: `ws://127.0.0.1:${relay.port}/ws` };
  /** When each "wordN" of a streaming reply first reached the agent from botlingd. */
  const words = new Map<number, number>();
  const dial: Dial = (handlers) => unixDial({ path: daemon.socket })({
    ...handlers,
    frame: (frame) => {
      const text = typeof frame === "string" ? frame : new TextDecoder().decode(frame);
      if (text.includes('"live"')) for (const match of text.matchAll(/word(\d+)/g)) { const n = Number(match[1]); if (!words.has(n)) words.set(n, Date.now()); }
      handlers.frame(frame);
    },
  });
  const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial, token: () => daemon.token });
  const devices = new DeviceStore(stateDir);
  /** Set by pictures.mjs: the computer says its disk is full, so an upload is refused. */
  const disk = { full: false };
  const uploads = new Uploads({ serverData: join(root, "data"), stateDir, freeBytes: () => disk.full ? 0 : 10 ** 12 });
  const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(stateDir), daemon: port, serverData: join(root, "data"), uploads });
  port.start();
  for (let i = 0; i < 600 && port.state() !== "live"; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  const link = new HostLink({ config, devices, gateway });
  link.start();
  await link.whenReady();
  /** A device of the harness's own, to fill the chat. */
  const offer = devices.createOffer({ bots: "*", project: null });
  const own = devices.completePairing(sha256hex(offer.secret), "harness", "harness-token")!;
  let keys = 0;
  const call = (op: string, args: unknown) => gateway.call(own.id, op, args);
  return {
    botId, words, call, disk,
    /** For a failed read: whether botlingd is still up, and the end of what it said. */
    trouble: () => `botlingd exit ${daemon.child.exitCode}, link ${port.state()}\n${daemon.stderr.slice(-2_000)}\n${daemon.log.slice(-2_000)}`,
    send: (text: string) => call("chat.send", { botId, text, key: `harness-key-${++keys}` }),
    /** The fragment a new page pairs with. */
    pairFragment(): string {
      const { secret } = devices.createOffer({ bots: "*", project: null });
      link.syncAllow();
      return `#pair=${encodePairLink({ v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret })}`;
    },
    relayPort: relay.port,
    /** A second bot (screens.mjs: stepping between bots). */
    async addBot(name: string): Promise<string> {
      const originEpoch = "0123456789abcdef0123456789abcdef";
      const client = new ScriptClient("screens", originEpoch);
      await client.connect(daemon.socket, daemon.token);
      await client.sub(client.srv);
      const srv = await client.wait((m): m is never => m.t === "snap" && (m as { stream: string }).stream === client.srv, "srv snap") as { logId: string };
      client.cmd({ origin: "screens", originEpoch, target: client.srv, n: 1 } as never, { type: "bots.create", name, job: "fixture" }, srv.logId);
      const done = await client.wait((m): m is never => m.t === "cmd.result", "bots.create") as unknown as { outcome: { kind: string; result: { botId: string } } };
      client.close();
      return done.outcome.result.botId;
    },
    async close() { link.stop(); await port.close(); await relay.close(); await daemon.stop("SIGKILL"); rmSync(root, { recursive: true, force: true }); },
  };
}
