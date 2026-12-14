import { execFile } from "node:child_process";
import { cpus, type CpuInfo } from "node:os";
import { DISPATCH_RESOURCES, type DispatchResources, type DispatchSample, type MemoryReading, type ResourcePoint } from "../dispatch-resources";
import { APP_ORIGIN, type AppFrameEvent } from "./commands/origin";

type ResourceIpc = {
  handle(channel: string, listener: (event: AppFrameEvent, ...args: unknown[]) => Promise<DispatchResources | null>): void;
};

export function registerDispatchResources(ipc: ResourceIpc, trusted: (event: AppFrameEvent) => boolean,
  visibleShell: () => AppFrameEvent["sender"] | null, sample = createSampler(), history: ResourceHistory = createResourceHistory()) {
  // The hour line runs from app start, whether or not the tab is open (one cheap probe a minute, memory only).
  history.start();
  ipc.handle(DISPATCH_RESOURCES, async (event, ...args) => {
    try {
      const frame = event.senderFrame;
      const allowed = () => !!frame && event.sender === visibleShell() && event.senderFrame === frame
        && frame.url === APP_ORIGIN + "/index.html" && trusted(event);
      if (args.length || !allowed()) return null;
      const snapshot = await sample();
      return allowed() ? { ...snapshot, history: history.points() } : null;
    } catch { return null; } // A closing frame or a failed probe never leaks native error text.
  });
}

const INTERNAL = "/System/Volumes/Data";
const EXTERNAL = "/Volumes/My-SSD";
type Mount = typeof INTERNAL | typeof EXTERNAL;
type Times = CpuInfo["times"];
interface Probes {
  cpu(): Times[];
  memory(): Promise<MemoryReading>;
  disk(mount: Mount): Promise<number | null>;
}

export function diskAvailable(output: string, mount: Mount): number | null {
  const columns = output.trim().split("\n").at(-1)?.trim().split(/\s+/);
  if (!columns || columns.length !== 6 || columns[5] !== mount || !/^\/dev\/disk\d+(?:s\d+)*$/.test(columns[0])) return null;
  const bytes = Number(columns[3]) * 1024;
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

export function memoryReading(output: string): MemoryReading {
  const [code, swap = ""] = output.trim().split("\n");
  const pressure = code === "1" ? "normal" : code === "2" ? "warning" : code === "4" ? "critical" : null;
  const fields = /^total\s*=\s*(\d+(?:\.\d+)?)M\s+used\s*=\s*(\d+(?:\.\d+)?)M\s+free\s*=/.exec(swap);
  const total = Math.round(Number(fields?.[1]) * 2 ** 20);
  const used = Math.round(Number(fields?.[2]) * 2 ** 20);
  const valid = Number.isSafeInteger(total) && Number.isSafeInteger(used) && used <= total;
  return { pressure, swapUsed: valid ? used : null, swapTotal: valid ? total : null };
}

// No renderer input, shell or inherited command search path. Keep the real operation pending
// until exit even when the UI deadline expires (an unplugged volume may stall inside the kernel).
function probe(mount?: Mount): Promise<string> {
  if (process.platform !== "darwin") return Promise.resolve("");
  return new Promise(resolve => {
    execFile(mount ? "/bin/df" : "/usr/sbin/sysctl",
      mount ? ["-kP", mount] : ["-n", "kern.memorystatus_vm_pressure_level", "vm.swapusage"],
      { env: { LC_ALL: "C" }, encoding: "utf8", timeout: 1200, killSignal: "SIGKILL", maxBuffer: 4096 },
      (error, stdout) => resolve(error ? "" : stdout));
  });
}

function shared<T>(read: () => Promise<T>, ttl: number, missing: T, deadline = 1500) {
  let cached: Promise<T> | undefined;
  let expires = 0;
  let busy = false;
  return (): Promise<T> => {
    const now = performance.now();
    if (cached && (busy || now < expires)) return cached;
    expires = now + ttl;
    busy = true;
    const work = Promise.resolve().then(read).catch(() => missing).finally(() => { busy = false; });
    cached = new Promise<T>(resolve => {
      const timer = setTimeout(() => resolve(missing), deadline);
      void work.then(value => { clearTimeout(timer); resolve(value); });
    });
    return cached;
  };
}

function utilisation(previous: Times[], current: Times[]) {
  if (!current.length || previous.length !== current.length) return null;
  let total = 0, idle = 0;
  for (const [i, times] of current.entries()) {
    for (const key of ["user", "nice", "sys", "idle", "irq"] as const) {
      const delta = times[key] - previous[i]![key];
      if (!Number.isFinite(delta) || delta < 0) return null;
      total += delta;
      if (key === "idle") idle += delta;
    }
  }
  return total > 0 ? Math.round(100 * (total - idle) / total) : null;
}

export function createSampler(probes: Probes = {
  cpu: () => cpus().map(core => core.times),
  memory: async () => memoryReading(await probe()),
  disk: async mount => diskAvailable(await probe(mount), mount),
}): () => Promise<DispatchSample> {
  let previous: Times[] = [];
  let last = 0;
  const memory = shared(probes.memory, 10_000, memoryReading(""));
  const internal = shared(() => probes.disk(INTERNAL), 30_000, null);
  const external = shared(() => probes.disk(EXTERNAL), 30_000, null);
  const read = shared(async () => {
    const sampledAt = Date.now();
    let times: Times[] = [];
    try { times = probes.cpu(); } catch { /* retain independent disk and memory readings */ }
    const cpu = sampledAt > last && sampledAt - last <= 15_000 ? utilisation(previous, times) : null;
    previous = times;
    last = sampledAt;
    const [ram, local, ssd] = await Promise.all([memory(), internal(), external()]);
    return { sampledAt, cpu, ...ram, internal: local, external: ssd };
  }, 4500, null, 1900);
  return async () => await read() ?? { sampledAt: Date.now(), cpu: null, ...memoryReading(""), internal: null, external: null };
}

/** Points kept: one hour at one a minute. */
export const HISTORY_POINTS = 60;
const HISTORY_EVERY = 60_000;

export interface ResourceHistory {
  start(): void;
  stop(): void;
  /** Oldest first, copies. */
  points(): ResourcePoint[];
}

type HistoryProbes = Pick<Probes, "cpu" | "memory">;
type Clock = { now(): number; every(run: () => void, ms: number): { stop(): void } };
const realClock: Clock = {
  now: () => Date.now(),
  every: (run, ms) => {
    const timer = setInterval(run, ms);
    timer.unref?.(); // Never keeps the app alive.
    return { stop: () => clearInterval(timer) };
  },
};

/**
 * The Resource dispatch tab's hour line (B2 chart 5): every minute, the CPU share since the minute before (its own CPU
 * clock, apart from the tab's 5-second one) and the memory pressure. A ring of 60 in memory; nothing is written.
 */
export function createResourceHistory(probes: HistoryProbes = {
  cpu: () => cpus().map(core => core.times),
  memory: async () => memoryReading(await probe()),
}, clock: Clock = realClock): ResourceHistory {
  const ring: ResourcePoint[] = [];
  let previous: Times[] = [];
  let timer: { stop(): void } | undefined;
  let busy = false;
  const cpuNow = () => { try { return probes.cpu(); } catch { return []; } };
  const tick = async () => {
    if (busy) return; // A stalled memory probe never stacks up readings.
    busy = true;
    try {
      const times = cpuNow();
      const cpu = utilisation(previous, times);
      previous = times;
      // A failed probe is an unknown pressure.
      const pressure = await probes.memory().then(reading => reading.pressure, (): ResourcePoint["pressure"] => null);
      ring.push({ at: clock.now(), cpu, pressure });
      if (ring.length > HISTORY_POINTS) ring.splice(0, ring.length - HISTORY_POINTS);
    } finally { busy = false; }
  };
  return {
    start() {
      if (timer) return;
      previous = cpuNow();
      timer = clock.every(() => { void tick(); }, HISTORY_EVERY);
    },
    stop() { timer?.stop(); timer = undefined; },
    points: () => ring.map(point => ({ ...point })),
  };
}
