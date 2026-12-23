// The host side for search.mjs: the gateway, relay link and relay serving the freshly built page, over a scripted
// botlingd (test/remote-fakes.ts) whose search is the Core's own: made-up chats, two other bots waiting.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay } from "../../../relay/src/server";
import { ChatSearch } from "../../src/core/chat-search";
import type { ChatRecord } from "../../src/core/store/records";
import { DeviceStore, encodePairLink, initHost, roomOfKey } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink } from "../../src/remote/host-link";
import { Journal } from "../../src/remote/journal";
import { FakeDaemon, fakeBot, line } from "../../test/remote-fakes";
import { testRoot } from "../../test/botlingd-harness";

export async function startHost(pageDir: string) {
  const root = testRoot("phone-search");
  const stateDir = join(root, "remote");
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B0", "總管", { role: "main", avatar: "🧭" }), fakeBot("B1", "菜園", { avatar: "🌱" }), fakeBot("B2", "帳本", { avatar: "📒", approvals: 1 }),
    fakeBot("B3", "旅行", { avatar: "🧳" }), fakeBot("B4", "食譜", { avatar: "🍲" })];
  daemon.look_ = { pinned: ["B1"], idle: ["B4"], colors: {} };
  const day = (i: number) => new Date(Date.now() - (400 - i) * 3_600_000).toISOString();
  const talk = (prefix: string, at: Record<number, string>) => Array.from({ length: 400 }, (_, i) => line(`${prefix}${i}`,
    at[i] ?? (i % 2 ? `第 ${i} 則：已照著清單處理完，數字對得上。` : `第 ${i} 個小問題，看一下。`), { role: i % 2 ? "bot" : "user", time: day(i) }));
  daemon.chats.set("B1", talk("g", { 41: "春天的時候把**羅勒**移到三號畦，那邊日照最久，土也比較鬆；澆水量每週記在 water-log.csv。", 388: "這週羅勒長得很好，可以開始摘頂芽了。" }));
  daemon.chats.set("B2", talk("b", { 301: "園藝支出：羅勒苗兩盆 120 元、培養土一包 90 元，都記在三月。" }));
  daemon.chats.set("B3", talk("t", {}));
  const finder = new ChatSearch();
  daemon.search = async (botIds, query, limit, key) => finder.run(botIds.map((botId) => ({ botId, records: (daemon.chats.get(botId) ?? []).map((message) => ({ id: message.id, role: message.role, text: message.text, date: Date.parse(message.time) / 1000 }) as ChatRecord),
    view: (record: ChatRecord) => daemon.chats.get(botId)!.find((message) => message.id === record.id)! })), query, limit, key);
  const made = initHost(stateDir, { hostName: "fixture-mac", relay: "ws://127.0.0.1:1/ws" });
  const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.roomKey)], staticDir: pageDir });
  const config = { ...made, relay: `ws://127.0.0.1:${relay.port}/ws` };
  const devices = new DeviceStore(stateDir);
  const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(stateDir), daemon });
  const link = new HostLink({ config, devices, gateway });
  link.start();
  await link.whenReady();
  return {
    relayPort: relay.port,
    pairFragment(): string {
      const { secret } = devices.createOffer({ bots: "*", project: null });
      link.syncAllow();
      return `#pair=${encodePairLink({ v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret })}`;
    },
    async close() { link.stop(); await relay.close(); rmSync(root, { recursive: true, force: true }); },
  };
}
