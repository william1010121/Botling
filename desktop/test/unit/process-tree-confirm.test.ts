// The process layer says whether a tree really ended (review round 3 #3): a group that survives SIGKILL is reported
// alive, so no caller takes the terminate's answer as a confirmed exit.
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";

const kill = vi.hoisted(() => ({
  survive: false,
  blockPid: 0,
  onSignal: undefined as ((signal: NodeJS.Signals) => void) | undefined,
}));
vi.mock("../../src/core/process/kill-tree", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/core/process/kill-tree")>();
  return {
    ...real,
    groupAlive: (pid: number) => kill.survive || real.groupAlive(pid),
    signalGroup: (pid: number, signal: NodeJS.Signals) => {
      kill.onSignal?.(signal);
      return !kill.survive && kill.blockPid !== pid && real.signalGroup(pid, signal);
    },
  };
});
const { PosixGroupAdapter } = await import("../../src/core/process/tree");

const children: { kill(): void }[] = [];
afterEach(() => {
  kill.survive = false;
  kill.blockPid = 0;
  kill.onSignal = undefined;
  for (const child of children.splice(0)) child.kill();
});

it.skipIf(process.platform === "win32")("a group still alive after SIGKILL is reported alive; one that ended is not", async () => {
  const adapter = new PosixGroupAdapter();
  const stuck = adapter.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { PATH: process.env.PATH } });
  children.push(stuck.child);
  kill.survive = true;
  const stopping = stuck.terminate({ graceMs: 0 });
  expect(stuck.terminate()).toBe(stopping);
  expect(await stopping).toMatchObject({ forced: true, alive: true });
  kill.survive = false;
  const plain = adapter.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { PATH: process.env.PATH } });
  children.push(plain.child);
  const ended = await plain.terminate({ graceMs: 500 });
  expect(ended.alive).toBeFalsy();
}, 10_000);

it.skipIf(process.platform === "win32")("round 4 #4 a failed terminate is not kept: the next one signals again and sees the group gone", async () => {
  const adapter = new PosixGroupAdapter();
  const stuck = adapter.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { PATH: process.env.PATH } });
  children.push(stuck.child);
  kill.survive = true;
  expect(await stuck.terminate({ graceMs: 0 })).toMatchObject({ alive: true });
  expect(stuck.gone?.()).toBe(false);
  kill.survive = false;
  const again = await stuck.terminate({ graceMs: 500 });
  expect(again.alive).toBeFalsy();
  expect(stuck.gone?.()).toBe(true);
}, 15_000);

it("observes spawn failure without signalling or waiting for a missing process", async () => {
  const managed = new PosixGroupAdapter().spawn(process.execPath, [], { cwd: "/no-such-botling-tree-directory" });
  const failed = new Promise<Error>((resolve) => managed.child.once("error", resolve));
  expect(await failed).toMatchObject({ code: "ENOENT" });
  expect(managed.gone?.()).toBe(true);
  expect(await managed.terminate()).toEqual({ killed: [], forced: false });
});

it.skipIf(process.platform === "win32")("times out without signalling an unsettled spawn and can retry after it settles", async () => {
  const { terminateTree } = await import("../../src/core/process/supervision");
  const spawnSettled = new AbortController();
  const gone = vi.fn(() => false);
  const onSignal = vi.fn(() => gone.mockReturnValue(true));
  kill.blockPid = 123_456;
  kill.onSignal = onSignal;
  const stop = terminateTree(kill.blockPid, spawnSettled.signal, gone, 0, false);

  await Effect.runPromise(Effect.gen(function* () {
    const waiting = yield* Effect.forkChild(stop);
    yield* TestClock.adjust(1_999);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    expect(yield* Fiber.join(waiting)).toEqual({ killed: [], forced: false, alive: true });
    expect(gone).not.toHaveBeenCalled();
    expect(onSignal).not.toHaveBeenCalled();

    const retry = yield* Effect.forkChild(stop);
    spawnSettled.abort();
    expect(yield* Fiber.join(retry)).toMatchObject({ forced: false });
    expect(onSignal.mock.calls).toEqual([["SIGTERM"]]);
  }).pipe(Effect.provide(TestClock.layer())));
});

it.skipIf(process.platform === "win32")("probes the real descendant after its group leader exits", async () => {
  const managed = new PosixGroupAdapter().spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore" });
    child.once("spawn", () => {
      process.stdout.write(String(child.pid));
      child.unref();
    });
  `], {});
  children.push(managed.child);
  const output: Buffer[] = [];
  managed.child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
  await once(managed.child, "close");
  const descendant = Number(Buffer.concat(output).toString());
  expect(descendant).toBeGreaterThan(1);
  // Withhold the signals so the real descendant survives both phases. Group
  // liveness is the real kernel probe, with no synthetic "alive" override.
  kill.blockPid = managed.pid;
  try {
    expect(() => process.kill(descendant, 0)).not.toThrow();
    expect(managed.gone?.()).toBe(false);
    expect(await managed.terminate({ graceMs: 0 })).toMatchObject({ forced: true, alive: true });
    expect(() => process.kill(descendant, 0)).not.toThrow();
  } finally { process.kill(descendant, "SIGKILL"); }
});

it.skipIf(process.platform === "win32")("an interrupted terminate force-signals a still-live group", async () => {
  const { terminateTree } = await import("../../src/core/process/supervision");
  const controller = new AbortController();
  let termSent!: () => void;
  const sent = new Promise<void>((resolve) => { termSent = resolve; });
  const signals: NodeJS.Signals[] = [];
  kill.blockPid = 123_456;
  kill.onSignal = (signal) => { signals.push(signal); if (signal === "SIGTERM") termSent(); };
  const stopped = Effect.runPromiseExit(terminateTree(kill.blockPid, AbortSignal.abort(), () => false, 10_000, false),
    { signal: controller.signal });
  await sent;
  controller.abort();
  expect((await stopped)._tag).toBe("Failure");
  expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
});
