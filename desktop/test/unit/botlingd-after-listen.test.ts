// Start-up work held until the window has its first view (botlingd-after-listen.ts): the plugin rows' first sync and the
// 2.x exports. What is held must still run: after the first snapshot, for a plugin admin request, and before a stop.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeLink, MemoryFeStorage, systemClock } from "../../src/fe-link";
import { unixDial } from "../../src/fe-link/unix-dial";
import { AdminClient } from "../../src/server/admin-client";
import { AfterListen } from "../../src/server/botlingd-after-listen";
import { Botlingd } from "../../src/server/botlingd";
import { MIN_FE_VERSION } from "../../src/server/botlingd-start";
import { botlingdEnv, testRoot } from "../botlingd-harness";
import { desktop, until } from "../helpers";

const OPTIONS = { noFrontEndMs: 100, settleMs: 50, maxMs: 1_000 };

describe("AfterListen", () => {
  afterEach(() => { vi.useRealTimers(); });

  function held(frontEnds: number) {
    vi.useFakeTimers();
    const work = vi.fn(async () => undefined);
    const log = vi.fn();
    const after = new AfterListen(OPTIONS);
    after.hold(work, () => frontEnds, log);
    return { after, work, log };
  }

  it("waits for the first view and its settle time while a front end is connected", async () => {
    const { after, work } = held(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(work).not.toHaveBeenCalled();
    after.viewSent();
    await vi.advanceTimersByTimeAsync(49);
    expect(work).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(work).toHaveBeenCalledTimes(1);
    after.viewSent();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("runs when no front end came, and at the latest after maxMs", async () => {
    const headless = held(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(headless.work).toHaveBeenCalledTimes(1);
    const silent = held(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(silent.work).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(silent.work).toHaveBeenCalledTimes(1);
  });

  it("now() runs the held work and resolves after it; a failure is logged, not thrown", async () => {
    const { after, work, log } = held(1);
    work.mockRejectedValueOnce(new Error("disk"));
    await after.now();
    expect(work).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("after listen: disk");
  });

  it("without options holds nothing", async () => {
    const after = new AfterListen(undefined);
    expect(after.holds).toBe(false);
    after.viewSent();
    await after.now();
  });
});

describe("botlingd with held start-up work", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  /** A server that holds its work until a view or a request asks for it (the timers are far away). */
  async function start() {
    const root = testRoot("after-listen");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const daemon = await Botlingd.start({
      env: botlingdEnv(dataDir), outDir: join(desktop, "out"), log: () => undefined,
      deferAfterListen: { noFrontEndMs: 60_000, settleMs: 0, maxMs: 60_000 },
    });
    cleanups.push(() => daemon.stop());
    const pluginRows = () => {
      const db = new DatabaseSync(join(dataDir, "server.db"), { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 10000");
        return Number((db.prepare("SELECT count(*) AS n FROM rows WHERE key LIKE 'plugin:%' AND deleted = 0").get() as { n: number }).n);
      } finally { db.close(); }
    };
    return { daemon, pluginRows };
  }

  it("answers the first snapshot before the plugin rows are synced, then syncs them", async () => {
    const { daemon, pluginRows } = await start();
    const link = await FeLink.open({
      storage: new MemoryFeStorage(), dial: unixDial({ path: daemon.paths.socket }), deviceId: "desktop",
      feVersion: MIN_FE_VERSION, clock: systemClock, token: daemon.token,
    });
    cleanups.push(() => link.close());
    link.start();
    await until(() => link.status.attached, { what: "attach" });
    expect(pluginRows()).toBe(0);
    await link.request({ type: "chat.snapshot" });
    await until(() => pluginRows() > 0, { what: "plugin rows" });
  });

  it("a front end's plugin command runs the held sync before it is answered", async () => {
    const { daemon, pluginRows } = await start();
    const link = await FeLink.open({
      storage: new MemoryFeStorage(), dial: unixDial({ path: daemon.paths.socket }), deviceId: "desktop",
      feVersion: MIN_FE_VERSION, clock: systemClock, token: daemon.token,
    });
    cleanups.push(() => link.close());
    link.start();
    await until(() => link.status.attached, { what: "attach" });
    expect(pluginRows()).toBe(0);
    await link.request({ type: "plugins.list" });
    expect(pluginRows()).toBeGreaterThan(0);
  });

  it("a plugin admin request runs the held sync before it answers", async () => {
    const { daemon } = await start();
    const admin = await AdminClient.connect(daemon.paths.socket, daemon.token);
    cleanups.push(() => admin.close());
    const answer = await admin.request({ op: "plugins.list" }) as { plugins: unknown[] };
    expect(answer.plugins.length).toBeGreaterThan(0);
  });

  it("a stop runs what is still held", async () => {
    const { daemon, pluginRows } = await start();
    expect(pluginRows()).toBe(0);
    await daemon.stop();
    expect(pluginRows()).toBeGreaterThan(0);
  });
});
