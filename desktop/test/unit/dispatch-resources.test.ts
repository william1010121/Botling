import { afterEach, expect, it, vi } from "vitest";
import { createAppFrameGuard, APP_ORIGIN } from "../../src/main/commands/origin";
import { createResourceHistory, createSampler, diskAvailable, HISTORY_POINTS, memoryReading, registerDispatchResources, type ResourceHistory } from "../../src/main/dispatch-resources";
import { dispatchPreload } from "../../src/preload/dispatch-resources";
import type { DispatchResources } from "../../src/dispatch-resources";

afterEach(() => { vi.useRealTimers(); });
// The tests of the request keep the minute line still (no real timer, no real probe).
const still = (points: ResourceHistory["points"] = () => []): ResourceHistory => ({ start: vi.fn(), stop: vi.fn(), points });

it("only exposes a no-argument request to the desktop shell", async () => {
  const invoke = vi.fn().mockResolvedValue(null);
  const href = APP_ORIGIN + "/index.html";
  expect(dispatchPreload(false, true, href, invoke)).toEqual({});
  expect(dispatchPreload(true, false, href, invoke)).toEqual({});
  expect(dispatchPreload(true, true, href + "?other", invoke)).toEqual({});
  const api = dispatchPreload(true, true, href, invoke);
  await api.dispatchResources?.("/tmp");
  expect(invoke).not.toHaveBeenCalled();
  await api.dispatchResources?.();
  expect(invoke.mock.calls).toEqual([["botling:dispatchResources"]]);
});

it("refuses untrusted frames, copied identities and arguments, rechecking after sampling", async () => {
  const handle = vi.fn<Parameters<typeof registerDispatchResources>[0]["handle"]>();
  const frame = { url: APP_ORIGIN + "/index.html" };
  const sender = { id: 1, mainFrame: frame };
  const event = { sender, senderFrame: frame };
  let active = true;
  const read = vi.fn(async () => ({ cpu: 1 } as DispatchResources));
  const guard = createAppFrameGuard({ appContents: new Set([1]), appOrigin: APP_ORIGIN, note: () => {} });
  registerDispatchResources({ handle }, guard, () => active ? sender : null, read, still());
  const [channel, invoke] = handle.mock.calls[0]!;
  expect(channel).toBe("botling:dispatchResources");
  expect(await invoke(event, undefined)).toBeNull();
  expect(await invoke({ sender, senderFrame: null })).toBeNull();
  expect(await invoke({ sender, senderFrame: { ...frame } })).toBeNull();
  expect(await invoke({ sender: { ...sender }, senderFrame: frame })).toBeNull();
  frame.url = APP_ORIGIN + "/other";
  expect(await invoke(event)).toBeNull();
  frame.url = APP_ORIGIN + "/index.html";
  expect(read).not.toHaveBeenCalled();
  expect(await invoke(event)).toMatchObject({ cpu: 1 });
  const swapped = invoke(event);
  sender.mainFrame = { ...frame };
  expect(await swapped).toBeNull();
  sender.mainFrame = frame;
  const navigated = invoke(event);
  frame.url = APP_ORIGIN + "/other";
  expect(await navigated).toBeNull();
  frame.url = APP_ORIGIN + "/index.html";
  const pending = invoke(event);
  active = false;
  expect(await pending).toBeNull();
  expect(await invoke(event)).toBeNull();
  expect(read).toHaveBeenCalledTimes(4);
});

it("rejects a missing SSD falling back to the internal mount and parses Darwin swap separately", () => {
  const line = "/dev/disk5s1 1000 600 400 60%    ";
  expect(diskAvailable(line + "/Volumes/My-SSD", "/Volumes/My-SSD")).toBe(409600);
  expect(diskAvailable(line + "/", "/Volumes/My-SSD")).toBeNull();
  expect(diskAvailable(line + "/System/Volumes/Data", "/Volumes/My-SSD")).toBeNull();
  expect(diskAvailable(line + "/Volumes/My-SSD-1", "/Volumes/My-SSD")).toBeNull();
  expect(memoryReading("2\ntotal = 5120.00M  used = 4335.00M  free = 785.00M  (encrypted)")).toEqual({
    pressure: "warning", swapUsed: 4335 * 2 ** 20, swapTotal: 5120 * 2 ** 20,
  });
  expect(memoryReading("99\nmalformed")).toEqual({ pressure: null, swapUsed: null, swapTotal: null });
});

it("shares 15 invokes, keeps the memory and disk clocks separate and recovers after an SSD stall", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const frame = { url: APP_ORIGIN + "/index.html" };
  const sender = { id: 1, mainFrame: frame };
  const handle = vi.fn<Parameters<typeof registerDispatchResources>[0]["handle"]>();
  let tick = 0;
  const cpu = vi.fn(() => [{ user: ++tick * 3, nice: 0, sys: 0, idle: tick, irq: 0 }]);
  const memory = vi.fn(async () => memoryReading("1"));
  let finish!: (value: number) => void;
  const stalled = new Promise<number>(resolve => { finish = resolve; });
  const external = vi.fn(async () => 9000).mockReturnValueOnce(stalled);
  const internal = vi.fn(async () => 6000).mockResolvedValueOnce(5000);
  const sample = createSampler({ cpu, memory, disk: mount => mount === "/Volumes/My-SSD" ? external() : internal() });
  registerDispatchResources({ handle }, () => true, () => sender, sample, still());
  const invoke = () => handle.mock.calls[0]![1]({ sender, senderFrame: frame });
  const counts = () => [cpu, memory, internal, external].map(probe => probe.mock.calls.length);
  const batch = Promise.all(Array.from({ length: 15 }, invoke));
  await vi.advanceTimersByTimeAsync(2000);
  for (const result of await batch) expect(result).toMatchObject({ cpu: null, internal: 5000, external: null });
  await invoke();
  expect(counts()).toEqual([1, 1, 1, 1]);
  await vi.advanceTimersByTimeAsync(3000);
  expect((await invoke())?.cpu).toBe(75);
  expect(counts()).toEqual([2, 1, 1, 1]);
  await vi.advanceTimersByTimeAsync(5000);
  await invoke();
  expect(counts()).toEqual([3, 2, 1, 1]);
  await vi.advanceTimersByTimeAsync(20000);
  expect(await invoke()).toMatchObject({ cpu: null, internal: 6000, external: null });
  expect(counts()).toEqual([4, 3, 2, 1]);
  finish(123); // Discard a late reading. The next demand can start one fresh probe.
  await vi.advanceTimersByTimeAsync(5000);
  expect(await invoke()).toMatchObject({ cpu: 75, internal: 6000, external: 9000 });
  expect(counts()).toEqual([5, 3, 2, 2]);
});

it("keeps an hour of minute readings from app start, apart from the tab's own clock, and hands them with each answer", async () => {
  let now = 1_000_000;
  let run: (() => void) | undefined;
  const stop = vi.fn();
  let tick = 0;
  const cpu = vi.fn(() => [{ user: (tick += 1) * 3, nice: 0, sys: 0, idle: tick, irq: 0 }]);
  const pressures = ["1", "2", "4"];
  const memory = vi.fn(async () => {
    const level = pressures.shift();
    if (!level) throw new Error("sysctl failed");
    return memoryReading(level);
  });
  const history = createResourceHistory({ cpu, memory }, { now: () => now, every: (next, ms) => { expect(ms).toBe(60_000); run = next; return { stop }; } });
  history.start();
  history.start();
  expect(cpu).toHaveBeenCalledTimes(1);
  const minute = async () => {
    now += 60_000;
    run!();
    for (let i = 0; i < 20 && history.points().at(-1)?.at !== now; i++) await Promise.resolve();
    expect(history.points().at(-1)?.at).toBe(now);
  };
  await minute();
  await minute();
  await minute();
  await minute();
  expect(history.points()).toEqual([
    { at: 1_060_000, cpu: 75, pressure: "normal" }, { at: 1_120_000, cpu: 75, pressure: "warning" },
    { at: 1_180_000, cpu: 75, pressure: "critical" }, { at: 1_240_000, cpu: 75, pressure: null },
  ]);
  for (let i = 0; i < HISTORY_POINTS; i++) { pressures.push("1"); await minute(); }
  expect(history.points()).toHaveLength(HISTORY_POINTS);
  expect(history.points()[0]!.at).toBe(now - (HISTORY_POINTS - 1) * 60_000);
  history.points()[0]!.cpu = -1;
  expect(history.points()[0]!.cpu).toBe(75);
  history.stop();
  expect(stop).toHaveBeenCalled();

  const handle = vi.fn<Parameters<typeof registerDispatchResources>[0]["handle"]>();
  const frame = { url: APP_ORIGIN + "/index.html" };
  const sender = { id: 1, mainFrame: frame };
  const line = still(() => [{ at: 5, cpu: 10, pressure: "normal" }]);
  registerDispatchResources({ handle }, () => true, () => sender, async () => ({ cpu: 1 } as DispatchResources), line);
  expect(line.start).toHaveBeenCalledTimes(1);
  expect(await handle.mock.calls[0]![1]({ sender, senderFrame: frame })).toEqual({ cpu: 1, history: [{ at: 5, cpu: 10, pressure: "normal" }] });
});

it("never stacks minute readings behind a stalled memory probe", async () => {
  let run: (() => void) | undefined;
  const memory = vi.fn(() => new Promise<never>(() => {}));
  const history = createResourceHistory({ cpu: () => [], memory }, { now: () => 1, every: (next) => { run = next; return { stop() {} }; } });
  history.start();
  run!(); run!(); run!();
  await Promise.resolve();
  expect(memory).toHaveBeenCalledTimes(1);
  expect(history.points()).toEqual([]);
});
