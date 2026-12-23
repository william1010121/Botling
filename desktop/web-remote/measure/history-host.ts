// The host side for history.mjs: the gateway, relay link and relay serving the freshly built page, over a scripted
// botlingd (test/remote-fakes.ts) holding one long chat of made-up lines, with charts and pictures far back.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync, crc32 } from "node:zlib";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay } from "../../../relay/src/server";
import { DeviceStore, encodePairLink, initHost, roomOfKey } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink } from "../../src/remote/host-link";
import { Journal } from "../../src/remote/journal";
import { FakeDaemon, fakeBot, line, renderKey } from "../../test/remote-fakes";
import { testRoot } from "../../test/botlingd-harness";

function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set([60 + (x * 150) / width, 110 + (y * 100) / height, 180], y * (width * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

export async function startHost(pageDir: string, total: number) {
  const root = testRoot("phone-history");
  const data = join(root, "data"), work = join(root, "work"), stateDir = join(root, "remote");
  for (const dir of [data, work]) mkdirSync(dir, { recursive: true });
  const picture = join(work, "sketch.png");
  writeFileSync(picture, png(640, 360));
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "garden", { folder: work })];
  const chart = (i: number) => i.toString(16).padStart(64, "0");
  const lines = Array.from({ length: total }, (_, i) => {
    const at = new Date(Date.UTC(2026, 10, 1) + i * 600_000).toISOString();
    if (i % 2 === 0) return line(`n${i}`, [`How are the seedlings in bed ${i % 7}?`, `Water log for day ${i}, please.`, "ok", `Move the basil to the sunny side and note it for week ${i % 12}.`][(i / 2) % 4]!, { role: "user", time: at });
    let text = [
      `Bed ${i % 7} looks fine: ${12 + (i % 9)} seedlings up, soil still damp.`,
      `Done. Here is what changed this round:\n\n- thinned the carrots\n- moved two pots out of the wind\n- wrote down the rainfall (${i % 30} mm)\n\nNothing else needs you.`,
      `The small script that adds up the water log:\n\n\`\`\`sh\nawk '{ total += $2 } END { print total " l" }' water-${i}.txt\n\`\`\``,
      `| Bed | Plants | Water |\n| --- | --- | --- |\n| ${i % 7} | ${10 + (i % 5)} | ${1 + (i % 3)} l |\n\nLine ${i}.`,
    ][((i - 1) / 2) % 4]!;
    const renders = i % 90 === 41 ? [{ id: chart(i), title: "Seedlings", height: 180 }] : undefined;
    if (renders) {
      text = `Seedlings up per bed:\n\n<render id="${chart(i)}"/>\n\nBed 3 is ahead.`;
      daemon.renders.set(renderKey("B1", `n${i}`, chart(i)), `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;font:13px -apple-system;color:var(--text,#222)"><svg viewBox="0 0 320 180" width="100%">${[40, 90, 70, 130, 100].map((h, b) => `<rect x="${20 + b * 60}" y="${160 - h}" width="40" height="${h}" rx="4" fill="#3987e5"/><text x="${40 + b * 60}" y="175" text-anchor="middle" fill="currentColor">bed ${b + 1}</text>`).join("")}</svg></body></html>`);
    }
    if (i % 110 === 57) text = `The layout sketch:\n\n![sketch](${pathToFileURL(picture).href})`;
    return line(`n${i}`, text, { time: at, ...(renders ? { htmlRenders: renders } : {}) });
  });
  daemon.chats.set("B1", lines);
  const made = initHost(stateDir, { hostName: "fixture-mac", relay: "ws://127.0.0.1:1/ws" });
  const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.roomKey)], staticDir: pageDir });
  const config = { ...made, relay: `ws://127.0.0.1:${relay.port}/ws` };
  const devices = new DeviceStore(stateDir);
  const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(stateDir), daemon, serverData: data });
  /** `chat.older` calls fail while set (the retry line). */
  const fault = { older: false };
  const older = daemon.older.bind(daemon);
  daemon.older = async (botId, before) => {
    if (fault.older) throw new Error("fixture: botlingd is busy");
    return older(botId, before);
  };
  const link = new HostLink({ config, devices, gateway });
  link.start();
  await link.whenReady();
  return {
    daemon, fault, relayPort: relay.port,
    pairFragment(): string {
      const { secret } = devices.createOffer({ bots: "*", project: null });
      link.syncAllow();
      return `#pair=${encodePairLink({ v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret })}`;
    },
    async close() { link.stop(); await relay.close(); rmSync(root, { recursive: true, force: true }); },
  };
}
