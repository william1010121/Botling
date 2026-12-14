import { afterEach, expect, it, vi } from "vitest";
import { createAppFrameGuard, APP_ORIGIN } from "../../src/main/commands/origin";
import { createSampler, diskAvailable, memoryReading, registerDispatchResources } from "../../src/main/dispatch-resources";
import { dispatchPreload } from "../../src/preload/dispatch-resources";
import type { DispatchResources } from "../../src/dispatch-resources";

afterEach(() => { vi.useRealTimers(); });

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
  registerDispatchResources({ handle }, guard, () => active ? sender : null, read);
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
  registerDispatchResources({ handle }, () => true, () => sender, sample);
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
