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
  const pending = invoke(event);
  active = false;
  expect(await pending).toBeNull();
  expect(await invoke(event)).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it("rejects a missing SSD falling back to the internal mount and parses Darwin swap separately", () => {
  const line = "/dev/disk5s1 1000 600 400 60%    ";
  expect(diskAvailable(line + "/Volumes/My-SSD", "/Volumes/My-SSD")).toBe(409600);
  expect(diskAvailable(line + "/", "/Volumes/My-SSD")).toBeNull();
  expect(memoryReading("2\ntotal = 5120.00M  used = 4335.00M  free = 785.00M  (encrypted)")).toEqual({
    pressure: "warning", swapUsed: 4335 * 2 ** 20, swapTotal: 5120 * 2 ** 20,
  });
  expect(memoryReading("99\nmalformed")).toEqual({ pressure: null, swapUsed: null, swapTotal: null });
});

it("shares bounded reads, resets a stale CPU baseline and isolates a stalled SSD", async () => {
  vi.useFakeTimers();
  let tick = 1;
  const disk = vi.fn((mount: string) => mount.startsWith("/Volumes/") ? new Promise<number>(() => {}) : Promise.resolve(5000));
  const sample = createSampler({
    cpu: () => [{ user: tick * 3, nice: 0, sys: 0, idle: tick, irq: 0 }],
    memory: async () => memoryReading("1"), disk,
  });
  const first = Promise.all([sample(), sample()]);
  await vi.advanceTimersByTimeAsync(2000);
  expect((await first)[0]).toMatchObject({ cpu: null, internal: 5000, external: null });
  expect(disk).toHaveBeenCalledTimes(2);
  tick++;
  await vi.advanceTimersByTimeAsync(5000);
  expect((await sample()).cpu).toBe(75);
  tick++;
  await vi.advanceTimersByTimeAsync(60000);
  expect((await sample()).cpu).toBeNull();
  expect(disk).toHaveBeenCalledTimes(3);
});
