// The host side for worklog.mjs: the gateway, relay link and relay serving the freshly built page, over a scripted
// botlingd (test/remote-fakes.ts): made-up replies with steps, a reply under way, two workers.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay } from "../../../relay/src/server";
import type { StepView } from "../../src/contract";
import { DeviceStore, encodePairLink, initHost, roomOfKey } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink } from "../../src/remote/host-link";
import { Journal } from "../../src/remote/journal";
import { FakeDaemon, fakeBot, line } from "../../test/remote-fakes";
import { testRoot } from "../../test/botlingd-harness";

const step = (id: string, title: string, over: Partial<StepView> = {}): StepView => ({ id, kind: "tool", tool: "Bash", title, detail: "SECRET-INPUT", output: "SECRET-OUTPUT", failed: false, done: true, ...over });
const CALLS = ["Read water-log.csv", "Edit beds/layout.json", "Run `python tally.py --week 12`", "Search rainfall in notes/", "Run `npm test -- garden`"];
const calls = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => step(`${prefix}${i}`, `${CALLS[i % CALLS.length]} (${i + 1})`, { failed: i % 17 === 9 }));

export async function startHost(pageDir: string) {
  const root = testRoot("phone-worklog");
  const stateDir = join(root, "remote");
  const daemon = new FakeDaemon();
  const row = (id: string, title: string, status: "running" | "completed", ago: number) => ({ id, title, status, head: "claude", startedAt: Date.now() - ago, endedAt: status === "running" ? null : Date.now() - ago / 3, unsettledAt: null, settled: false, prompt: "" });
  daemon.bots_ = [fakeBot("B1", "garden", { working: true, subagentRows: [row("w1", "Tally the water logs", "running", 260_000), row("w2", "Redraw the bed layout", "completed", 900_000)] as never })];
  const earlier = [step("t0", "I will read the log first, then redo the layout.", { kind: "text" }), ...calls("a", 5), step("w2", "Redraw the bed layout", { kind: "subagent", status: "completed" })];
  daemon.chats.set("B1", [
    line("u1", "Can you sort out the water log?", { role: "user" }),
    line("r1", "Done: the log adds up again, and the layout has the basil on the sunny side.", { steps: earlier }),
    line("u2", "Now do the same for last week.", { role: "user" }),
    line("r2", "", { state: "streaming", time: new Date(Date.now() - 40_000).toISOString() }),
  ]);
  const live = calls("l", 130);
  live.push(step("w1", "Tally the water logs", { kind: "subagent", status: "running", done: false }));
  live.push(step("now", "Run `python tally.py --week 11`", { done: false }));
  daemon.running_.set("B1", { turnId: "T1", messageId: "r2" });
  const chat = daemon.chat.bind(daemon);
  daemon.chat = async (botId) => ({ ...await chat(botId), live: [...live] });
  // Its own steps grow too, under the same list.
  daemon.workers_.set("B1/w1", { status: "running", prompt: "Add up the water logs for weeks 10 to 12 and say which bed is short.", result: null, steps: [...calls("x", 30), step("x-now", "Read week-12.csv", { done: false })] });
  daemon.workers_.set("B1/w2", { status: "completed", prompt: "Redraw the bed layout with the basil moved.", result: "Moved the basil to **bed 3**.\n\n- two pots shifted\n- layout saved", steps: calls("y", 4) });
  const made = initHost(stateDir, { hostName: "fixture-mac", relay: "ws://127.0.0.1:1/ws" });
  const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.roomKey)], staticDir: pageDir });
  const config = { ...made, relay: `ws://127.0.0.1:${relay.port}/ws` };
  const devices = new DeviceStore(stateDir);
  const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(stateDir), daemon });
  const link = new HostLink({ config, devices, gateway });
  link.start();
  await link.whenReady();
  let added = 0;
  return {
    relayPort: relay.port,
    /** The reply under way does one more thing. */
    more() {
      live[live.length - 1] = { ...live.at(-1)!, done: true };
      live.push(step(`more${++added}`, `Edit summary.md (${added})`, { done: false }));
      daemon.workers_.get("B1/w1")!.steps.push(step(`x-more${added}`, `Read week-${12 + added}.csv`, { done: false }));
    },
    pairFragment(): string {
      const { secret } = devices.createOffer({ bots: "*", project: null });
      link.syncAllow();
      return `#pair=${encodePairLink({ v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret })}`;
    },
    async close() { link.stop(); await relay.close(); rmSync(root, { recursive: true, force: true }); },
  };
}
