// M7-S84 golden: the order in which `Botlingd.start` opens things (log lines, timers, listeners, files in the data folder)
// and `Botlingd.stop` closes them. Recorded on the base commit, before `start` was cut into phase methods; the cut keeps
// the statements in the same order, so this list must not change with it.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Botlingd } from "../../src/server/botlingd";
import { LateSlot, LateSlotUnsetError, makeLater } from "../../src/server/botlingd-start-context";
import { seedCommonSkills } from "../../src/server/seed-common-skills";
import { botlingdPaths } from "../../src/server/session";
import { openServerStore } from "../../src/server/store";
import { botlingdEnv, testRoot } from "../botlingd-harness";
import { desktop, until } from "../helpers";

/** What start did, in order: `log <tag>`, `interval <ms>`, `timeout <ms>`, `listen <kind>`, `files +a +b` (new in the data folder). */
const EXPECTED_START: string[] = [
  // loop-timing.ts (2fb475cde, 2026-12-10): the event-loop lag look every second, started right after the lock and
  // before the store opens.
  "files +core.lock",
  "interval 1000",
  "files +server.db",
  "log identity",
  // CoreEngine (startCore, before the Core): makes the folder the phone's pictures wait in and sweeps it hourly.
  "files +common-skills +remote-uploads",
  "interval 3600000",
  "files +agents.json +claude-shell-env.sh +component-editor.json +main +plugins",
  "interval 60000",
  "interval 15000",
  "interval 20000",
  "interval 60000",
  // The end of the core's activate: core/agent/agy-worker-storage.ts startAgyWorkerMaintenance (ebaa82737), its first sweep in a minute.
  "timeout 60000",
  // core/outside-mcp (0bf302bee): the Gemini app connection is always ready, so activate's end listens on 127.0.0.1 and logs it.
  "listen port",
  "log core",
  "log recovery",
  // M7-09a (9d2c2160): the first read of the installed plugins keeps each plugin's web part as a content bundle, which
  // creates the folder. Content recovery still comes before the socket listens; the plugin rows' first sync (which keeps
  // the bundles) and the 2.x exports moved after it (botlingd-after-listen.ts), so their lines are at the end.
  "log content recovery",
  // The own table's poll (feeds.start in startSessions), then the token file, then the one Unix socket: a single-machine
  // server has no TCP listener, listen file, peer cache or cluster keys any more (stage 3b-3a).
  "interval 1000",
  "files +botlingd.token",
  "listen path",
  "files +botlingd.sock",
  "interval 3000",
  "log daily backups are off ",
  // store/compaction.ts: the one-time background prune of an oversized server.db starts PRUNE_DELAY_MS after listening.
  "timeout 60000",
  // memory-sentinel.ts: the memory look every 10 s, started last so nothing before it is moved.
  "interval 10000",
  "log started",
  // startContent: run in place here (no `deferAfterListen`), held until the window's first view in the app.
  "files +children.json +plugin-bundles +plugin-data",
  "log core",
  "interval 60000",
];
/** What stop did, in order. */
const EXPECTED_STOP: string[] = [
  "clear interval 3000",
  "clear interval 10000",
  "clear interval 60000",
  "files -botlingd.sock",
  "clear interval 1000",
  "clear interval 15000",
  "clear interval 20000",
  "clear interval 60000",
  "clear interval 60000",
  // The loop timing look (acquired right after the lock) is released just before the lock.
  "clear interval 1000",
  // No `log core` here: the test stops once the plugin host's load is over (below). A load still out at the stop can
  // write "plugin host: loading failed ... exited" or nothing.
  "files -core.lock",
  "log stopped",
];

const FROM_SERVER_CODE = /\/src\/(server|core)\//;
/** Short timeouts come from async work (retries, debounces) that moves between runs; the long ones are the schedules start sets. */
const LONG_TIMEOUT_MS = 60_000;
const SIDE_FILES = /-(wal|shm|journal)$|^botlingd\.log$/;

describe("M7-S84: Botlingd start / stop order", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) await cleanups.pop()!();
  });

  /** One start and stop on a fresh data folder, with the order of what happened. */
  async function record(tag: string): Promise<{ start: string[]; stop: string[]; timing: string[] }> {
    const root = testRoot(`start-order-${tag}`);
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });

    let events: string[] = [];
    let seen = new Set<string>();
    const names = (): Set<string> => new Set(readdirSync(dataDir).filter((name) => !SIDE_FILES.test(name)));
    /** Notes the files that appeared or went away since the last event, then the event. */
    const mark = (event: string | null): void => {
      const now = names();
      const added = [...now].filter((name) => !seen.has(name)).sort();
      const removed = [...seen].filter((name) => !now.has(name)).sort();
      if (added.length) events.push(`files ${added.map((name) => `+${name}`).join(" ")}`);
      if (removed.length) events.push(`files ${removed.map((name) => `-${name}`).join(" ")}`);
      seen = now;
      if (event !== null) events.push(event);
    };

    const handles = new Map<unknown, number>();
    const realInterval = globalThis.setInterval;
    const realTimeout = globalThis.setTimeout;
    const realClear = globalThis.clearInterval;
    const mine = (): boolean => FROM_SERVER_CODE.test(new Error().stack ?? "");
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      const handle = realInterval(fn, ms, ...rest);
      if (mine()) { handles.set(handle, ms ?? 0); mark(`interval ${ms}`); }
      return handle;
    }) as unknown as typeof setInterval);
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if ((ms ?? 0) >= LONG_TIMEOUT_MS && mine()) mark(`timeout ${ms}`);
      return realTimeout(fn, ms, ...rest);
    }) as unknown as typeof setTimeout);
    vi.spyOn(globalThis, "clearInterval").mockImplementation(((handle: unknown) => {
      if (handles.has(handle)) { mark(`clear interval ${handles.get(handle)}`); handles.delete(handle); }
      return realClear(handle as never);
    }) as unknown as typeof clearInterval);
    const realListen = net.Server.prototype.listen;
    vi.spyOn(net.Server.prototype, "listen").mockImplementation(function (this: net.Server, ...args: unknown[]) {
      const first = args[0] as unknown;
      const kind = typeof first === "string" ? "path" : typeof first === "number" ? "port" : (first as { path?: string } | null)?.path ? "path" : "port";
      mark(`listen ${kind}`);
      return (realListen as (...a: unknown[]) => net.Server).apply(this, args);
    } as unknown as typeof net.Server.prototype.listen);

    const timing: string[] = [];
    let pluginsLoaded = false;
    const daemon = await Botlingd.start({
      env: botlingdEnv(dataDir),
      outDir: join(desktop, "out"),
      // "start: <phase> took N ms" / "stop: <step> took N ms" (phase-clock.ts) appear only when a phase is slow: not part of the order.
      // Nor are the "timing: <phase> N ms" lines of the startup phases (core/phase-marks.ts), nor loop-timing.ts's
      // "perf eventLoopLag" / "perf gc" records, written only when the loop stalls (a loaded test host).
      log: (line) => {
        if (line.startsWith("timing: ")) { timing.push(line); return; }
        if (line.startsWith("perf ")) return;
        if (line.startsWith("core: plugin host: loaded in ")) { pluginsLoaded = true; return; }
        if (!/^(start|stop): .+ took \d+ ms$/.test(line)) mark(`log ${line.split(/[:,(]/)[0]}`);
      },
    });
    mark(null);
    expect(readFileSync(join(dataDir, "common-skills", "crazy-scientist-hillclimb", "SKILL.md")))
      .toEqual(readFileSync(join(desktop, "common-skills", "crazy-scientist-hillclimb", "SKILL.md")));
    const start = events;
    // Stop with the plugins loaded: a load cut off by the stop logs its failure or not, by which side closes first.
    await until(() => pluginsLoaded, { timeout: 30_000, what: "the plugin host's load" });
    mark(null);
    events = [];
    await daemon.stop();
    mark(null);
    const stop = events;
    vi.restoreAllMocks();
    return { start, stop, timing };
  }

  it("starts and stops in the same order every time", async () => {
    const runs = [await record("a"), await record("b"), await record("c")];
    // The order only: the timing lines carry milliseconds (and the finer ones appear only from 100 ms), so they differ between runs.
    for (const run of runs.slice(1)) {
      expect(run.start).toEqual(runs[0].start);
      expect(run.stop).toEqual(runs[0].stop);
    }
    expect(runs[0].start).toEqual(EXPECTED_START);
    expect(runs[0].stop).toEqual(EXPECTED_STOP);
    // The startup phases say where the time went (core/phase-marks.ts): startCore, startRuntime and the core itself.
    for (const label of ["startCore: new Core", "startRuntime: intent runtime (built)", "startRuntime: runtime.start", "core construct: constructor total", "core activate: activate total"]) {
      expect(runs[0].timing.some((line) => line.startsWith(`timing: ${label}`)), label).toBe(true);
    }
  }, 120_000);
});

describe("bundled common skills on an existing packaged install", () => {
  const name = "crazy-scientist-hillclimb";
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("seeds from Resources once and preserves existing skills and later removal", async () => {
    const root = testRoot("common-skill-upgrade");
    roots.push(root);
    const resources = join(root, "Resources");
    const shipped = join(resources, "common-skills", name);
    mkdirSync(shipped, { recursive: true });
    writeFileSync(join(shipped, "SKILL.md"), "bundled version");
    const env = botlingdEnv(join(root, "data"));
    const paths = botlingdPaths(env);
    const common = join(paths.dataDir, "common-skills");
    const existing = join(common, "ego-browser");
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, "SKILL.md"), "owner's version");
    const options = { env, outDir: join(resources, "app.asar", "out"), packaged: true };
    const log = vi.fn();
    const store = await openServerStore(paths.dataDir, { compaction: false });
    try {
      await seedCommonSkills({ options, paths, store, log }, resources);
      expect(readdirSync(common).sort()).toEqual([name, "ego-browser"]);
      expect(readFileSync(join(common, name, "SKILL.md"), "utf8")).toBe("bundled version");
      expect(readFileSync(join(existing, "SKILL.md"), "utf8")).toBe("owner's version");
      rmSync(join(common, name), { recursive: true });
    } finally {
      await store.close();
    }
    const reopened = await openServerStore(paths.dataDir, { compaction: false });
    try {
      await seedCommonSkills({ options, paths, store: reopened, log }, resources);
      expect(readdirSync(common)).toEqual(["ego-browser"]);
      expect(log).not.toHaveBeenCalled();
    } finally {
      await reopened.close();
    }
  });

  it("refuses a symlinked common root and preserves an existing skill entry including a dangling link", async () => {
    const root = testRoot("common-skill-links");
    roots.push(root);
    const shipped = join(root, "common-skills", name);
    mkdirSync(shipped, { recursive: true });
    writeFileSync(join(shipped, "SKILL.md"), "bundled version");
    const env = botlingdEnv(join(root, "data"));
    const paths = botlingdPaths(env);
    const common = join(paths.dataDir, "common-skills"), elsewhere = join(root, "elsewhere");
    mkdirSync(paths.dataDir);
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, common, "dir");
    const options = { env, outDir: root };
    const log = vi.fn();
    const store = await openServerStore(paths.dataDir, { compaction: false });
    try {
      await seedCommonSkills({ options, paths, store, log });
      expect(log).toHaveBeenCalledWith(expect.stringContaining("could not seed"));
      expect(readdirSync(elsewhere)).toEqual([]);
      rmSync(common);
      mkdirSync(common);
      const missing = join(elsewhere, "missing");
      symlinkSync(missing, join(common, name), "dir");
      await seedCommonSkills({ options, paths, store, log });
      expect(readdirSync(common)).toEqual([name]);
      expect(existsSync(join(common, name))).toBe(false);
      expect(readdirSync(elsewhere)).toEqual([]);
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      await store.close();
    }
  });
});

describe("start-up slots filled by a later phase (Later)", () => {
  it("a slot read before it is set throws a named error that says which slot", () => {
    const slot = new LateSlot<number>("answer");
    expect(slot.isSet).toBe(false);
    expect(() => slot.get()).toThrow(LateSlotUnsetError);
    expect(() => slot.get()).toThrow(/"answer"/);
    try { slot.get(); } catch (error) { expect((error as LateSlotUnsetError).slot).toBe("answer"); expect((error as Error).name).toBe("LateSlotUnsetError"); }
    slot.set(0);
    expect(slot.isSet).toBe(true);
    expect(slot.get()).toBe(0);
  });

  it("makeLater: the plugin read and the daemon throw until set; the plugin sync does nothing until set", async () => {
    const later = makeLater<{ token: string }>();
    expect(() => later.pluginRead.get()).toThrow(/"pluginRead"/);
    expect(() => later.daemon.get()).toThrow(/"daemon"/);
    expect(later.pluginRead.isSet).toBe(false);
    expect(later.daemon.isSet).toBe(false);
    // A plugin change seen before `startContent` is covered by that phase's forced full sync, so the early call is a no-op.
    expect(later.syncPlugins.isSet).toBe(true);
    await expect(later.syncPlugins.get()(true)).resolves.toBeUndefined();
    const sync = vi.fn(async () => undefined);
    later.syncPlugins.set(sync);
    await later.syncPlugins.get()(true);
    expect(sync).toHaveBeenCalledWith(true);
    later.daemon.set({ token: "t" });
    expect(later.daemon.get().token).toBe("t");
    // Slots are independent and each `makeLater` has its own.
    expect(makeLater().daemon.isSet).toBe(false);
    expect(later.pluginRead.isSet).toBe(false);
  });
});
