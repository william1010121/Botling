// Remote v1's keep awake (src/remote/keep-awake.ts): caffeinate runs while a bot works or a paired device is connected,
// stops after the grace time, is never doubled and never left behind. A fake runner stands in for the process; the last
// test counts a paired device's connection on a real HostLink and relay.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay } from "../../../relay/src/server";
import { DeviceStore, initHost, roomOfKey, sha256hex } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink } from "../../src/remote/host-link";
import { Journal } from "../../src/remote/journal";
import { anyWorking, KeepAwake, type AwakeProcess, type KeepAwakeOptions } from "../../src/remote/keep-awake";
import { until } from "../helpers";
import { FakeDaemon, fakeBot } from "../remote-fakes";

class FakeProcess implements AwakeProcess {
  signals: string[] = [];
  private readonly listeners = new Map<string, (detail?: unknown) => void>();
  constructor(public pid: number | undefined = 4242) {}
  kill(signal?: NodeJS.Signals) { this.signals.push(signal ?? "SIGTERM"); }
  on(event: "exit" | "error", listener: (detail?: unknown) => void) { this.listeners.set(event, listener); }
  emit(event: "exit" | "error", detail?: unknown) { this.listeners.get(event)?.(detail); }
}

const made: KeepAwake[] = [];
afterEach(() => { for (const awake of made.splice(0)) awake.stop(); vi.useRealTimers(); });

function setup(over: Partial<KeepAwakeOptions> = {}) {
  vi.useFakeTimers();
  const state = { connected: false, working: false };
  const runs: Array<{ file: string; args: string[]; child: FakeProcess }> = [];
  const logs: string[] = [];
  const awake = new KeepAwake({
    connected: () => state.connected, working: async () => state.working, platform: "darwin", pid: 77, pollMs: 100, graceMs: 1_000,
    run: (file, args) => { const child = new FakeProcess(); runs.push({ file, args, child }); return child; },
    log: (text) => logs.push(text), ...over,
  });
  made.push(awake);
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  return { awake, state, runs, logs, pass };
}

describe("remote v1 keep awake", () => {
  it("runs caffeinate tied to the agent's pid while a bot works, once, and stops after the grace time", async () => {
    const { awake, state, runs, pass } = setup();
    awake.start();
    await pass(2_000);
    expect(runs).toHaveLength(0);
    state.working = true;
    await pass(3_000);
    expect(runs.map((run) => [run.file, run.args])).toEqual([["/usr/bin/caffeinate", ["-i", "-w", "77"]]]);
    state.working = false;
    await pass(800);
    expect(runs[0]!.child.signals).toEqual([]);
    await pass(400);
    expect(runs[0]!.child.signals).toEqual(["SIGTERM"]);
    runs[0]!.child.emit("exit");
    await pass(2_000);
    expect(runs).toHaveLength(1);
  });

  it("starts at once for a connected device, without asking the bots", async () => {
    let asked = 0;
    const { awake, state, runs, pass } = setup({ working: async () => { asked++; return false; }, pollMs: 60_000 });
    awake.start();
    await pass(0);
    asked = 0;
    state.connected = true;
    awake.poke();
    await pass(0);
    expect([runs.length, asked]).toEqual([1, 0]);
  });

  it("never starts a second one before the first is seen to have ended, and kills one that will not end", async () => {
    const { awake, state, runs, pass } = setup({ graceMs: 100 });
    state.connected = true;
    awake.start();
    await pass(0);
    state.connected = false;
    await pass(300);
    expect(runs[0]!.child.signals).toEqual(["SIGTERM"]);
    state.connected = true;
    await pass(1_000);
    expect(runs).toHaveLength(1);
    await pass(5_000);
    expect(runs[0]!.child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(runs).toHaveLength(1);
    runs[0]!.child.emit("exit");
    await pass(100);
    expect(runs).toHaveLength(2);
  });

  it("starts again when it ends by itself or cannot be started, saying so once", async () => {
    const { awake, state, runs, logs, pass } = setup();
    state.working = true;
    awake.start();
    await pass(0);
    runs[0]!.child.emit("exit");
    await pass(100);
    expect(runs).toHaveLength(2);
    for (const run of [1, 2]) {
      runs[run]!.child.pid = undefined;
      runs[run]!.child.emit("error", new Error("spawn ENOENT"));
      await pass(100);
    }
    expect(runs).toHaveLength(4);
    expect(logs).toEqual(["remote: keep awake: spawn ENOENT"]);
    // An error from a process that did start does not free its place.
    runs[3]!.child.emit("error", new Error("kill EPERM"));
    await pass(300);
    expect(runs).toHaveLength(4);
  });

  it("takes a runner that throws as a failed start: said once, tried again", async () => {
    let tries = 0;
    const { awake, state, logs, pass } = setup({ run: () => { if (++tries < 3) throw new Error("spawn EAGAIN"); return new FakeProcess(); } });
    state.working = true;
    awake.start();
    await pass(500);
    expect([tries, logs]).toEqual([3, ["remote: keep awake: spawn EAGAIN"]]);
  });

  it("is ended with the agent and never starts after that, also with a read still out", async () => {
    let answer!: (working: boolean) => void;
    let held = false;
    const { awake, runs, pass } = setup({ working: () => held ? new Promise<boolean>((resolve) => { answer = resolve; }) : Promise.resolve(true) });
    awake.start();
    await pass(0);
    awake.stop();
    expect(runs[0]!.child.signals).toEqual(["SIGTERM"]);
    runs[0]!.child.emit("exit");
    awake.poke();
    await pass(1_000);
    expect(runs).toHaveLength(1);
    held = true;
    const late = setup({ working: () => new Promise<boolean>((resolve) => { answer = resolve; }) });
    late.awake.start();
    late.awake.stop();
    answer(true);
    await late.pass(1_000);
    expect(late.runs).toHaveLength(0);
  });

  it("does nothing off macOS, and reads a failed look at the bots as nothing to do", async () => {
    const linux = setup({ platform: "linux" });
    linux.state.working = linux.state.connected = true;
    linux.awake.start();
    linux.awake.poke();
    await linux.pass(1_000);
    expect(linux.runs).toHaveLength(0);
    const away = setup({ working: async () => { throw new Error("botlingd is not connected"); } });
    away.awake.start();
    await away.pass(1_000);
    expect(away.runs).toHaveLength(0);
  });

  it("counts a bot or a running worker as work", () => {
    const worker = (status: string) => ({ status }) as never;
    expect(anyWorking([fakeBot("a", "a")])).toBe(false);
    expect(anyWorking([fakeBot("a", "a", { subagentRows: [worker("done")] })])).toBe(false);
    expect(anyWorking([fakeBot("a", "a"), fakeBot("b", "b", { working: true })])).toBe(true);
    expect(anyWorking([fakeBot("a", "a", { subagentRows: [worker("done"), worker("running")] })])).toBe(true);
  });

  it("sees a paired device's connection come and go on the host link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-awake-"));
    const made = initHost(dir, { hostName: "mac", relay: "ws://127.0.0.1:1/ws" });
    const room = roomOfKey(made.roomKey);
    const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [room] });
    const config = { ...made, relay: `ws://127.0.0.1:${relay.port}/ws` };
    const devices = new DeviceStore(dir);
    const offer = devices.createOffer({ bots: "*", project: null });
    const token = "a-device-token-for-the-test";
    expect(devices.completePairing(sha256hex(offer.secret), "phone", token)).toBeTruthy();
    const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(dir), daemon: new FakeDaemon() });
    let opened = 0;
    const link = new HostLink({ config, devices, gateway, onDevice: () => { opened++; } });
    try {
      link.start();
      await link.whenReady();
      await until(() => relay.relay.allows(room, token), { what: "the token in the relay's allow list" });
      expect(link.devices).toBe(0);
      const phone = new WebSocket(config.relay);
      phone.addEventListener("open", () => phone.send(JSON.stringify({ t: "join", v: 1, room, token })));
      await until(() => link.devices === 1, { what: "the device counted" });
      expect(opened).toBe(1);
      // A connection that is only pairing is not a paired device.
      const { secret } = devices.createOffer({ bots: "*", project: null });
      link.syncAllow();
      await until(() => relay.relay.allows(room, secret), { what: "the pairing code in the relay's allow list" });
      const pairing = new WebSocket(config.relay);
      let paired = false;
      pairing.addEventListener("open", () => pairing.send(JSON.stringify({ t: "join", v: 1, room, token: secret })));
      pairing.addEventListener("message", (event) => {
        const msg = JSON.parse(String(event.data)) as { t: string; d?: string };
        if (msg.t === "joined") pairing.send(JSON.stringify({ t: "d", d: JSON.stringify({ t: "pair", v: 1, name: "tablet" }) }));
        if (msg.t === "d" && (JSON.parse(msg.d!) as { t: string }).t === "paired") paired = true;
      });
      await until(() => paired, { what: "the pairing answer" });
      expect([link.devices, opened]).toEqual([1, 1]);
      pairing.close();
      phone.close();
      await until(() => link.devices === 0, { what: "the device gone" });
    } finally {
      link.stop();
      await relay.close();
    }
  });
});
