// A release update on macOS: botlingd is the same app as the window (`--botlingd`), and Squirrel's installer waits for
// every running instance of it, so it is stopped cleanly before the quit (main/release-restart.ts, main-v3/stop-botlingd.ts).
// The Mac branch is chosen by the platform handed in, so all of this runs on Linux.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataDirLock, lockHolderGone, machineBootTime, readLockHolder } from "../../src/core/store/data-dir-lock";
import { MemoryFeStorage } from "../../src/fe-link";
import { restartForRelease } from "../../src/main/release-restart";
import { Updater, type UpdaterLike } from "../../src/main/updates";
import { stopBotlingd } from "../../src/main-v3/stop-botlingd";
import { ServerClient } from "../../src/main-v3/server-client";
import type { Slot } from "../../src/protocol";
import { BotlingdProcess, mainBotOf, ScriptClient } from "../botlingd-harness";
import { until } from "../helpers";
import { FakeClock, flush } from "./fe-link-harness";

let dir: string;
const children: ChildProcess[] = [];
const daemons: BotlingdProcess[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "blstop-")); });
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await once(child, "exit"); }
  for (const daemon of daemons.splice(0)) await daemon.stop("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

/** A process that handles SIGTERM as `onTerm` says, holding `dir`'s lock as botlingd does (or as `app`). */
async function holder(onTerm: string, app = "botlingd"): Promise<{ child: ChildProcess; signals: () => string }> {
  const child = spawn(process.execPath, ["-e", `process.on("SIGTERM", () => { console.log("SIGTERM"); ${onTerm} }); setInterval(() => {}, 1000); console.log("up");`], { stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  let out = "";
  child.stdout!.on("data", (chunk) => { out += String(chunk); });
  await until(() => out.includes("up"), { what: "the holder" });
  expect(new DataDirLock(dir, { pid: child.pid!, app, version: "4.0.0" }).claim()).toEqual({ ok: true });
  return { child, signals: () => out };
}

describe("stopBotlingd", () => {
  it("sends SIGTERM and returns only once the process is gone", async () => {
    let gone = false;
    // It takes a while to leave, as a botlingd writing its turns out does.
    const { child, signals } = await holder("setTimeout(() => process.exit(0), 600)");
    child.once("exit", () => { gone = true; });
    await expect(stopBotlingd(dir, 20_000)).resolves.toBe(true);
    expect(signals()).toContain("SIGTERM");
    expect(() => process.kill(child.pid!, 0)).toThrow();
    await until(() => gone, { what: "the exit" });
    expect(child.exitCode).toBe(0);
  });

  it("gives up after its time limit and leaves the process running: never SIGKILL", async () => {
    const { child, signals } = await holder("");
    await expect(stopBotlingd(dir, 500)).rejects.toThrow(/did not stop within 1 s, so nothing was installed/);
    expect(signals()).toContain("SIGTERM");
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(() => process.kill(child.pid!, 0)).not.toThrow();
  });

  it("signals nothing when no botlingd holds the folder", async () => {
    await expect(stopBotlingd(dir)).resolves.toBe(false);
    const other = await holder("", "botlingd restore");
    await expect(stopBotlingd(dir, 500)).resolves.toBe(false);
    await flush();
    expect(other.signals()).not.toContain("SIGTERM");
  });

  it("signals nothing when the record's pid belongs to a younger process now", async () => {
    const { signals, child } = await holder("");
    // The record is rewritten as one made long before this process started: a reused pid.
    rmSync(join(dir, "core.lock"), { recursive: true, force: true });
    const boot = machineBootTime();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 3_600_000 });
    try { new DataDirLock(dir, { pid: child.pid!, app: "botlingd", machineBoot: () => boot }).claim(); } finally { vi.useRealTimers(); }
    await expect(stopBotlingd(dir, 500)).resolves.toBe(false);
    expect(signals()).not.toContain("SIGTERM");
  });
});

/** `process.kill` is replaced in each of these: no real signal is sent, whatever pid the record names. */
describe("stopBotlingd, the guards around the signal", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  /** A pid no process can have (above every system's pid_max). */
  const NO_PID = 2_000_000_000;
  const fakeKill = (act: (signal: string | number | undefined) => void = () => {}) =>
    vi.spyOn(process, "kill").mockImplementation((_pid, signal) => { act(signal); return true; });
  const fail = (code: string) => { throw Object.assign(new Error(code), { code }); };
  /** botlingd's record for `pid`, which the stale-record check takes for live, so only the guard under test is left. */
  const record = (pid: number) => {
    expect(new DataDirLock(dir, { pid, app: "botlingd", version: "4.0.0" }).claim()).toEqual({ ok: true });
    expect(lockHolderGone(readLockHolder(dir)!)).toBe(false);
  };

  it.each([["pid 1", 1], ["this process", process.pid]])("never signals %s", async (_who, pid) => {
    const kill = fakeKill();
    record(pid);
    await expect(stopBotlingd(dir, 100)).resolves.toBe(false);
    expect(kill).not.toHaveBeenCalledWith(pid, "SIGTERM");
  });

  it("counts a botlingd that left between the read and the signal as stopped", async () => {
    const kill = fakeKill((signal) => { if (signal === "SIGTERM") fail("ESRCH"); });
    record(NO_PID);
    await expect(stopBotlingd(dir, 100)).resolves.toBe(true);
    expect(kill).toHaveBeenCalledWith(NO_PID, "SIGTERM");
  });

  it("counts a process it may not probe as still running", async () => {
    fakeKill((signal) => { if (signal === 0) fail("EPERM"); });
    record(NO_PID);
    await expect(stopBotlingd(dir, 100)).rejects.toThrow(/did not stop/);
  });
});

/** electron-updater with a release downloaded; `events` records what the restart did, in order. */
async function updaterWith(events: string[], quit: () => void = () => {}) {
  const listeners = new Map<string, (value: never) => void>();
  const fake: UpdaterLike = {
    autoDownload: false, autoInstallOnAppQuit: false, allowPrerelease: false, allowDowngrade: false, channel: null,
    checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: { version: "4.0.1" } }),
    downloadUpdate: async () => { listeners.get("update-downloaded")?.({ version: "4.0.1" } as never); },
    quitAndInstall: () => { events.push("quitAndInstall"); quit(); },
    on: ((event: string, listener: (value: never) => void) => { listeners.set(event, listener); }) as UpdaterLike["on"],
  };
  let saved: { checkedAt: number; newer: ReturnType<Updater["view"]>["newer"] } | null = null;
  const updater = new Updater({ current: "4.0.0", updater: fake, unavailable: () => null, enabled: async () => true, load: () => saved, save: (state) => { saved = state; } });
  await updater.check(true);
  return { updater, download: () => updater.download(), fail: (message: string) => listeners.get("error")?.(new Error(message) as never) };
}

const core = (events: string[], stop: () => Promise<void> = async () => {}) => ({
  stopServerForInstall: async () => {
    events.push("stop");
    await stop();
    events.push("stopped");
    return () => { events.push("allow"); };
  },
});

describe("restartForRelease", () => {
  it("macOS: botlingd has stopped before quitAndInstall is called", async () => {
    const events: string[] = [];
    let exited!: () => void;
    const stopping = new Promise<void>((resolve) => { exited = resolve; });
    const { updater, download } = await updaterWith(events);
    await download();
    // The app quits from here on in real life: the promise then never settles.
    void restartForRelease({ platform: "darwin", core: core(events, () => stopping), updater, limitMs: 60_000 }).catch(() => {});
    await flush();
    expect(events).toEqual(["stop"]);
    exited();
    await until(() => events.includes("quitAndInstall"), { what: "quitAndInstall" });
    expect(events).toEqual(["stop", "stopped", "quitAndInstall"]);
  });

  it("macOS: nothing is installed when botlingd does not stop", async () => {
    const events: string[] = [];
    const { updater, download } = await updaterWith(events);
    await download();
    const refusing = { stopServerForInstall: async () => { throw new Error("did not stop"); } };
    await expect(restartForRelease({ platform: "darwin", core: refusing, updater })).rejects.toThrow("did not stop");
    expect(events).toEqual([]);
  });

  it("macOS: an installer error after quitAndInstall is told, and botlingd may start again", async () => {
    const events: string[] = [];
    const { updater, download, fail } = await updaterWith(events);
    await download();
    const run = restartForRelease({ platform: "darwin", core: core(events), updater });
    await until(() => events.includes("quitAndInstall"), { what: "quitAndInstall" });
    fail("Could not get code signature\nstack");
    await expect(run).rejects.toThrow(/^The update did not install: Could not get code signature$/);
    expect(events).toEqual(["stop", "stopped", "quitAndInstall", "allow"]);
  });

  it("macOS: an app still here after the limit gets botlingd back", async () => {
    const events: string[] = [];
    const { updater, download } = await updaterWith(events);
    await download();
    await expect(restartForRelease({ platform: "darwin", core: core(events), updater, limitMs: 20 })).rejects.toThrow(/did not install/);
    expect(events).toEqual(["stop", "stopped", "quitAndInstall", "allow"]);
  });

  it("macOS: a quitAndInstall that throws is told, and botlingd may start again", async () => {
    const events: string[] = [];
    const { updater, download } = await updaterWith(events, () => { throw new Error("no updater"); });
    await download();
    await expect(restartForRelease({ platform: "darwin", core: core(events), updater })).rejects.toThrow("no updater");
    expect(events).toEqual(["stop", "stopped", "quitAndInstall", "allow"]);
  });

  it("macOS: with nothing downloaded, botlingd is left alone", async () => {
    const events: string[] = [];
    const { updater } = await updaterWith(events);
    await expect(restartForRelease({ platform: "darwin", core: core(events), updater })).rejects.toThrow("Nothing is downloaded yet.");
    expect(events).toEqual([]);
  });

  it("Linux and Windows install as before, without stopping botlingd", async () => {
    for (const platform of ["linux", "win32"] as const) {
      const events: string[] = [];
      const { updater, download } = await updaterWith(events);
      await download();
      await restartForRelease({ platform, core: core(events), updater });
      expect(events).toEqual(["quitAndInstall"]);
    }
  });
});

describe("ServerClient.stopServerForInstall", () => {
  const client = (launch: () => void, clock: FakeClock) => new ServerClient(
    { script: "/build/out/core/main.cjs", env: { BOTLING_APP_DATA_DIR: dir, BOTLING_SERVER_DATA_DIR: dir, BOTLING_SERVER_SOCKET: join(dir, "none.sock") }, onEvent: () => undefined, audit: () => undefined },
    { storage: () => new MemoryFeStorage(), clock, readToken: () => "t".repeat(32), launch },
  );

  it("starts no botlingd while the install is under way, and starts one again once allowed", async () => {
    const launch = vi.fn();
    const clock = new FakeClock();
    const { child } = await holder("process.exit(0)");
    const c = client(launch, clock);
    try {
      const allow = await c.stopServerForInstall();
      await until(() => child.exitCode !== null, { what: "the exit" });
      c.start();
      await c.ready();
      // Dials fail for a minute: none of them starts a server.
      for (let i = 0; i < 12; i++) { clock.advance(5_000); await flush(); await new Promise((resolve) => setImmediate(resolve)); }
      expect(launch).not.toHaveBeenCalled();
      allow();
      await until(async () => { clock.advance(5_000); await flush(); return launch.mock.calls.length > 0; }, { what: "a launch" });
    } finally { await c.stop(); }
  });

  it("refuses when it is attached to a server no lock names, and allows starting again", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const launch = vi.fn();
    const clock = new FakeClock();
    const c = client(launch, clock);
    try {
      // Attached, as far as the client knows; the folder holds no lock.
      Object.assign(c, { link: { attached: true } });
      await expect(c.stopServerForInstall()).rejects.toThrow(/could not be found/);
      expect(kill).not.toHaveBeenCalled();
      Object.assign(c, { link: null });
      c.start();
      await c.ready();
      await until(async () => { clock.advance(5_000); await flush(); return launch.mock.calls.length > 0; }, { what: "a launch" });
    } finally { kill.mockRestore(); await c.stop(); }
  });

  it("allows starting again when the stop fails", async () => {
    const launch = vi.fn();
    const clock = new FakeClock();
    await holder("");
    const c = client(launch, clock);
    try {
      await expect(c.stopServerForInstall(300)).rejects.toThrow(/did not stop/);
      c.start();
      await c.ready();
      await until(async () => { clock.advance(5_000); await flush(); return launch.mock.calls.length > 0; }, { what: "a launch" });
    } finally { await c.stop(); }
  });
});

describe("a real botlingd with work running", () => {
  it("stops cleanly: it exits 0, and the running turn is not run again", async () => {
    const data = join(dir, "server");
    const first = new BotlingdProcess(data);
    daemons.push(first);
    await first.ready();
    const bot = mainBotOf(data);
    const front = new ScriptClient("script");
    await front.connect(first.socket, first.token);
    await front.sub(front.srv);
    await front.sub(`bot:${bot}`);
    for (const stream of [front.srv, `bot:${bot}`]) await front.wait((m): m is typeof m => m.t === "snap" && m.stream === stream, `snap of ${stream}`);
    const inc = front.logIdOf(front.srv)!;
    const send = (n: number, text: string) => front.cmd({ origin: "script", originEpoch: front.originEpoch, target: `bot:${bot}`, n } as Slot, { type: "chat.send", botId: bot, text }, inc);
    const entries = (of: ScriptClient) => of.entriesOf(`bot:${bot}`);
    send(1, "/slow keep working");
    await until(() => entries(front).some((entry) => entry.kind === "turn.started"), { timeout: 60_000, what: "turn.started" });

    await expect(stopBotlingd(data, 60_000)).resolves.toBe(true);
    await expect(first.exited()).resolves.toBe(0);
    expect(first.log).toMatch(/ stopped\n/);
    front.close();

    const second = new BotlingdProcess(data);
    daemons.push(second);
    await second.ready();
    const again = new ScriptClient("script2");
    await again.connect(second.socket, second.token);
    const view = await again.req({ type: "chat.snapshot", botId: bot });
    expect(view.ok).toBe(true);
    const result = (view as { result: { chat: { messages: Array<{ role: string; text: string; interrupted?: boolean }> }; bots: Array<{ id: string; working: boolean }> } }).result;
    console.log("after the stop:", JSON.stringify(result.chat.messages.map(({ role, text, interrupted }) => ({ role, text: text.slice(0, 40), interrupted }))));
    expect(result.bots.find((row) => row.id === bot)!.working).toBe(false);
    expect(result.chat.messages.find((message) => message.role === "user")!.text).toBe("/slow keep working");
    expect(result.chat.messages.findLast((message) => message.role === "bot")?.interrupted).toBe(true);
  }, 180_000);
});
